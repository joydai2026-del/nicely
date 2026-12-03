'use strict';
// Sign-in status and "Sign in" launcher for the CLI backends (Claude, Codex).
//
// Status: runs the CLI's own status command (no shell, args array, short
// timeout) and keeps only a boolean. Account details in the output (email,
// organization) are never returned or logged.
//
// Sign in: writes a fixed .command script into the bridge's config folder
// (0700) and opens it in Terminal.app with /usr/bin/open (no shell). The
// command comes only from the LOGIN table below, keyed by backend id, plus
// the CLI path the bridge already resolved. Nothing from a request reaches
// the script, argv, or a shell. The browser sign-in page itself is approved
// by the user; nothing here signs in for her.
//
// Commands checked against `claude auth --help` (2.1.322) and
// `codex login --help` (0.162.1) on 2026-12-02.

const fs = require('node:fs');
const path = require('node:path');
const childProcess = require('node:child_process');
const { childEnv } = require('./paths');

const STATUS = {
  claude: ['auth', 'status', '--json'], // JSON with "loggedIn"; exit 0 either way
  codex: ['login', 'status'], // exit 0 "Logged in using ...", exit 1 "Not logged in"
};

const LOGIN = {
  claude: { args: ['auth', 'login'], name: 'Claude' },
  codex: { args: ['login'], name: 'Codex' },
};

const has = (obj, k) => typeof k === 'string' && Object.prototype.hasOwnProperty.call(obj, k);

// -> true | false | null (null = could not tell)
function parseClaudeStatus(stdout) {
  try {
    const j = JSON.parse(String(stdout || '').trim());
    return j && typeof j.loggedIn === 'boolean' ? j.loggedIn : null;
  } catch {
    return null;
  }
}

function parseCodexStatus({ code, stdout, stderr }) {
  const text = `${stdout || ''}\n${stderr || ''}`;
  if (/not logged in/i.test(text)) return false;
  if (code === 0 && /logged in/i.test(text)) return true;
  return null;
}

function parseStatus(id, r) {
  if (!r || r.timedOut || r.error) return null;
  if (id === 'claude') return parseClaudeStatus(r.stdout);
  if (id === 'codex') return parseCodexStatus(r);
  return null;
}

function detailFor(id, signedIn) {
  const name = has(LOGIN, id) ? LOGIN[id].name : id;
  if (signedIn === true) return `Signed in to ${name}.`;
  if (signedIn === false) return `Not signed in to ${name}. Click "Sign in to ${name}".`;
  return `Could not check the ${name} sign-in. It is checked again when you write a draft.`;
}

// Default status runner: execFile, no shell, small known environment.
function runStatus(bin, args, { env, timeoutMs }) {
  return new Promise((resolve) => {
    childProcess.execFile(bin, args, { env: childEnv(bin, env), timeout: timeoutMs, maxBuffer: 64 * 1024, shell: false, windowsHide: true }, (err, stdout, stderr) => {
      if (err && (err.killed || err.signal)) return resolve({ timedOut: true });
      if (err && typeof err.code !== 'number') return resolve({ error: true });
      resolve({ code: err ? err.code : 0, stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

// Single quotes for /bin/sh. A path with a newline or NUL is refused.
function shQuote(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

function scriptFor(id, bin) {
  const login = LOGIN[id];
  if (!login) throw new Error('unknown backend');
  if (typeof bin !== 'string' || !path.isAbsolute(bin) || /[\0\r\n]/.test(bin)) throw new Error('bad binary path');
  const dirs = [path.dirname(bin)];
  try {
    dirs.push(path.dirname(fs.realpathSync(bin)));
  } catch {}
  dirs.push(path.dirname(process.execPath)); // node, for script-based CLIs
  const pathLine = [...new Set(dirs)].filter((d) => !/[\0\r\n]/.test(d)).map(shQuote).join(':');
  return [
    '#!/bin/sh',
    `# Written by the Nicely bridge: sign in to ${login.name}.`,
    `PATH=${pathLine}:"$PATH"`,
    'export PATH',
    'clear',
    `echo "Nicely: signing in to ${login.name}."`,
    'echo "A browser page will open. Approve it there."',
    'echo',
    [bin, ...login.args].map(shQuote).join(' '),
    'echo',
    'echo "When it says you are signed in, close this window and press Generate again in Gmail."',
    '',
  ].join('\n');
}

// Default launcher: open the script in Terminal.app. No shell.
function openInTerminal(scriptPath) {
  const child = childProcess.spawn('/usr/bin/open', ['-a', 'Terminal', scriptPath], { shell: false, stdio: 'ignore', detached: true });
  child.on('error', () => {});
  child.unref();
}

// Test launcher (JOTMAIL_FAKE_CONNECT=1): record the launch, open nothing.
function fakeLauncher(dir) {
  return (scriptPath) => fs.appendFileSync(path.join(dir, 'fake-connect.jsonl'), JSON.stringify({ t: Date.now(), script: scriptPath }) + '\n', { mode: 0o600 });
}

function makeSignin({ dir, env = process.env, runImpl = runStatus, launchImpl, now = Date.now, ttlOkMs = 30000, ttlOtherMs = 5000, statusTimeoutMs = 4000, rateMs = 10000 } = {}) {
  const launch = launchImpl || (env.JOTMAIL_FAKE_CONNECT === '1' ? fakeLauncher(dir) : openInTerminal);
  const cache = new Map(); // id -> { at, bin, value, pending }
  const lastLaunch = new Map();

  // A signed-in answer is kept 30 s. Signed out or unknown only 5 s, so the
  // page sees a finished sign-in soon after she approves it.
  function status(id, bin) {
    if (!has(STATUS, id) || !bin) return Promise.resolve({ signedIn: null, detail: detailFor(id, null) });
    const c = cache.get(id);
    const t = now();
    if (c && c.bin === bin) {
      if (c.pending) return c.pending;
      if (t - c.at < (c.value.signedIn === true ? ttlOkMs : ttlOtherMs)) return Promise.resolve(c.value);
    }
    const entry = { at: t, bin, value: null, pending: null };
    entry.pending = Promise.resolve()
      .then(() => runImpl(bin, STATUS[id], { env, timeoutMs: statusTimeoutMs }))
      .catch(() => ({ error: true }))
      .then((r) => {
        const signedIn = parseStatus(id, r);
        entry.value = { signedIn, detail: detailFor(id, signedIn) };
        entry.at = now();
        entry.pending = null;
        return entry.value;
      });
    cache.set(id, entry);
    return entry.pending;
  }

  function invalidate(id) {
    if (id === undefined) cache.clear();
    else cache.delete(id);
  }

  // -> { ok: true } | { ok: false, code }
  function connect(id, bin) {
    if (!has(LOGIN, id)) return { ok: false, code: 'BAD_BACKEND' };
    const t = now();
    const last = lastLaunch.get(id);
    if (last !== undefined && t - last < rateMs) return { ok: false, code: 'RATE_LIMITED' };
    const body = scriptFor(id, bin); // throws on a bad path
    const file = path.join(dir, `signin-${id}.command`);
    try {
      fs.unlinkSync(file);
    } catch {}
    fs.writeFileSync(file, body, { mode: 0o700, flag: 'wx' });
    fs.chmodSync(file, 0o700);
    lastLaunch.set(id, t);
    invalidate(id);
    launch(file);
    return { ok: true };
  }

  return { status, invalidate, connect };
}

module.exports = { makeSignin, parseClaudeStatus, parseCodexStatus, parseStatus, scriptFor, shQuote, detailFor, STATUS, LOGIN };
