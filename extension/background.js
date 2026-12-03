'use strict';
// Service worker. The only part of the extension that talks to the network,
// and only to the local bridge on 127.0.0.1. Holds the pairing token in
// chrome.storage.local; it is never sent to a content script.

importScripts('lib/sender-check.js', 'lib/bridge-trust.js'); // senderAllowed(), nicelyTrust
const T = globalThis.nicelyTrust;

const PRODUCT = 'Nicely'; // product name in messages; rename here
// Where people download the one-file bridge installer (.pkg).
const BRIDGE_DOWNLOAD_URL = 'https://github.com/joydai2026-del/nicely/releases/latest';
// For people who run the bridge from a source checkout.
const DEV_INSTALL_COMMAND = 'node bridge/server.js --install';
// Same rule as the bridge's validModel().
const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:\/\[\]-]{0,99}$/;

const DEFAULTS = {
  port: 47823,
  backend: 'ollama',
  tone: 'professional',
  language: 'auto',
  length: 'short',
  pinned: false,
  learnStyle: true,
  examplesCloud: false, // style examples go to cloud models only if she turns this on
  // No local model name by default: she picks one of hers in Get started.
  models: { ollama: '', claude: 'haiku', codex: '', openrouter: '' },
  style: '',
  signoff: '', // for example "Best,\nAlex"; added to the end of every result when signoffOn
  signoffOn: false,
  signoffDismissed: false, // she chose "No sign-off" in the panel: do not ask again
};
const BACKENDS = ['ollama', 'claude', 'codex', 'openrouter', 'fake'];
const LENGTHS = ['short', 'medium', 'long'];
const ACTIONS = ['polish', 'shorter', 'warmer', 'formal', 'translate'];
const TONES = ['professional', 'warm', 'brief', 'direct'];
const LANGS = ['auto', 'en', 'zh'];
const DRAFT_TIMEOUT_MS = 150000;

// What we keep about the bridge: facts only (auto-start on, bundled, paths
// that passed the check). Never a command string from the bridge.
function cleanInfo(bi) {
  const b = bi && typeof bi === 'object' ? bi : {};
  return { autoStart: b.autoStart === true, ...(T.checkInstall(b) || {}) };
}

// Versions before Round 10 stored command strings the bridge sent
// (`startCommand`, `bridgeInfo.installCommand`, `bridgeInfo.pairWindowCommand`).
// Drop them; keep only the paths inside, and only when they pass the check.
async function migrateStored() {
  const s = await chrome.storage.local.get(['startCommand', 'bridgeInfo']);
  const bi = s.bridgeInfo && typeof s.bridgeInfo === 'object' ? s.bridgeInfo : {};
  if (s.startCommand === undefined && !('installCommand' in bi) && !('pairWindowCommand' in bi)) return;
  const facts = T.factsFromOldCommand(bi.installCommand) || (typeof s.startCommand === 'string' ? T.factsFromOldCommand(`${s.startCommand} --install`) : null);
  await chrome.storage.local.set({ bridgeInfo: { autoStart: bi.autoStart === true, ...(facts || {}) } });
  await chrome.storage.local.remove('startCommand');
}
const migrated = migrateStored().catch(() => {});

async function getSettings() {
  await migrated;
  const s = await chrome.storage.local.get(['settings', 'token', 'bridgeInfo', 'nameHint']);
  const settings = { ...DEFAULTS, ...(s.settings || {}) };
  settings.models = { ...DEFAULTS.models, ...((s.settings && s.settings.models) || {}) };
  const bridgeInfo = cleanInfo(s.bridgeInfo);
  // Commands built here from the checked paths and this profile's port.
  return { settings, token: typeof s.token === 'string' ? s.token : '', bridgeInfo, commands: T.commands(bridgeInfo, settings.port), nameHint: typeof s.nameHint === 'string' ? s.nameHint : '' };
}

function cleanPatch(patch, fromOptions) {
  const out = {};
  if (!patch || typeof patch !== 'object') return out;
  if (BACKENDS.includes(patch.backend)) out.backend = patch.backend;
  if (TONES.includes(patch.tone)) out.tone = patch.tone;
  if (LANGS.includes(patch.language)) out.language = patch.language;
  if (LENGTHS.includes(patch.length)) out.length = patch.length;
  if (typeof patch.pinned === 'boolean') out.pinned = patch.pinned;
  if (typeof patch.signoff === 'string') out.signoff = patch.signoff.replace(/\r\n?/g, '\n').slice(0, 200);
  if (typeof patch.signoffOn === 'boolean') out.signoffOn = patch.signoffOn;
  if (typeof patch.signoffDismissed === 'boolean') out.signoffDismissed = patch.signoffDismissed;
  if (fromOptions) {
    if (typeof patch.learnStyle === 'boolean') out.learnStyle = patch.learnStyle;
    if (typeof patch.examplesCloud === 'boolean') out.examplesCloud = patch.examplesCloud;
    const port = Number(patch.port);
    if (Number.isInteger(port) && port > 1024 && port < 65536) out.port = port;
    if (typeof patch.style === 'string') out.style = patch.style.slice(0, 2000);
    if (patch.models && typeof patch.models === 'object') {
      out.models = {};
      for (const k of ['ollama', 'claude', 'codex', 'openrouter']) if (typeof patch.models[k] === 'string') out.models[k] = patch.models[k].trim().slice(0, 100);
    }
  }
  return out;
}

// Installs from before the connect wizard (extension 0.1.x) used "arete" as
// the built-in local model name. Keep it for them when they never changed it.
const LEGACY_OLLAMA_MODEL = 'arete';
chrome.runtime.onInstalled.addListener(async (d) => {
  if (!d || d.reason !== 'update' || !/^0\.1\./.test(String(d.previousVersion || ''))) return;
  const s = await chrome.storage.local.get('settings');
  // 0.1.x stored settings only after a first change; untouched installs used the default.
  if (!s.settings || typeof s.settings !== 'object') return void (await chrome.storage.local.set({ settings: { models: { ollama: LEGACY_OLLAMA_MODEL } } }));
  const models = s.settings.models && typeof s.settings.models === 'object' ? s.settings.models : {};
  if (typeof models.ollama === 'string') return;
  await chrome.storage.local.set({ settings: { ...s.settings, models: { ...models, ollama: LEGACY_OLLAMA_MODEL } } });
});

async function saveSettings(patch, fromOptions) {
  const { settings } = await getSettings();
  const clean = cleanPatch(patch, fromOptions);
  const next = { ...settings, ...clean, models: { ...settings.models, ...(clean.models || {}) } };
  await chrome.storage.local.set({ settings: next });
  return next;
}

function base(port) {
  return `http://127.0.0.1:${port}`;
}

function err(code, message, fix) {
  return { ok: false, error: { code, message, fix: fix || '' } };
}

// The bridge is down. An extension cannot start a program on the Mac.
// Never proven a bridge in this profile: point to the one-file installer
// (Terminal folded away). Proven one before: the one command that starts it
// again, built here from the checked paths (never a string from the bridge).
async function bridgeDownError() {
  const { bridgeInfo, commands: cmds } = await getSettings();
  if (!cmds) {
    const e = err('BRIDGE_DOWN', `The ${PRODUCT} bridge is not running on this Mac.`, `Download and open the ${PRODUCT} Bridge installer. It sets everything up, no Terminal needed. Then click Check again.`);
    e.error.download = BRIDGE_DOWNLOAD_URL;
    e.error.devCommand = DEV_INSTALL_COMMAND;
    return e;
  }
  const again = bridgeInfo.bundled ? `Open the ${PRODUCT} Bridge installer again, or paste this in Terminal` : 'Paste this in Terminal';
  const e = err(
    'BRIDGE_DOWN',
    bridgeInfo.autoStart ? `The ${PRODUCT} bridge is not running, even though auto-start is on.` : `The ${PRODUCT} bridge is not running.`,
    bridgeInfo.autoStart ? `${again} to start it again:` : `${again} once. It starts the bridge now and every time you log in:`
  );
  e.error.command = cmds.install;
  if (bridgeInfo.bundled) e.error.download = BRIDGE_DOWNLOAD_URL;
  e.error.autoStart = !!bridgeInfo.autoStart;
  return e;
}

// Something answers on the port, but it is not a bridge that can prove it
// knows this profile's pairing. Nothing secret is sent to it.
function passDown(r) {
  return ['BRIDGE_DOWN', 'TIMEOUT'].includes(r.error.code) ? r : impostorError();
}
function impostorError() {
  return err('NOT_OUR_BRIDGE', `Something else is using ${PRODUCT}'s port.`, `Nothing was sent to it. Quit the program that uses this port, or pick another port in ${PRODUCT} Options, Advanced. Then click Check again.`);
}

// `proven`: the bridge proved itself for this call, so its own words may be
// shown. Otherwise only the error code is kept and the words are ours.
async function call(path, { method = 'GET', body, token, timeoutMs = 8000, proven = false } = {}) {
  const { settings } = await getSettings();
  const headers = {};
  if (method === 'POST' || method === 'DELETE') {
    headers['Content-Type'] = 'application/json';
    headers['X-Jotmail'] = '1';
  }
  if (token) headers['Authorization'] = `Bearer ${token}`;
  let res;
  try {
    res = await fetch(base(settings.port) + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
    });
  } catch (e) {
    if (e && e.name === 'TimeoutError') return err('TIMEOUT', 'The bridge did not answer in time.', 'Try again, try a shorter note, or switch models.');
    return bridgeDownError();
  }
  let data = null;
  try {
    data = await res.json();
  } catch {
    return err('BAD_REPLY', `The bridge sent an unexpected reply (HTTP ${res.status}).`, 'Restart the bridge.');
  }
  if (!res.ok || !data || data.ok === false) {
    const e = (data && data.error) || {};
    const code = typeof e.code === 'string' && /^[A-Z_]{1,40}$/.test(e.code) ? e.code : `HTTP_${res.status}`;
    if (!proven) {
      const out = err(code, `The bridge said no (${code}).`, '');
      if (Number.isInteger(e.triesLeft) && e.triesLeft >= 0 && e.triesLeft <= 5) out.error.triesLeft = e.triesLeft;
      return out;
    }
    const str = (v) => (typeof v === 'string' ? v.slice(0, 500) : '');
    return err(code, str(e.message) || `Bridge error (HTTP ${res.status}).`, str(e.fix));
  }
  return { ok: true, data };
}

// Mutual proof. Asks GET /health?quick=1 with a key
// id and a fresh nonce, no token. Only the real bridge, which stores this
// profile's token hash, can answer with the right HMAC.
// -> { ok: true, data } | { ok: false, unknownKey: true, data } | error
async function prove(token) {
  const { settings, commands: cmds } = await getSettings();
  const nonce = T.newNonce();
  const kid = await T.kidFor(token);
  const r = await call(`/health?quick=1&kid=${kid}&nonce=${nonce}`, { timeoutMs: 8000 });
  // Only our own "down" and "timeout" pass; any other answer is not a proof.
  if (!r.ok) return passDown(r);
  const d = r.data;
  if (!d || d.name !== 'jotmail-bridge') return impostorError();
  if (!('proof' in d)) {
    // A bridge from before Round 10 (or something posing as one). Send nothing.
    const e = err('BRIDGE_OLD', `The ${PRODUCT} bridge is an older version and needs a restart.`, cmds ? 'Paste this in Terminal to restart it:' : `Restart the ${PRODUCT} bridge (or open the ${PRODUCT} Bridge installer again), then click Check again.`);
    if (cmds) e.error.command = cmds.restart;
    return e;
  }
  if (d.proof === null) return { ok: false, unknownKey: true, data: d };
  if (T.sameHex(d.proof, await T.proofFor(token, settings.port, nonce))) return { ok: true, data: d };
  return impostorError();
}

const MISMATCH = () => err('BAD_TOKEN', `This browser's pairing no longer matches the ${PRODUCT} bridge.`, `Open ${PRODUCT} Options and click Pair.`);

// A call that carries the token (and maybe email text): only after the proof.
async function provenCall(path, opts = {}) {
  const { token } = await getSettings();
  if (!token) return err('NOT_PAIRED', `${PRODUCT} is not paired with the bridge yet.`, `Open ${PRODUCT} Options (click the ${PRODUCT} icon) and click Pair.`);
  const p = await prove(token);
  if (!p.ok) return p.unknownKey ? MISMATCH() : p;
  return call(path, { ...opts, token, proven: true });
}

// Ask the bridge to load the local model into memory now (it answers at
// once; the load runs on its own). Sent when a compose window opens, so a
// model that takes 10 to 20 s to load is ready before the first Generate.
// Only when Local is the saved choice. No email text is involved.
async function warm() {
  const { token, settings: st } = await getSettings();
  const lm = String((st && st.models && st.models.ollama) || '');
  if (!token || !st || st.backend !== 'ollama' || !MODEL_NAME.test(lm)) return { ok: true, warmed: false };
  const r = await provenCall(`/health?quick=1&warm=${encodeURIComponent(lm)}`, { timeoutMs: 8000 });
  return { ok: true, warmed: !!(r && r.ok) };
}

// Unpacked (developer) installs only: when the files on disk change, reload
// the extension by itself. Store installs have update_url and never do this.
// Called only with a proven, paired /health. Never twice for the same files,
// and at most once per 30 seconds (the record is in storage.local, which a
// reload does not clear).
const DEV_INSTALL = !('update_url' in chrome.runtime.getManifest());
const RELOAD_GAP_MS = 30000;
async function devAutoReload(extHash) {
  if (!DEV_INSTALL || typeof extHash !== 'string' || !/^[0-9a-f]{16}$/.test(extHash)) return;
  const s = await chrome.storage.session.get('loadedHash');
  if (!s.loadedHash) return void (await chrome.storage.session.set({ loadedHash: extHash }));
  if (s.loadedHash === extHash) return;
  const l = await chrome.storage.local.get('devReload');
  const last = l.devReload && typeof l.devReload === 'object' ? l.devReload : {};
  if (last.hash === extHash) return void (await chrome.storage.session.set({ loadedHash: extHash }));
  if (Date.now() - (Number(last.at) || 0) < RELOAD_GAP_MS) return;
  await chrome.storage.local.set({ devReload: { hash: extHash, at: Date.now() } });
  await chrome.storage.session.remove('loadedHash');
  chrome.runtime.reload();
}

// The bridge, as the Options page and the panel see it. `commands` are built
// here from checked paths.
async function health() {
  const { token: t, settings: st } = await getSettings();
  if (!t) {
    // Not paired: only "is it our bridge, and is first-time pairing open".
    const r = await call('/health?quick=1', { timeoutMs: 8000 });
    if (!r.ok) return passDown(r);
    if (!r.data || r.data.name !== 'jotmail-bridge') return impostorError();
    return { ok: true, data: { ok: true, name: r.data.name, paired: r.data.paired === true, firstPairOpen: r.data.firstPairOpen === true, pairedToCaller: false, havePairing: false, commands: (await getSettings()).commands } };
  }
  const p = await prove(t);
  if (!p.ok && !p.unknownKey) return p;
  if (p.unknownKey) {
    const d = p.data;
    return { ok: true, data: { ok: true, name: d.name, paired: d.paired === true, firstPairOpen: d.firstPairOpen === true, pairedToCaller: false, havePairing: true, commands: (await getSettings()).commands } };
  }
  // Local model picked: ask the bridge to load it now, so the first draft is fast.
  const lm = String((st && st.models && st.models.ollama) || '');
  const okName = MODEL_NAME.test(lm);
  const q = [];
  // Which local model to check, so "Ready" means the one she picked.
  if (okName) q.push(`model=${encodeURIComponent(lm)}`);
  if (okName && st.backend === 'ollama') q.push(`warm=${encodeURIComponent(lm)}`);
  const r = await call('/health' + (q.length ? `?${q.join('&')}` : ''), { timeoutMs: 8000, token: t, proven: true });
  if (!r.ok) return r;
  r.data.havePairing = true;
  if (r.data.pairedToCaller === true) {
    // Paths that fail the check are not kept (then no command is shown).
    await chrome.storage.local.set({ bridgeInfo: { autoStart: r.data.autoStart === true, ...(T.checkInstall(r.data) || {}) } });
    devAutoReload(r.data.extHash).catch(() => {});
  }
  // Facts only leave here as commands we built.
  delete r.data.serverPath;
  delete r.data.nodePath;
  r.data.commands = (await getSettings()).commands;
  return r;
}

// Pair words and commands are ours: the answer may come from something that
// is not the bridge.
function pairError(e, cmds, port) {
  const reset = cmds ? cmds.reset : T.installerCommand('--reset-pairing', port);
  const open = cmds ? cmds.pairWindow : T.installerCommand('--pair-window', port);
  const alt = cmds ? '' : 'From a source folder instead: node bridge/server.js --pair-window';
  const out = (code, message, fix, command, extra = {}) => {
    const o = err(code, message, fix);
    if (command) o.error.command = command;
    if (command && alt && command === open) o.error.altCommand = alt;
    Object.assign(o.error, extra);
    return o;
  };
  switch (e.code) {
    case 'CODE_REQUIRED':
      return out('CODE_REQUIRED', 'Enter the 6-digit code shown in Terminal.', '', '', { needCode: true });
    case 'BAD_CODE': {
      const n = Number.isInteger(e.triesLeft) ? e.triesLeft : null;
      return out('BAD_CODE', `That code is not right.${n !== null ? ` ${n} ${n === 1 ? 'try' : 'tries'} left.` : ''}`, 'Check the code in Terminal and type it again.', '', { needCode: true });
    }
    case 'TOO_MANY_TRIES':
      return out('TOO_MANY_TRIES', 'Too many wrong codes, so pairing closed.', 'For a new code, paste this in Terminal, then click Pair and type the code it shows:', open);
    case 'PAIR_WINDOW_CLOSED':
      return out('PAIR_WINDOW_CLOSED', 'Pairing is closed right now.', 'To open it, paste this in Terminal, then click Pair and type the 6-digit code it shows:', open);
    case 'PAIR_FULL':
      return out('PAIR_FULL', `${PRODUCT} is already paired with 8 Chrome profiles, the most it allows.`, 'To start over, paste this in Terminal, then pair each profile again:', reset);
    case 'PAIRED_TO_OTHER':
      return out('PAIRED_TO_OTHER', `The bridge is paired with a different copy of the ${PRODUCT} extension.`, 'To start over, paste this in Terminal, then click Pair again:', reset);
    case 'BAD_ORIGIN':
      return out('BAD_ORIGIN', `Only the ${PRODUCT} extension can pair.`, '');
    default:
      return e.code === 'BRIDGE_DOWN' || e.code === 'TIMEOUT' || e.code === 'NOT_OUR_BRIDGE' ? { ok: false, error: e } : out(e.code, 'Pairing did not work.', 'Click Check again, then Pair.');
  }
}

async function pair(code) {
  const { token: old, commands: cmds, settings } = await getSettings();
  const c = typeof code === 'string' ? code.replace(/\s+/g, '') : '';
  const hasCode = /^\d{6}$/.test(c);
  if (old) {
    // Still paired? Then there is nothing to do: no window, no code.
    const p = await prove(old);
    if (p.ok) {
      const r = await call('/pair', { method: 'POST', body: {}, token: old, proven: true });
      if (r.ok && r.data.alreadyPaired === true) return { ok: true, alreadyPaired: true };
    } else if (!p.unknownKey) return p; // not our bridge, older bridge, or down: send nothing
    // This profile was paired, and the answer says the bridge no longer
    // knows it. Anything on the port can say that, so a one-click re-pair is
    // not allowed here: it needs the Terminal code (--pair-window). The old
    // token stays until a new one arrives.
    if (!hasCode) return pairError({ code: 'CODE_REQUIRED' }, cmds, settings.port);
  }
  // A fresh pair. The old token (if any) is never sent.
  const body = {};
  if (hasCode) body.code = c;
  const r = await call('/pair', { method: 'POST', body });
  if (r.ok && typeof r.data.token === 'string' && /^[A-Za-z0-9_-]{20,200}$/.test(r.data.token)) {
    await chrome.storage.local.set({ token: r.data.token });
    return { ok: true };
  }
  if (r.ok) return impostorError();
  return pairError(r.error, cmds, settings.port);
}

async function draft(payload) {
  const { settings } = await getSettings();
  const p = payload && typeof payload === 'object' ? payload : {};
  const backend = BACKENDS.includes(p.backend) ? p.backend : settings.backend;
  const body = {
    backend,
    model: settings.models[backend] || '',
    notes: String(p.notes || ''),
    subject: String(p.subject || ''),
    recipients: Array.isArray(p.recipients) ? p.recipients.map(String).slice(0, 20) : [],
    body: String(p.body || ''),
    thread: Array.isArray(p.thread) ? p.thread.slice(0, 20).map((m) => ({ from: String((m && m.from) || ''), text: String((m && m.text) || '') })) : [],
    isReply: !!p.isReply,
    tone: TONES.includes(p.tone) ? p.tone : settings.tone,
    language: LANGS.includes(p.language) ? p.language : settings.language,
    length: LENGTHS.includes(p.length) ? p.length : settings.length,
    action: ACTIONS.includes(p.action) ? p.action : '',
    style: settings.style,
    account: typeof p.account === 'string' && /^[0-9a-f]{10}$/.test(p.account) ? p.account : 'unknown',
    useExamples: settings.learnStyle !== false,
    examplesCloud: settings.examplesCloud === true,
    // The bridge adds it to the end of the result (the model never sees it).
    signoff: settings.signoffOn === true && typeof settings.signoff === 'string' ? settings.signoff : '',
  };
  const r = await provenCall('/draft', { method: 'POST', body, timeoutMs: DRAFT_TIMEOUT_MS });
  if (!r.ok && ['NOT_PAIRED', 'BAD_TOKEN', 'WRONG_ORIGIN'].includes(r.error.code)) {
    r.error.fix = r.error.fix || `Open ${PRODUCT} Options and click Pair.`;
  }
  return r;
}

// Learning from sent emails. Silent: any failure is dropped.
async function styleExample(text, account) {
  const { settings, token } = await getSettings();
  if (settings.learnStyle === false || !token || typeof text !== 'string' || text.trim().length < 15) return { ok: true, stored: false };
  const acct = typeof account === 'string' && /^[0-9a-f]{10}$/.test(account) ? account : 'unknown';
  const r = await provenCall('/style', { method: 'POST', body: { text: text.slice(0, 5000), account: acct } });
  return r.ok ? { ok: true, stored: !!r.data.stored } : { ok: true, stored: false };
}

// Recent model drafts (squashed text, last 20) for this browser session, so
// "skip unedited model output" survives a new compose body (Undo send).
// chrome.storage.session lives in memory and is cleared when Chrome quits.
async function recentOutputs() {
  try {
    const r = await chrome.storage.session.get('outputs');
    return Array.isArray(r.outputs) ? r.outputs : [];
  } catch {
    return [];
  }
}
async function rememberOutput(text) {
  if (typeof text !== 'string' || !text.trim()) return { ok: true };
  const list = (await recentOutputs()).filter((x) => x !== text);
  list.push(text.slice(0, 5000));
  await chrome.storage.session.set({ outputs: list.slice(-20) });
  return { ok: true };
}

async function authed(path, method, body) {
  return provenCall(path, { method, body, timeoutMs: 15000 });
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  // Only our own Gmail content script or our own Options page.
  if (!senderAllowed(sender, chrome.runtime.id, chrome.runtime.getURL('options.html'))) return false;
  if (!msg || typeof msg.type !== 'string') return false;
  const fromOptions = typeof sender.url === 'string' && sender.url.startsWith(chrome.runtime.getURL('options.html'));
  const work = (async () => {
    switch (msg.type) {
      case 'getSettings': {
        const { settings, token, nameHint, bridgeInfo } = await getSettings();
        const { commands } = await getSettings();
        return { ok: true, settings, paired: !!token, nameHint, bridgeInfo: { autoStart: bridgeInfo.autoStart, bundled: bridgeInfo.bundled === true }, commands };
      }
      case 'testHooks': {
        // Test switches for the browser tests.
        // Only an unpacked install reads them, and only from this
        // extension's own storage, which no web page can write.
        if (!DEV_INSTALL) return { ok: true };
        const s = await chrome.storage.local.get('testHooks');
        const h = s.testHooks && typeof s.testHooks === 'object' ? s.testHooks : {};
        return { ok: true, openShadow: h.openShadow === true, allowUntrusted: h.allowUntrusted === true };
      }
      case 'setNameHint': {
        // First name read from Gmail's account button, to prefill the
        // sign-off. Kept only in this Chrome profile; never sent anywhere.
        const n = typeof msg.name === 'string' ? msg.name.trim() : '';
        if (!n || n.length > 40 || /[@\n<>]/.test(n)) return { ok: false };
        await chrome.storage.local.set({ nameHint: n });
        return { ok: true };
      }
      case 'suggestedSignoff': {
        // Only the suggested closing, never the stored emails themselves.
        const r = await authed('/style', 'GET');
        return { ok: true, suggestion: r.ok && typeof r.data.suggestedSignoff === 'string' ? r.data.suggestedSignoff : '' };
      }
      case 'saveSettings':
        return { ok: true, settings: await saveSettings(msg.patch, fromOptions) };
      case 'health':
        return health();
      case 'warm':
        return warm();
      case 'pair':
        return pair(typeof msg.code === 'string' ? msg.code.slice(0, 20) : '');
      case 'forgetPairing':
        if (!fromOptions) return err('NOT_ALLOWED', 'Not allowed here.');
        await chrome.storage.local.remove('token');
        return { ok: true };
      case 'draft':
        return draft(msg.payload);
      case 'styleExample':
        return styleExample(msg.text, msg.account);
      case 'rememberOutput':
        return rememberOutput(msg.text);
      case 'recentOutputs':
        return { ok: true, outputs: await recentOutputs() };
      case 'styleList':
        if (!fromOptions) return err('NOT_ALLOWED', 'Not allowed here.');
        return authed('/style', 'GET');
      case 'styleClear':
        if (!fromOptions) return err('NOT_ALLOWED', 'Not allowed here.');
        return authed(typeof msg.account === 'string' && /^([0-9a-f]{10}|unknown)$/.test(msg.account) ? `/style?account=${msg.account}` : '/style', 'DELETE');
      case 'connect':
        // Opens Terminal with the CLI's own sign-in command (fixed in the bridge).
        if (!['claude', 'codex'].includes(msg.backend)) return err('BAD_BACKEND', 'Sign-in works only for Claude and Codex.');
        return authed('/connect', 'POST', { backend: msg.backend });
      case 'openOptions':
        if (['models', 'writing', 'privacy', 'advanced', 'start'].includes(msg.section)) chrome.tabs.create({ url: chrome.runtime.getURL(`options.html#${msg.section}`) });
        else chrome.runtime.openOptionsPage();
        return { ok: true };
      case 'openrouterModels':
        if (!fromOptions) return err('NOT_ALLOWED', 'Not allowed here.');
        return authed('/openrouter/models', 'GET');
      case 'ollamaModels': {
        // The local models Ollama has (names and sizes), for the connect wizard.
        if (!fromOptions) return err('NOT_ALLOWED', 'Not allowed here.');
        const { settings } = await getSettings();
        const saved = String(settings.models.ollama || '');
        return authed(`/ollama/models${MODEL_NAME.test(saved) ? `?saved=${encodeURIComponent(saved)}` : ''}`, 'GET');
      }
      default:
        return err('UNKNOWN', 'Unknown request.');
    }
  })();
  work.then(sendResponse, (e) => sendResponse(err('INTERNAL', 'Extension error: ' + (e && e.message ? e.message : 'unknown'))));
  return true; // async response
});

chrome.action.onClicked.addListener(() => chrome.runtime.openOptionsPage());
