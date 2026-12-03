'use strict';
// Local model through Ollama's HTTP API. Text never leaves the machine.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { RunError } = require('../lib/run');
const { resolveBinary } = require('../lib/paths');

function baseUrl(env = process.env) {
  return (env.JOTMAIL_OLLAMA_URL || 'http://127.0.0.1:11434').replace(/\/+$/, '');
}

// Is Ollama installed (the app, or the `ollama` command), even if not running?
// JOTMAIL_OLLAMA_APPS (colon-separated paths) replaces the places looked at (tests).
function isInstalled(env = process.env, home = env.HOME || os.homedir()) {
  if (typeof env.JOTMAIL_OLLAMA_APPS === 'string') return env.JOTMAIL_OLLAMA_APPS.split(':').some((p) => p && fs.existsSync(p));
  for (const app of ['/Applications/Ollama.app', path.join(home, 'Applications', 'Ollama.app')]) {
    try {
      if (fs.statSync(app).isDirectory()) return true;
    } catch {}
  }
  return !!resolveBinary('ollama', { env, home });
}

const isCloud = (name) => /(:|-)cloud$/i.test(String(name || ''));
// Embedding models turn text into numbers; they cannot write an email.
const isEmbed = (m) => /embed/i.test(m.name) || /bert/i.test(String((m.details && m.details.family) || ''));

// "3.2B" -> 3.2, "270M" -> 0.27; else a guess from the file size (about 0.6 GB per billion at 4 bits).
function paramsB(m) {
  const p = String((m.details && m.details.parameter_size) || '');
  const x = p.match(/^([\d.]+)\s*([BM])$/i);
  if (x) return Number(x[1]) / (x[2].toUpperCase() === 'M' ? 1000 : 1);
  return typeof m.size === 'number' && m.size > 0 ? m.size / 0.6e9 : 0;
}

// The models Ollama has, as plain rows: { name, params, sizeGB, cloud }.
// Embedding models are left out. Names that the bridge would refuse are left out.
function rowsFromTags(json, validName = () => true) {
  const list = Array.isArray(json && json.models) ? json.models : [];
  const out = [];
  for (const m of list.slice(0, 500)) {
    if (!m || typeof m.name !== 'string' || !validName(m.name) || isEmbed(m)) continue;
    out.push({
      name: m.name,
      params: String((m.details && m.details.parameter_size) || '').slice(0, 12),
      sizeGB: typeof m.size === 'number' && m.size > 0 ? Math.round(m.size / 1e8) / 10 : 0,
      cloud: isCloud(m.name),
      _b: paramsB(m),
    });
  }
  return out;
}

const sameModel = (a, b) => !!a && !!b && (a === b || a === `${b}:latest` || b === `${a}:latest`);

// A sensible first pick: the saved one if Ollama has it; else a model that
// runs on this Mac (not cloud) closest to about 6 billion parameters (good
// writing, still quick on a laptop); else the first one.
function suggest(rows, saved) {
  const mine = rows.find((r) => sameModel(r.name, saved));
  if (mine) return mine.name;
  const local = rows.filter((r) => !r.cloud);
  const pool = local.length ? local : rows;
  if (!pool.length) return '';
  const score = (r) => (r._b > 0 ? Math.abs(Math.log(r._b / 6)) : 9);
  return [...pool].sort((a, b) => score(a) - score(b) || a.name.localeCompare(b.name))[0].name;
}

async function tags(ctx = {}) {
  const f = ctx.fetchImpl || fetch;
  const r = await f(baseUrl(ctx.env) + '/api/tags', { signal: AbortSignal.timeout(3000) });
  if (!r.ok) return { running: true, status: r.status, json: null };
  return { running: true, status: r.status, json: await r.json() };
}

module.exports = {
  id: 'ollama',
  label: 'Local (Ollama)',
  local: true,
  // No built-in model name: each person picks one of the models Ollama has.
  defaultModel: '',

  async check(ctx = {}) {
    const model = ctx.model || this.defaultModel;
    let t;
    try {
      t = await tags(ctx);
    } catch {
      const installed = isInstalled(ctx.env || process.env, ctx.home);
      return {
        ok: false,
        running: false,
        installed,
        modelCount: 0,
        detail: installed ? 'Ollama is installed but not running. Open the Ollama app, or run: ollama serve' : 'Ollama is not installed (optional).',
      };
    }
    if (!t.json) return { ok: false, running: true, installed: true, modelCount: 0, detail: `Ollama answered ${t.status}.` };
    const names = (t.json.models || []).map((m) => m && m.name).filter((n) => typeof n === 'string');
    const modelCount = rowsFromTags(t.json, require('./index').validModel).length; // lazy: index loads this file
    const base = { running: true, installed: true, modelCount };
    if (!model) return { ...base, ok: false, detail: modelCount ? 'Ollama is running. Pick one of your models.' : 'Ollama is running but has no models yet.' };
    const has = names.some((n) => sameModel(n, model));
    return has ? { ...base, ok: true, detail: `Ollama is running and has "${model}".` } : { ...base, ok: false, detail: `Ollama is running but has no model named "${model}". Run: ollama list` };
  },

  // For the connect wizard: { running, installed, models: [...], suggested }.
  async list(ctx = {}, saved = '', validName) {
    let t;
    try {
      t = await tags(ctx);
    } catch {
      return { running: false, installed: isInstalled(ctx.env || process.env, ctx.home), models: [], suggested: '' };
    }
    const rows = t.json ? rowsFromTags(t.json, validName) : [];
    const suggested = suggest(rows, saved);
    return { running: true, installed: true, models: rows.map(({ _b, ...r }) => r), suggested };
  },

  // Load the model into memory without writing anything. Fire and forget.
  warm(model, ctx = {}) {
    const f = ctx.fetchImpl || fetch;
    return f(baseUrl(ctx.env) + '/api/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: model || this.defaultModel, keep_alive: '30m' }),
      signal: AbortSignal.timeout(120000),
    }).then((r) => r.arrayBuffer()).catch(() => {});
  },

  async generate({ prompt, model, signal, timeoutMs = 120000 }, ctx = {}) {
    if (!(model || this.defaultModel)) throw new RunError('BAD_MODEL', 'No local model is picked yet.', { fix: 'Open Nicely Options > Get started and pick one of your Ollama models.' });
    const f = ctx.fetchImpl || fetch;
    const signals = [AbortSignal.timeout(timeoutMs)];
    if (signal) signals.push(signal);
    const body = {
      model: model || this.defaultModel,
      stream: false,
      think: false,
      keep_alive: '30m',
      options: { temperature: 0.4 },
      messages: [
        { role: 'system', content: prompt.system },
        { role: 'user', content: prompt.user },
      ],
    };
    let r;
    try {
      r = await f(baseUrl(ctx.env) + '/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.any(signals),
      });
    } catch (e) {
      if (e && (e.name === 'TimeoutError')) throw new RunError('TIMEOUT', `Timed out after ${Math.round(timeoutMs / 1000)} s.`);
      if (e && e.name === 'AbortError') throw new RunError(signal && signal.aborted ? 'ABORTED' : 'TIMEOUT', 'Request was cancelled.');
      throw new RunError('BACKEND_UNAVAILABLE', 'Could not reach Ollama. Open the Ollama app, or run: ollama serve');
    }
    let j = {};
    try {
      j = await r.json();
    } catch {}
    if (!r.ok) {
      const msg = typeof j.error === 'string' ? j.error.slice(0, 200) : `HTTP ${r.status}`;
      throw new RunError('BACKEND_FAILED', `Ollama error: ${msg}`);
    }
    const text = j && j.message && typeof j.message.content === 'string' ? j.message.content : '';
    if (!text.trim()) throw new RunError('BACKEND_FAILED', 'Ollama returned an empty reply.');
    return text;
  },
};

module.exports.isInstalled = isInstalled;
module.exports.rowsFromTags = rowsFromTags;
module.exports.suggest = suggest;
module.exports.sameModel = sameModel;
