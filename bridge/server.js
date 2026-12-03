#!/usr/bin/env node
'use strict';
// jotmail bridge: a small local HTTP server that turns rough notes into an
// email draft using a model already on this Mac. Node built-ins only.
//
//   node bridge/server.js                  start (127.0.0.1:47823)
//   node bridge/server.js --install        start now and at every login (macOS)
//   node bridge/server.js --reset-pairing  forget the paired extension
//   node bridge/server.js --help           all commands

const http = require('node:http');
const crypto = require('node:crypto');
const cfgLib = require('./lib/config');
const sec = require('./lib/security');
const { buildPrompt, resolveLanguage } = require('./lib/prompt');
const styleLib = require('./lib/style');
const { findNewCommitments } = require('./lib/commitments');
const { cleanOutput, signNameFromStyle, firstNameFromRecipient } = require('./lib/cleanup');
const { makeLogger } = require('./lib/log');
const { makeBackends, validModel } = require('./backends');
const signinLib = require('./lib/signin');
const { applySignoff, normalizeSignoff, suggestSignoff } = require('./lib/signoff');
const autostart = require('./lib/autostart');
const proofLib = require('./lib/proof');
const os = require('node:os');

const VERSION = '0.2.0';
const PRODUCT = 'Nicely'; // product name in messages; rename here (internal names stay jotmail)
const path = require('node:path');
const fs = require('node:fs');
const quote = (p) => (/^[A-Za-z0-9_./-]+$/.test(p) ? p : `"${p.replace(/(["\\$`])/g, '\\$1')}"`);
const SERVER_PATH = path.resolve(__filename);
// Installed from the Nicely Bridge package: a private Node runtime sits next
// to this folder (../runtime/node) and runs this file. Then every command
// shown to the user names that node, not a `node` on PATH (there may be none).
function bundledNode(execPath = process.execPath, dirname = __dirname) {
  try {
    const mine = path.join(dirname, '..', 'runtime', 'node');
    return fs.realpathSync(execPath) === fs.realpathSync(mine) ? execPath : '';
  } catch {
    return '';
  }
}
const BUNDLED_NODE = bundledNode();
const NODE_CMD = BUNDLED_NODE ? quote(BUNDLED_NODE) : 'node';
// Commands for this Terminal (CLI output only). They are never sent to the
// extension: it builds its own commands from checked paths.
const START_COMMAND = `${NODE_CMD} ${quote(SERVER_PATH)}`;
const INSTALL_COMMAND = `${START_COMMAND} --install`;
const PAIR_WINDOW_COMMAND = `${START_COMMAND} --pair-window`;
const DEFAULT_PORT = 47823;
const PAIR_WINDOW_MS = 10 * 60 * 1000;
const MAX_CODE_TRIES = 5;

// Plain words only, no paths or commands: the Options page shows the command.
const SEE_ADVANCED = `${PRODUCT} Options, Advanced, shows the full command.`;
const FIX = {
  NOT_PAIRED: `Open the ${PRODUCT} Options page and click Pair.`,
  WRONG_ORIGIN: `This bridge is paired with a different extension. To start over, run the bridge with --reset-pairing in Terminal (${SEE_ADVANCED})`,
  BAD_TOKEN: `Pairing does not match. Open ${PRODUCT} Options and click Pair.`,
  PAIR_WINDOW_CLOSED: `To pair, run the bridge with --pair-window in Terminal (${SEE_ADVANCED}), then click Pair and type the 6-digit code it shows.`,
  PAIRED_TO_OTHER: `The bridge is paired with another extension. To start over, run the bridge with --reset-pairing in Terminal (${SEE_ADVANCED})`,
  PAIR_FULL: `To start over, run the bridge with --reset-pairing in Terminal (${SEE_ADVANCED}), then pair each Chrome profile again.`,
  CODE_REQUIRED: 'Type the 6-digit code shown in Terminal, then click Pair.',
  CONFIG_UNREADABLE: 'Check ~/.config/jotmail/config.json (it must be readable JSON). Nothing was changed.',
  BAD_CODE: 'Check the 6-digit code shown in Terminal and try again.',
  TOO_MANY_TRIES: `Run the bridge with --pair-window again for a new code (${SEE_ADVANCED})`,
  BUSY: 'Another draft is being written with this model. Wait a moment and try again.',
  TIMEOUT: 'The model took too long. Try again, try a shorter note, or switch models.',
  RATE_LIMITED: 'A sign-in window was opened a few seconds ago. Look for it in Terminal.',
};

class HttpError extends Error {
  constructor(status, code, message, fix) {
    super(message);
    this.status = status;
    this.code = code;
    this.fix = fix || FIX[code] || '';
  }
}

// A backend runs on this Mac unless it says otherwise. Ollama models named
// "...:cloud" or "...-cloud" run on Ollama's servers, so they are not local.
function isLocal(backend, model) {
  if (!backend.local) return false;
  if (backend.id === 'ollama' && /(:|-)cloud$/i.test(String(model || ''))) return false;
  return true;
}

function sendJson(res, status, obj) {
  if (res.headersSent || res.writableEnded) return;
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

function sendError(res, status, code, message, fix, extra) {
  sendJson(res, status, { ok: false, error: { code, message, fix: fix || FIX[code] || '', ...(extra || {}) } });
}

function readBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const len = Number(req.headers['content-length'] || 0);
    if (len > maxBytes) {
      req.resume();
      return reject(new HttpError(413, 'TOO_LARGE', `Request is larger than ${maxBytes} bytes.`, 'Shorten the notes or the draft.'));
    }
    const chunks = [];
    let size = 0;
    let over = false;
    req.on('data', (c) => {
      if (over) return; // keep draining, drop the data
      size += c.length;
      if (size > maxBytes) {
        over = true;
        chunks.length = 0;
        reject(new HttpError(413, 'TOO_LARGE', `Request is larger than ${maxBytes} bytes.`, 'Shorten the notes or the draft.'));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function parseJson(buf) {
  try {
    const v = JSON.parse(buf.toString('utf8') || '{}');
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('not an object');
    return v;
  } catch {
    throw new HttpError(400, 'BAD_JSON', 'Request body is not valid JSON.');
  }
}

// One generation at a time per backend, with a short waiting line.
function makeQueue(maxWaiting = 2) {
  const lanes = new Map();
  return {
    run(key, fn, signal) {
      let lane = lanes.get(key);
      if (!lane) lanes.set(key, (lane = { busy: false, waiting: [] }));
      if (lane.busy && lane.waiting.length >= maxWaiting) return Promise.reject(new HttpError(429, 'BUSY', 'Too many drafts waiting for this model.'));
      return new Promise((resolve, reject) => {
        const start = async () => {
          lane.busy = true;
          try {
            resolve(await fn());
          } catch (e) {
            reject(e);
          } finally {
            lane.busy = false;
            const next = lane.waiting.shift();
            if (next) next();
          }
        };
        if (lane.busy) {
          lane.waiting.push(start);
          // A caller that gives up while waiting frees its slot right away.
          if (signal)
            signal.addEventListener(
              'abort',
              () => {
              const i = lane.waiting.indexOf(start);
              if (i >= 0) {
                lane.waiting.splice(i, 1);
                reject(Object.assign(new Error('cancelled'), { code: 'ABORTED' }));
              }
              },
              { once: true }
            );
        } else start();
      });
    },
    depth(key) {
      const lane = lanes.get(key);
      return lane ? lane.waiting.length + (lane.busy ? 1 : 0) : 0;
    },
  };
}

function createBridge(opts = {}) {
  const env = opts.env || process.env;
  const port = Number(opts.port ?? env.JOTMAIL_PORT ?? DEFAULT_PORT);
  const dir = opts.configDir || cfgLib.configDir(env);
  const log = opts.log || makeLogger(process.stderr, { silent: env.JOTMAIL_QUIET === '1' });
  const timeoutMs = Number(opts.timeoutMs || env.JOTMAIL_TIMEOUT_MS || 120000);
  const maxBody = Number(opts.maxBody || 256 * 1024);
  const backends = opts.backends || makeBackends(env);
  const queue = makeQueue(opts.maxWaiting ?? 2);
  // Pairing windows:
  // - first-time setup: open for 10 minutes after start, only while no token
  //   exists at all, and closed by the first pair. One click, no code.
  // - every later pair: only through `--pair-window` (a marker file in the
  //   0700 config folder) plus the 6-digit code it prints. One window, one
  //   pair; MAX_CODE_TRIES wrong codes close it.
  const startedAt = Date.now();
  const pairWindowMs = Number(opts.pairWindowMs ?? env.JOTMAIL_PAIR_WINDOW_MS ?? PAIR_WINDOW_MS);
  const hasTokens = (cfg) => cfgLib.tokenList(cfg).length > 0;
  // A config file that exists but cannot be read never counts as "nothing
  // paired yet" (fail closed).
  const firstPairOpen = (cfg) => !hasTokens(cfg) && cfgLib.configState(dir) !== 'bad' && Date.now() - startedAt <= pairWindowMs;
  const markerWindow = () => cfgLib.pairWindow(dir, PAIR_WINDOW_MS);
  const codeTries = new Map(); // window id -> wrong codes so far
  const home = opts.home || env.HOME || os.homedir();
  cfgLib.ensureDir(dir);
  // Old configs held one token hash; move it into the list (it keeps working).
  try {
    const m = cfgLib.migrate(dir);
    if (m === true) log({ event: 'config.migrate', status: 200 });
    if (m === 'dropped') log({ event: 'config.migrate', status: 500, reason: 'old_token_hash_invalid' });
  } catch {}
  const scratch = cfgLib.scratchDir(dir);
  // Sign-in status for the CLI backends, and the "Sign in" launcher.
  const signin = opts.signin || signinLib.makeSignin({ dir, env, runImpl: opts.statusRunImpl, launchImpl: opts.launchImpl });
  const statusBudgetMs = Number(opts.statusBudgetMs ?? 2500);

  // /health never waits long for a status command.
  function signinStatus(id, bin) {
    let timer;
    const late = new Promise((resolve) => {
      timer = setTimeout(() => resolve({ signedIn: null, detail: 'Still checking the sign-in. Check again in a moment.' }), statusBudgetMs);
      if (timer.unref) timer.unref();
    });
    return Promise.race([signin.status(id, bin), late]).finally(() => clearTimeout(timer));
  }

  function ctxFor(cfg) {
    return { env, scratchDir: scratch, paths: cfg.paths || {}, fetchImpl: opts.fetchImpl, spawnImpl: opts.spawnImpl, keychain: opts.keychain };
  }

  let lastWarm = 0;
  // Fingerprint of the extension folder next to this bridge. A dev (unpacked)
  // extension reloads itself when this changes, so no click at chrome://extensions.
  let extHashCache = { at: 0, value: '' };
  function extensionHash() {
    if (Date.now() - extHashCache.at < 2000) return extHashCache.value;
    let value = '';
    try {
      const root = path.join(__dirname, '..', 'extension');
      const hash = crypto.createHash('sha256');
      const walk = (dir) => {
        for (const ent of fs.readdirSync(dir, { withFileTypes: true }).sort((x, y) => (x.name < y.name ? -1 : 1))) {
          const full = path.join(dir, ent.name);
          if (ent.isDirectory()) walk(full);
          else if (/\.(js|html|json|css|png|svg)$/.test(ent.name)) {
            const st = fs.statSync(full);
            hash.update(`${path.relative(root, full)}:${st.size}:${Math.floor(st.mtimeMs)}\n`);
          }
        }
      };
      walk(root);
      value = hash.digest('hex').slice(0, 16);
    } catch {
      value = '';
    }
    extHashCache = { at: Date.now(), value };
    return value;
  }
  // Only what the extension needs to build its own commands: absolute paths,
  // never a command string.
  function installFacts() {
    const f = { bundled: !!BUNDLED_NODE, serverPath: SERVER_PATH };
    if (BUNDLED_NODE) f.nodePath = BUNDLED_NODE;
    return f;
  }

  async function health(req, res, origin) {
    const cfg = cfgLib.load(dir);
    const params = new URL(req.url, 'http://127.0.0.1').searchParams;
    const paired = hasTokens(cfg);
    // The caller holds a valid token (and, if it sent one, the paired Origin).
    const mine = paired && (origin === undefined || origin === cfg.pairedOrigin) && cfgLib.tokenMatches(cfg, sec.bearer(req));
    const addr = server.address();
    const out = { ok: true, name: 'jotmail-bridge', version: VERSION, paired };
    // First-time setup is the only pairing state anyone may see.
    if (!paired) out.firstPairOpen = firstPairOpen(cfg);
    // Proof for the extension: an HMAC over its nonce (bridge/lib/proof.js).
    // Always present (null when not asked or the key is unknown), so the
    // extension can tell this bridge from an older one.
    out.proof = paired ? proofLib.proofFor(cfgLib.tokenList(cfg).map((t) => t.hash), params.get('kid'), params.get('nonce'), addr && addr.port ? addr.port : port) : null;
    // The CLI (--pair-window) asks "do you see my window?" with the window id
    // it wrote. Without that id nothing about the window is said.
    const wid = params.get('window');
    if (wid && /^[0-9a-f]{32}$/.test(wid)) {
      const w = markerWindow();
      out.windowSeen = !!w && w.id === wid;
    }
    // Not paired with this caller: nothing more. No paths, no sign-in or key
    // state, no model checks, and no process is started.
    if (!mine) return sendJson(res, 200, out);

    out.pairedToCaller = true;
    out.autoStart = autostart.installedSync(home);
    out.background = env.JOTMAIL_LAUNCHD === '1';
    out.pairingOpen = !!markerWindow();
    // A paired caller may ask to load the local model early (at most once a minute).
    // Before the quick return: the extension asks this way when a compose
    // window opens, so the model is in memory by the time she clicks Generate.
    const warm = params.get('warm') || '';
    if (warm && validModel(warm) && backends.ollama && typeof backends.ollama.warm === 'function' && Date.now() - lastWarm > 60000) {
      lastWarm = Date.now();
      // reason: "compose" = asked when a compose window opened; "panel" = the full check.
      log({ event: 'warm', backend: 'ollama', model: warm, reason: params.get('quick') === '1' ? 'compose' : 'panel' });
      Promise.resolve(backends.ollama.warm(warm, { env })).catch(() => {});
    }
    // Quick form for a fast check: no model checks, so it answers at once.
    if (params.get('quick') === '1') return sendJson(res, 200, out);
    // The extension says which local model it uses, so "Ready" means that one.
    const askModel = params.get('model') || '';
    const localModel = askModel && validModel(askModel) ? askModel : '';
    const entries = await Promise.all(
      Object.values(backends).map(async (b) => {
        let r;
        try {
          const model = (b.id === 'ollama' && localModel) || (cfg.models && cfg.models[b.id]) || b.defaultModel;
          // Real runs only: also load the OpenRouter model list early (never in tests).
          r = await b.check({ ...ctxFor(cfg), model, home, prefetch: !opts.fetchImpl && env.JOTMAIL_FAKE_BACKEND !== '1' });
        } catch {
          r = { ok: false, detail: 'Check failed.' };
        }
        const entry = { ok: !!r.ok, detail: r.detail || '', label: b.label, local: !!b.local, defaultModel: b.defaultModel };
        if (typeof r.keyPresent === 'boolean') entry.keyPresent = r.keyPresent;
        // Local model: running, installed and how many models (no names here;
        // the names are on the paired GET /ollama/models).
        if (typeof r.running === 'boolean') entry.running = r.running;
        if (typeof r.installed === 'boolean') entry.installed = r.installed;
        if (typeof r.modelCount === 'number') entry.modelCount = r.modelCount;
        // CLI backends: real sign-in state (a boolean only, never account details).
        if (Object.prototype.hasOwnProperty.call(signinLib.STATUS, b.id)) {
          if (r.ok && r.path) {
            const s = await signinStatus(b.id, r.path).catch(() => ({ signedIn: null, detail: '' }));
            entry.signedIn = s.signedIn;
            if (s.detail) entry.detail = s.detail;
          } else entry.signedIn = null;
        }
        return [b.id, entry];
      })
    );
    sendJson(res, 200, {
      ...out,
      extHash: extensionHash(),
      // Installed from the Nicely Bridge package (private Node runtime), and
      // where. Facts only; the extension builds the commands.
      ...installFacts(),
      backends: Object.fromEntries(entries),
    });
  }

  async function pair(req, res, origin) {
    const input = parseJson(await readBody(req, 4096));
    const cfg = cfgLib.load(dir);
    const deny = (status, code, msg, extra) => {
      log({ event: 'pair', status, code });
      sendError(res, status, code, msg, '', extra);
    };
    if (cfgLib.configState(dir) === 'bad') return deny(503, 'CONFIG_UNREADABLE', 'The bridge cannot read its settings file, so pairing is closed.');
    // A profile that still holds a valid token: nothing to do, no window or
    // code needed. (The extension sends its token only after the bridge
    // proved itself.)
    if (hasTokens(cfg) && origin === cfg.pairedOrigin && cfgLib.tokenMatches(cfg, sec.bearer(req))) {
      log({ event: 'pair', status: 200, code: 'ALREADY_PAIRED' });
      return sendJson(res, 200, { ok: true, alreadyPaired: true });
    }
    if (!cfgLib.EXT_ORIGIN_RE.test(origin || '')) return deny(409, 'BAD_ORIGIN', `Only the ${PRODUCT} extension can pair.`);
    if (cfg.pairedOrigin && hasTokens(cfg) && cfg.pairedOrigin !== origin) return deny(409, 'PAIRED_TO_OTHER', 'The bridge is paired with another extension.');
    if (cfgLib.tokenList(cfg).length >= cfgLib.MAX_TOKENS && cfg.pairedOrigin) {
      return deny(409, 'PAIR_FULL', `${PRODUCT} is already paired with ${cfgLib.MAX_TOKENS} Chrome profiles, the most it allows.`);
    }
    let win = null;
    if (!firstPairOpen(cfg)) {
      win = markerWindow();
      if (!win) return deny(403, 'PAIR_WINDOW_CLOSED', 'Pairing is closed.');
      const code = typeof input.code === 'string' ? input.code.replace(/\s+/g, '') : '';
      if (!code) return deny(403, 'CODE_REQUIRED', 'Pairing needs the 6-digit code shown in Terminal.');
      if (!cfgLib.codeMatches(win, code)) {
        const tries = (codeTries.get(win.id) || 0) + 1;
        codeTries.set(win.id, tries);
        if (tries >= MAX_CODE_TRIES) {
          cfgLib.closePairWindow(dir);
          codeTries.delete(win.id);
          return deny(403, 'TOO_MANY_TRIES', 'Too many wrong codes. Pairing is closed.');
        }
        return deny(403, 'BAD_CODE', 'That code is not right.', { triesLeft: MAX_CODE_TRIES - tries });
      }
    }
    const r = cfgLib.pair(dir, origin);
    if (!r.ok) {
      const msg = { PAIR_FULL: `${PRODUCT} is already paired with ${cfgLib.MAX_TOKENS} Chrome profiles, the most it allows.`, BAD_ORIGIN: `Only the ${PRODUCT} extension can pair.` }[r.code] || 'The bridge is paired with another extension.';
      return deny(409, r.code, msg);
    }
    // One window, one pair: the marker goes away at once.
    cfgLib.closePairWindow(dir);
    if (win) codeTries.delete(win.id);
    log({ event: 'pair', status: 200, count: r.count, code: win ? 'WITH_CODE' : 'FIRST' });
    sendJson(res, 200, { ok: true, token: r.token });
  }

  // Paired endpoints. A GET from the extension may carry no Origin; then the
  // token alone decides (a web page cannot hold the token).
  function requireAuth(req, origin) {
    const cfg = cfgLib.load(dir);
    const o = origin === undefined && req.method === 'GET' ? cfg.pairedOrigin : origin;
    const auth = sec.authorized(cfg, o, sec.bearer(req));
    if (!auth.ok) throw new HttpError(401, auth.code, 'Not paired with this bridge.');
    return cfg;
  }

  async function styleRoute(req, res, origin) {
    requireAuth(req, origin);
    if (req.method === 'POST') {
      const input = parseJson(await readBody(req, 64 * 1024));
      const r = styleLib.add(dir, typeof input.text === 'string' ? input.text : '', Date.now(), log, input.account);
      log({ event: 'style.add', status: r.stored ? 200 : 204, reason: r.reason || 'stored' });
      return sendJson(res, 200, { ok: true, stored: r.stored, reason: r.reason || '', count: r.count });
    }
    if (req.method === 'DELETE') {
      const account = new URL(req.url, 'http://127.0.0.1').searchParams.get('account') || undefined;
      styleLib.clear(dir, account);
      log({ event: 'style.clear', status: 200, reason: account ? 'one_account' : 'all' });
      return sendJson(res, 200, { ok: true, count: styleLib.load(dir).length });
    }
    // GET never changes the store, even when it cannot be read.
    const r = styleLib.read(dir);
    if (r.error === 'unreadable') throw new HttpError(503, 'STYLE_UNREADABLE', 'The style examples file cannot be read.', 'Check the permissions of ~/.config/jotmail/style-examples.json.');
    if (r.error === 'corrupt') throw new HttpError(503, 'STYLE_CORRUPT', 'The style examples file is damaged.', 'It is reset (with a copy kept) the next time an example is saved, or click Delete all.');
    return sendJson(res, 200, { ok: true, count: r.examples.length, accounts: styleLib.accounts(r.examples), examples: r.examples, suggestedSignoff: suggestSignoff(r.examples) });
  }

  async function openrouterModels(req, res, origin) {
    requireAuth(req, origin);
    const b = backends.openrouter;
    if (!b || !b.models) throw new HttpError(404, 'NOT_FOUND', 'Not found.');
    try {
      const ids = await b.models(ctxFor({}));
      // `thinking`: models that always think before they write (slower for a short email).
      sendJson(res, 200, { ok: true, models: ids, thinking: typeof b.thinkingIds === 'function' ? b.thinkingIds() : [] });
    } catch (e) {
      throw new HttpError(502, 'BACKEND_FAILED', 'Could not load the OpenRouter model list.', 'Type the model id by hand.');
    }
  }

  // The local models Ollama has, for the connect wizard (paired callers only).
  // Names only, plus size; never anything typed in an email.
  async function ollamaModels(req, res, origin) {
    const cfg = requireAuth(req, origin);
    const b = backends.ollama;
    if (!b || typeof b.list !== 'function') throw new HttpError(404, 'NOT_FOUND', 'Not found.');
    const saved = new URL(req.url, 'http://127.0.0.1').searchParams.get('saved') || '';
    const r = await b.list({ ...ctxFor(cfg), home }, validModel(saved) ? saved : '', validModel);
    sendJson(res, 200, { ok: true, running: r.running, installed: r.installed, models: r.models.slice(0, 200), suggested: r.suggested });
  }

  // Opens Terminal with the fixed sign-in command for one CLI backend.
  // Only the backend id is read from the body, and only as a lookup key.
  async function connect(req, res, origin) {
    const cfg = requireAuth(req, origin);
    const input = parseJson(await readBody(req, 4096));
    const id = input.backend;
    if (typeof id !== 'string' || !Object.prototype.hasOwnProperty.call(signinLib.LOGIN, id) || !backends[id]) {
      throw new HttpError(400, 'BAD_BACKEND', 'Sign-in works only for Claude and Codex.', 'Pick Claude or Codex.');
    }
    const backend = backends[id];
    let r;
    try {
      r = await backend.check(ctxFor(cfg));
    } catch {
      r = { ok: false };
    }
    const name = signinLib.LOGIN[id].name;
    if (!r.ok || !r.path) throw new HttpError(503, 'BACKEND_UNAVAILABLE', `The ${name} command was not found on this Mac.`, `Install ${name} first (see the ${PRODUCT} README).`);
    let out;
    try {
      out = signin.connect(id, r.path);
    } catch {
      log({ event: 'connect', backend: id, status: 500, code: 'CONNECT_FAILED' });
      throw new HttpError(500, 'CONNECT_FAILED', 'Could not open the sign-in window.', `Open Terminal and sign in to ${name} by hand (see the ${PRODUCT} README).`);
    }
    if (!out.ok) {
      log({ event: 'connect', backend: id, status: 429, code: out.code });
      throw new HttpError(429, out.code, 'A sign-in window was opened a few seconds ago.');
    }
    log({ event: 'connect', backend: id, status: 200 });
    sendJson(res, 200, { ok: true, backend: id, message: 'A Terminal window opened. Finish sign-in there, then press Generate again.' });
  }

  async function draft(req, res, origin) {
    const cfg = requireAuth(req, origin);
    const buf = await readBody(req, maxBody);
    const input = parseJson(buf);
    const backendId = typeof input.backend === 'string' ? input.backend : 'ollama';
    const backend = backends[backendId];
    if (!backend) throw new HttpError(400, 'BAD_BACKEND', `Unknown model backend "${String(backendId).slice(0, 40)}".`, 'Pick Local, Claude, or Codex.');
    let model = typeof input.model === 'string' && input.model.trim() ? input.model.trim() : (cfg.models && cfg.models[backend.id]) || backend.defaultModel;
    if (model && !validModel(model)) throw new HttpError(400, 'BAD_MODEL', 'Model name has characters that are not allowed.', 'Use letters, numbers, dots, dashes, colons, or slashes.');

    // Style examples from the user's sent emails, same language as the output.
    // Examples go to a cloud backend only when the user turned that on.
    const examplesAllowed = input.useExamples !== false && (isLocal(backend, model) || input.examplesCloud === true);
    if (examplesAllowed) {
      try {
        input.examples = styleLib.pick(dir, resolveLanguage(input), undefined, log, input.account);
      } catch {
        input.examples = [];
      }
    } else input.examples = [];
    // Only a clean sign-off counts; the prompt then says "no closing line".
    input.signoff = normalizeSignoff(input.signoff);
    const prompt = buildPrompt(input, { marker: 'DATA-' + crypto.randomBytes(6).toString('hex') });
    const n = prompt.normalized;
    if (!n.notes && !n.body && !n.subject && !n.thread.length) {
      throw new HttpError(400, 'EMPTY', 'Nothing to write from.', 'Type a few notes, or put a draft in the email body.');
    }

    const ac = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) ac.abort();
    });

    const started = Date.now();
    log({ event: 'draft.start', backend: backend.id, model, inBytes: buf.length, queue: queue.depth(backend.id), examples: n.examples.length });
    let raw;
    try {
      raw = await queue.run(backend.id, () => {
        if (ac.signal.aborted) throw Object.assign(new Error('cancelled'), { code: 'ABORTED' });
        return backend.generate({ prompt, model, signal: ac.signal, timeoutMs }, ctxFor(cfg));
      }, ac.signal);
    } catch (e) {
      const ms = Date.now() - started;
      log({ event: 'draft.error', backend: backend.id, model, ms, code: e.code || 'ERROR' });
      if (e.code === 'NOT_SIGNED_IN') signin.invalidate(backend.id);
      if (e instanceof HttpError) throw e;
      if (e.code === 'ABORTED') return; // client is gone
      const status = e.code === 'TIMEOUT' ? 504 : e.code === 'BACKEND_UNAVAILABLE' ? 503 : 502;
      throw new HttpError(status, e.code || 'BACKEND_FAILED', e.message || 'Model failed.', e.fix);
    }
    const cleaned = cleanOutput(raw, {
      wantSubject: prompt.wantSubject,
      signName: signNameFromStyle(n.style),
      recipientFirstName: firstNameFromRecipient(n.recipients[0]),
    });
    const ms = Date.now() - started;
    if (!cleaned.body) throw new HttpError(502, 'BACKEND_FAILED', 'The model returned nothing usable.', 'Try again, or switch models.');
    log({ event: 'draft.done', backend: backend.id, model, ms, outChars: cleaned.body.length });
    // Commitments the model added that the user never wrote. Shown, not removed.
    // Not for Translate: the text is hers, just in another language.
    // Recipients count as known, so their own address is not flagged.
    const warnings = n.action === 'translate' ? [] : findNewCommitments(cleaned.body, `${n.notes}\n${n.body}\n${n.recipients.join('\n')}`);
    // Her sign-off, added by code (the model was told not to write one).
    const text = applySignoff(cleaned.body, input.signoff);
    // True when this model cannot skip its thinking step: the panel then says a faster one exists.
    const slowModel = typeof backend.alwaysThinks === 'function' && backend.alwaysThinks(model);
    sendJson(res, 200, { ok: true, text, subject: cleaned.subject || '', warnings, backend: backend.id, model: model || '', ms, ...(slowModel ? { slowModel: true } : {}) });
  }

  const server = http.createServer(async (req, res) => {
    const origin = req.headers.origin;
    // A request line that is not a valid URL (for example "//[") must get a
    // plain 400, never an exception that stops the bridge.
    let url;
    try {
      url = new URL(req.url, 'http://127.0.0.1');
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json', Connection: 'close' });
      res.end('{"ok":false,"error":{"code":"BAD_REQUEST","message":"Bad request."}}');
      return;
    }
    const p = url.pathname;
    try {
      const addr = server.address();
      if (!sec.hostAllowed(req.headers.host, addr && addr.port ? addr.port : port)) throw new HttpError(403, 'BAD_HOST', 'Host not allowed.');
      if (req.method === 'OPTIONS') throw new HttpError(403, 'NO_CORS', 'Not allowed.');
      if (!sec.originAllowed(origin, req.method, p)) throw new HttpError(403, 'BAD_ORIGIN', 'Origin not allowed.');
      if ((req.method === 'POST' || req.method === 'DELETE') && !sec.postShapeAllowed(req)) throw new HttpError(415, 'BAD_REQUEST_SHAPE', `Expected a JSON request from the ${PRODUCT} extension.`);

      if (req.method === 'GET' && p === '/health') return await health(req, res, origin);
      if (req.method === 'POST' && p === '/pair') return await pair(req, res, origin);
      if (req.method === 'POST' && p === '/draft') return await draft(req, res, origin);
      if (req.method === 'POST' && p === '/connect') return await connect(req, res, origin);
      if (p === '/style' && ['GET', 'POST', 'DELETE'].includes(req.method)) return await styleRoute(req, res, origin);
      if (req.method === 'GET' && p === '/openrouter/models') return await openrouterModels(req, res, origin);
      if (req.method === 'GET' && p === '/ollama/models') return await ollamaModels(req, res, origin);
      throw new HttpError(404, 'NOT_FOUND', 'Not found.');
    } catch (e) {
      const status = e.status || 500;
      if (status >= 400 && e.code !== 'NOT_FOUND') log({ event: 'reject', method: req.method, path: p.slice(0, 40), status, code: e.code || 'ERROR' });
      sendError(res, status, e.code || 'ERROR', e instanceof HttpError ? e.message : 'Internal error.', e.fix);
    }
  });
  server.requestTimeout = timeoutMs + 30000;
  server.headersTimeout = 10000;

  return {
    server,
    port,
    dir,
    listen() {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', () => {
          server.off('error', reject);
          resolve(server.address().port);
        });
      });
    },
    close() {
      return new Promise((resolve) => {
        server.close(() => resolve());
        if (server.closeAllConnections) server.closeAllConnections();
      });
    },
  };
}

function usage() {
  return [
    `${PRODUCT} bridge ` + VERSION,
    '',
    'Usage:',
    '  node bridge/server.js --install        Run once: starts the bridge now and at every login (macOS)',
    '  node bridge/server.js --status         Is auto-start on, and is the bridge answering?',
    '  node bridge/server.js --pair-window    Open pairing for one Chrome profile (prints a 6-digit code)',
    '  node bridge/server.js --restart        Restart the bridge',
    '  node bridge/server.js --uninstall      Turn auto-start off and stop the background bridge',
    '  node bridge/server.js                  Start in this Terminal window (stops when you close it)',
    '  node bridge/server.js --stop           Stop a bridge that was started in a Terminal window',
    '  node bridge/server.js --reset-pairing  Forget the paired extension, then exit',
    '  --port 47900                           Use another port (or set JOTMAIL_PORT)',
    '',
    'Config: ~/.config/jotmail/config.json   Log (auto-start): ~/.config/jotmail/bridge.log',
  ].join('\n');
}

function listenWithRetry(bridge, { retryMs, log }) {
  return new Promise((resolve) => {
    let said = false;
    const attempt = () =>
      bridge.listen().then(resolve, (e) => {
        if (e.code !== 'EADDRINUSE') {
          console.error('Could not start: ' + e.message);
          process.exit(1);
        }
        if (!said) log({ event: 'start.wait', status: 409, port: bridge.port, reason: 'port_in_use' });
        said = true;
        setTimeout(attempt, retryMs);
      });
    attempt();
  });
}

const print = (r) => {
  for (const l of r.lines) console.log(l);
  return r.code;
};

// Backstop: log and keep running if a request handler ever rejects.
process.on('unhandledRejection', (e) => {
  try {
    process.stderr.write(`unhandled: ${e && e.name ? e.name : 'error'}\n`);
  } catch {}
});

async function main(argv, deps = {}) {
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(usage());
    return 0;
  }
  const env = deps.env || process.env;
  const dir = cfgLib.configDir(env);
  if (argv.includes('--reset-pairing')) {
    cfgLib.resetPairing(dir);
    console.log(`Pairing reset. Restart the bridge (--restart). Then, within 10 minutes, click Pair in the ${PRODUCT} Options page of one Chrome profile.`);
    console.log('That profile may ask for a code: run this with --pair-window and type the code it shows. Every other profile needs --pair-window and its code too.');
    return 0;
  }
  const pi = argv.indexOf('--port');
  const port = pi >= 0 ? Number(argv[pi + 1]) : Number(env.JOTMAIL_PORT || DEFAULT_PORT);
  if (!(Number.isInteger(port) && port > 0 && port < 65536)) {
    console.error('Bad --port value.');
    return 2;
  }
  const ad = { ...deps, env };
  const opts = { port, serverPath: SERVER_PATH, configDir: dir, defaultPort: DEFAULT_PORT, deps: ad, nodeCmd: NODE_CMD, bundled: !!BUNDLED_NODE };
  const home = env.HOME || os.homedir();

  if (argv.includes('--install')) return print(await autostart.install(opts));
  if (argv.includes('--uninstall')) return print(await autostart.uninstall(opts));
  if (argv.includes('--status')) return print(await autostart.status(opts));
  if (argv.includes('--stop')) return print(await autostart.stopManual(opts));
  if (argv.includes('--pair-window')) {
    const w = cfgLib.openPairWindow(dir);
    const h = await (ad.probe || ((p, q) => autostart.probeHealth(p, { query: q })))(port, `window=${w.id}`);
    // Only say it is open when the running bridge sees this very window.
    if (h.jotmail && h.data && h.data.windowSeen === true) {
      console.log('Pairing is open for 10 minutes, for one Chrome profile.');
      console.log(`Code: ${w.code.slice(0, 3)} ${w.code.slice(3)}`);
      console.log(`In the Chrome profile you want to add: open ${PRODUCT} Options, click Pair, and type this code.`);
      return 0;
    }
    cfgLib.closePairWindow(dir);
    if (!h.jotmail) console.log(`No ${PRODUCT} bridge answers on port ${port}. Start it first (${INSTALL_COMMAND}), or add --port if it uses another port.`);
    else console.log(`The bridge on port ${port} did not open pairing. It may be an older version or use another config folder. Restart it (${START_COMMAND} --restart), then run this again.`);
    return 1;
  }
  if (argv.includes('--restart')) {
    const r = await autostart.restartAgent(opts);
    if (r) return print(r);
    const s = await autostart.stopManual(opts);
    if (s.code !== 0) return print(s);
    // Not installed: start here, in this window.
  }

  const background = env.JOTMAIL_LAUNCHD === '1';
  // Started by hand while another bridge already answers: say what is going on.
  if (!background) {
    const h = await autostart.probeHealth(port);
    if (h.jotmail) {
      if (autostart.installedSync(home)) {
        console.log(`${PRODUCT} is already running in the background (auto-start is on). Nothing to do.`);
        console.log(`To restart it: ${START_COMMAND} --restart`);
      } else {
        console.log(`A ${PRODUCT} bridge is already running on port ${port}, started in another Terminal window.`);
        console.log(`To stop it: press Ctrl+C in that window, or run: ${START_COMMAND} --stop`);
        console.log(`To have it start by itself at login instead: ${INSTALL_COMMAND}`);
      }
      return 0;
    }
    if (h.up) {
      console.error(`Port ${port} is used by another program, not ${PRODUCT}. Start with another port: ${START_COMMAND} --port ${port + 1}`);
      return 1;
    }
  }

  const bridge = createBridge({ port, env });
  const log = makeLogger(process.stderr, { silent: env.JOTMAIL_QUIET === '1' });
  try {
    // In the background, wait for the port instead of exiting (launchd would
    // only start it again).
    const p = background ? await listenWithRetry(bridge, { retryMs: 5000, log }) : await bridge.listen();
    const cfg = cfgLib.load(dir);
    console.log(`${PRODUCT} bridge ${VERSION} listening on http://127.0.0.1:${p}`);
    console.log(cfgLib.tokenList(cfg).length ? 'Paired with an extension. To add a Chrome profile, run this with --pair-window.' : `Not paired yet. Within 10 minutes, open the ${PRODUCT} Options page and click Pair.`);
    if (env.JOTMAIL_FAKE_BACKEND === '1') console.log('Fake backend is ON (tests only).');
    if (!background) {
      console.log('Leave this window open. Press Ctrl+C to stop.');
      console.log(`Tip: run this once instead, and it starts by itself at every login: ${INSTALL_COMMAND}`);
    }
  } catch (e) {
    if (e.code === 'EADDRINUSE') console.error(`Port ${bridge.port} is in use. Check with: ${START_COMMAND} --status`);
    else console.error('Could not start: ' + e.message);
    return 1;
  }
  const stop = () => bridge.close().then(() => process.exit(0));
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  return null; // keeps running
}

if (require.main === module) {
  main(process.argv.slice(2)).then(
    (code) => {
      if (typeof code === 'number') process.exitCode = code;
    },
    (e) => {
      console.error('Could not start: ' + (e && e.message ? e.message : 'unknown error'));
      process.exit(1);
    }
  );
}

module.exports = { createBridge, makeQueue, isLocal, HttpError, VERSION, DEFAULT_PORT, main, START_COMMAND, INSTALL_COMMAND, PAIR_WINDOW_COMMAND, bundledNode };
