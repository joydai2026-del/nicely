'use strict';
// Optional OpenRouter backend (pay per use; text leaves this Mac).
// The API key is read at request time from the macOS Keychain:
//   /usr/bin/security find-generic-password -s jotmail-openrouter -w
// It is never written to config, logs, or the extension, and never echoed.
// Request/response shape per https://openrouter.ai/docs/api-reference/chat-completion
// and errors per https://openrouter.ai/docs/api-reference/errors (checked 2026-12-01).

const { execFile } = require('node:child_process');
const { RunError } = require('../lib/run');

const SERVICE = 'jotmail-openrouter';
const API = 'https://openrouter.ai/api/v1';

// Real Keychain access. Tests pass ctx.keychain instead.
const keychain = {
  // Presence only: without -w, `security` prints item attributes, not the secret.
  has() {
    return new Promise((resolve) => {
      execFile('/usr/bin/security', ['find-generic-password', '-s', SERVICE], { timeout: 5000 }, (err) => resolve(!err));
    });
  },
  read() {
    return new Promise((resolve) => {
      execFile('/usr/bin/security', ['find-generic-password', '-s', SERVICE, '-w'], { timeout: 5000 }, (err, stdout) => resolve(err ? '' : String(stdout).trim()));
    });
  },
};

let modelCache = { at: 0, ids: [], thinking: new Map() };
const MODEL_TTL_MS = 3600000;
let modelLoad = null; // one list request at a time

// How much a model "thinks" (writes hidden reasoning) before the email. A
// short email does not need it, and it is most of the wait: measured
// 2026-12-03, one model spent 661 of 706 output tokens on thinking (10 s).
// From the list's `reasoning` object per
// https://openrouter.ai/docs/guides/best-practices/reasoning-tokens
//   { mandatory: true, lowest: 'low' }  cannot be turned off; ask for the least
//   { mandatory: false, canTurnOff }    off is sent only when the list names "none"
//   undefined                           does not think, or not known
function thinkingOf(m) {
  const r = m && m.reasoning;
  if (!r || typeof r !== 'object') return undefined;
  const efforts = Array.isArray(r.supported_efforts) ? r.supported_efforts.filter((e) => typeof e === 'string' && /^[a-z]{1,10}$/.test(e)) : [];
  if (r.mandatory === true) {
    const steps = efforts.filter((e) => e !== 'none');
    // The list is in descending order: the last one is the least thinking.
    return { mandatory: true, lowest: steps.length ? steps[steps.length - 1] : '' };
  }
  // "Off" is sent only to a model whose list names it.
  return { mandatory: false, canTurnOff: efforts.includes('none') };
}

// The `reasoning` field to send for this model, or undefined to send none.
function reasoningFor(info) {
  if (!info) return undefined;
  if (!info.mandatory) return info.canTurnOff ? { effort: 'none' } : undefined;
  return info.lowest ? { effort: info.lowest } : undefined;
}

const PRESENCE_TTL_MS = 30000;
const ABSENT_TTL_MS = 5000;
let presenceCache = new WeakMap();

function errorText(j, status) {
  const e = j && j.error;
  const msg = e && typeof e.message === 'string' ? e.message.slice(0, 200) : `HTTP ${status}`;
  return msg;
}

function classify(status) {
  if (status === 401) return { code: 'NOT_SIGNED_IN', fix: 'The OpenRouter key was refused. Copy a valid key, then run the Keychain command from the README again.' };
  if (status === 402) return { code: 'LIMIT', fix: 'Your OpenRouter account is out of credits. Add credits, or switch models.' };
  if (status === 429) return { code: 'LIMIT', fix: 'OpenRouter is rate limiting. Wait a moment, or switch models.' };
  if (status === 408) return { code: 'TIMEOUT', fix: 'Try again, or switch models.' };
  return { code: 'BACKEND_FAILED', fix: 'Try again, pick another OpenRouter model, or switch backends.' };
}

module.exports = {
  id: 'openrouter',
  thinkingOf,
  reasoningFor,
  label: 'OpenRouter (pay per use)',
  local: false,
  defaultModel: '',
  SERVICE,

  async check(ctx = {}) {
    const kc = ctx.keychain || keychain;
    // Cached so repeated /health calls cannot spawn `security` over and over.
    // "Present" is kept 30 s; "no key" only 5 s, so a key added later shows
    // up soon, but a burst of calls still starts at most one `security`.
    const now = typeof ctx.now === 'function' ? ctx.now() : Date.now();
    const c = presenceCache.get(kc);
    let present;
    if (c && now - c.at < (c.present ? PRESENCE_TTL_MS : ABSENT_TTL_MS)) present = c.present;
    else {
      present = !!(await kc.has());
      presenceCache.set(kc, { at: now, present });
    }
    // With a key, load the model list early (not waited for), so the first
    // draft already knows how to ask its model for the least thinking.
    if (present && ctx.prefetch === true) this.models(ctx).catch(() => {});
    return { ok: present, keyPresent: present, detail: present ? 'Key present: yes.' : 'Key present: no. See the README to add one.' };
  },

  async generate({ prompt, model, signal, timeoutMs = 120000 }, ctx = {}) {
    if (!model) throw new RunError('BAD_MODEL', 'No OpenRouter model is set.', { fix: 'Open Nicely settings and type an OpenRouter model id (for example from the list there).' });
    const kc = ctx.keychain || keychain;
    const key = await kc.read();
    if (!key) throw new RunError('BACKEND_UNAVAILABLE', 'No OpenRouter key in the Keychain.', { fix: 'Copy your key, then run the Keychain command from the README.' });
    const f = ctx.fetchImpl || fetch;
    const reasoning = reasoningFor(await this.thinking(model, ctx));
    const signals = [AbortSignal.timeout(timeoutMs)];
    if (signal) signals.push(signal);
    let r;
    try {
      const post = (withReasoning) => f(`${API}/chat/completions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', 'X-Title': 'Nicely' },
        body: JSON.stringify({
          model,
          stream: false,
          temperature: 0.4,
          // Only route to providers that do not store or train on the data.
          // https://openrouter.ai/docs/features/provider-routing (provider.data_collection)
          provider: { data_collection: 'deny' },
          // The least hidden thinking this model allows (see thinkingOf).
          ...(withReasoning && reasoning ? { reasoning } : {}),
          messages: [
            { role: 'system', content: prompt.system },
            { role: 'user', content: prompt.user },
          ],
        }),
        signal: AbortSignal.any(signals),
      });
      r = await post(true);
      // The thinking setting was refused: send the draft once more without it.
      if (reasoning && r.status === 400) r = await post(false);
    } catch (e) {
      if (e && e.name === 'TimeoutError') throw new RunError('TIMEOUT', `Timed out after ${Math.round(timeoutMs / 1000)} s.`);
      if (e && e.name === 'AbortError') throw new RunError(signal && signal.aborted ? 'ABORTED' : 'TIMEOUT', 'Request was cancelled.');
      throw new RunError('BACKEND_UNAVAILABLE', 'Could not reach OpenRouter. Check the internet connection.');
    }
    let j = {};
    try {
      j = await r.json();
    } catch {}
    if (!r.ok || (j && j.error)) {
      const status = r.ok ? (j.error && Number(j.error.code)) || 502 : r.status;
      const c = classify(status);
      throw new RunError(c.code, `OpenRouter: ${errorText(j, status)}`, { fix: c.fix });
    }
    const choice = j && Array.isArray(j.choices) ? j.choices[0] : null;
    // A 200 can still carry an error inside the choice.
    if (choice && choice.error) throw new RunError('BACKEND_FAILED', `OpenRouter: ${errorText({ error: choice.error }, 502)}`, { fix: 'Try again, or pick another model.' });
    if (choice && choice.finish_reason === 'length') throw new RunError('BACKEND_FAILED', 'The reply was cut off. Try Shorter or another model.', { fix: 'Try Shorter or another model.' });
    const text = choice && choice.message && typeof choice.message.content === 'string' ? choice.message.content : '';
    if (!text.trim()) throw new RunError('BACKEND_FAILED', 'OpenRouter returned an empty reply.');
    return text;
  },

  // Public model list (no key needed). Cached for an hour.
  async models(ctx = {}) {
    if (Date.now() - modelCache.at < MODEL_TTL_MS && modelCache.ids.length) return modelCache.ids;
    if (modelLoad) return modelLoad;
    const f = ctx.fetchImpl || fetch;
    modelLoad = (async () => {
      const r = await f(`${API}/models`, { signal: AbortSignal.timeout(10000) });
      if (!r.ok) throw new RunError('BACKEND_FAILED', `OpenRouter model list: HTTP ${r.status}`);
      const j = await r.json();
      const list = (Array.isArray(j.data) ? j.data : []).filter((m) => m && typeof m.id === 'string');
      const ids = list.map((m) => m.id).sort();
      const thinking = new Map();
      for (const m of list) {
        const t = thinkingOf(m);
        if (t) thinking.set(m.id, t);
      }
      modelCache = { at: Date.now(), ids, thinking };
      return ids;
    })();
    try {
      return await modelLoad;
    } finally {
      modelLoad = null;
    }
  },

  // What the list says about this model's thinking. Never fails and never
  // holds a draft up for long. An old list is used as it is while a new one
  // loads on its own. With no list at all, wait up to 1.5 s for it; after
  // that the draft goes out without the setting (as before).
  async thinking(model, ctx = {}) {
    const fresh = Date.now() - modelCache.at < MODEL_TTL_MS && modelCache.ids.length;
    if (!fresh) {
      const load = this.models(ctx).catch(() => {});
      if (!modelCache.ids.length) {
        let timer;
        const wait = new Promise((resolve) => {
          timer = setTimeout(resolve, ctx.listWaitMs === undefined ? 1500 : ctx.listWaitMs);
        });
        await Promise.race([load, wait]);
        clearTimeout(timer);
      }
    }
    return modelCache.thinking.get(model);
  },

  // Models that always think before they write (slower for a short email).
  // Only from a list that is already loaded.
  alwaysThinks(model) {
    const t = modelCache.thinking.get(model);
    return !!(t && t.mandatory);
  },
  thinkingIds() {
    return [...modelCache.thinking].filter(([, t]) => t.mandatory).map(([id]) => id).sort();
  },
  _resetCache() {
    modelCache = { at: 0, ids: [], thinking: new Map() };
    modelLoad = null;
    presenceCache = new WeakMap();
  },
};
