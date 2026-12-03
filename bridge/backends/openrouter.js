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

let modelCache = { at: 0, ids: [] };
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
    return { ok: present, keyPresent: present, detail: present ? 'Key present: yes.' : 'Key present: no. See the README to add one.' };
  },

  async generate({ prompt, model, signal, timeoutMs = 120000 }, ctx = {}) {
    if (!model) throw new RunError('BAD_MODEL', 'No OpenRouter model is set.', { fix: 'Open Nicely settings and type an OpenRouter model id (for example from the list there).' });
    const kc = ctx.keychain || keychain;
    const key = await kc.read();
    if (!key) throw new RunError('BACKEND_UNAVAILABLE', 'No OpenRouter key in the Keychain.', { fix: 'Copy your key, then run the Keychain command from the README.' });
    const f = ctx.fetchImpl || fetch;
    const signals = [AbortSignal.timeout(timeoutMs)];
    if (signal) signals.push(signal);
    let r;
    try {
      r = await f(`${API}/chat/completions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', 'X-Title': 'Nicely' },
        body: JSON.stringify({
          model,
          stream: false,
          temperature: 0.4,
          // Only route to providers that do not store or train on the data.
          // https://openrouter.ai/docs/features/provider-routing (provider.data_collection)
          provider: { data_collection: 'deny' },
          messages: [
            { role: 'system', content: prompt.system },
            { role: 'user', content: prompt.user },
          ],
        }),
        signal: AbortSignal.any(signals),
      });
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
    if (Date.now() - modelCache.at < 3600000 && modelCache.ids.length) return modelCache.ids;
    const f = ctx.fetchImpl || fetch;
    const r = await f(`${API}/models`, { signal: AbortSignal.timeout(10000) });
    if (!r.ok) throw new RunError('BACKEND_FAILED', `OpenRouter model list: HTTP ${r.status}`);
    const j = await r.json();
    const ids = (Array.isArray(j.data) ? j.data : []).map((m) => m && m.id).filter((x) => typeof x === 'string').sort();
    modelCache = { at: Date.now(), ids };
    return ids;
  },
  _resetCache() {
    modelCache = { at: 0, ids: [] };
    presenceCache = new WeakMap();
  },
};
