'use strict';
// Config and pairing state. Lives in ~/.config/jotmail/config.json
// (dir 0700, file 0600). JOTMAIL_CONFIG_DIR overrides the folder (tests).

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');

function configDir(env = process.env) {
  return env.JOTMAIL_CONFIG_DIR || path.join(os.homedir(), '.config', 'jotmail');
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {}
  return dir;
}

function configPath(dir) {
  return path.join(dir, 'config.json');
}

function load(dir) {
  try {
    const raw = fs.readFileSync(configPath(dir), 'utf8');
    const c = JSON.parse(raw);
    return c && typeof c === 'object' ? c : {};
  } catch {
    return {};
  }
}

// 'missing' (no file yet), 'ok', or 'bad' (unreadable or not a JSON object).
// Pairing treats 'bad' as closed, so a damaged file never reopens the
// first-time window.
function configState(dir) {
  let raw;
  try {
    raw = fs.readFileSync(configPath(dir), 'utf8');
  } catch (e) {
    return e && e.code === 'ENOENT' ? 'missing' : 'bad';
  }
  try {
    const c = JSON.parse(raw);
    return c && typeof c === 'object' && !Array.isArray(c) ? 'ok' : 'bad';
  } catch {
    return 'bad';
  }
}

function save(dir, cfg) {
  ensureDir(dir);
  const file = configPath(dir);
  const tmp = file + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
  fs.chmodSync(file, 0o600);
}

function scratchDir(dir) {
  const d = path.join(dir, 'scratch');
  ensureDir(d);
  return d;
}

const EXT_ORIGIN_RE = /^chrome-extension:\/\/[a-p]{32}$/;
// One token per Chrome profile that paired (the same unpacked folder has the
// same extension ID in every profile, but each profile has its own storage).
const MAX_TOKENS = 8;

const sha256 = (t) => crypto.createHash('sha256').update(t).digest('hex');

// Token hashes in either config format: the old one (a single `tokenHash`)
// or the new one (`tokens: [{ hash, at }]`).
function tokenList(cfg) {
  if (!cfg || typeof cfg !== 'object') return [];
  const ok = (h) => typeof h === 'string' && /^[0-9a-f]{64}$/i.test(h);
  if (Array.isArray(cfg.tokens)) return cfg.tokens.filter((t) => t && ok(t.hash)).map((t) => ({ hash: t.hash.toLowerCase(), at: t.at || '' }));
  if (ok(cfg.tokenHash)) return [{ hash: cfg.tokenHash.toLowerCase(), at: cfg.pairedAt || '' }];
  return [];
}

// Rewrite an old single-token config in the new format. The old token keeps
// working (its hash moves into the list). Returns false (nothing changed),
// true (migrated), or 'dropped' (the old hash was not valid, so no token was
// kept and the extension must pair again).
function migrate(dir) {
  const cfg = load(dir);
  if (Array.isArray(cfg.tokens) || typeof cfg.tokenHash !== 'string') return false;
  cfg.tokens = tokenList(cfg);
  delete cfg.tokenHash;
  save(dir, cfg);
  return cfg.tokens.length ? true : 'dropped';
}

// Trust on first use. Returns { ok, token } or { ok:false, code }.
// The caller (server.js) decides whether a pairing window is open; this only
// stores the new token. The first pairing pins the origin; a different origin
// is always refused. At most MAX_TOKENS are kept. When the list is full the
// new pair is refused (PAIR_FULL), never by dropping an old token: otherwise
// a few fake pairs could push the real profiles out.
function pair(dir, origin) {
  if (!EXT_ORIGIN_RE.test(origin || '')) return { ok: false, code: 'BAD_ORIGIN' };
  const cfg = load(dir);
  const list = tokenList(cfg);
  if (cfg.pairedOrigin && list.length && cfg.pairedOrigin !== origin) return { ok: false, code: 'PAIRED_TO_OTHER' };
  if (list.length >= MAX_TOKENS) return { ok: false, code: 'PAIR_FULL' };
  const token = crypto.randomBytes(32).toString('base64url');
  const now = new Date().toISOString();
  cfg.pairedOrigin = origin;
  cfg.tokens = [...list, { hash: sha256(token), at: now }];
  delete cfg.tokenHash;
  if (!cfg.pairedAt) cfg.pairedAt = now;
  save(dir, cfg);
  return { ok: true, token, count: cfg.tokens.length };
}

function resetPairing(dir) {
  const cfg = load(dir);
  delete cfg.pairedOrigin;
  delete cfg.tokenHash;
  delete cfg.tokens;
  delete cfg.pairedAt;
  save(dir, cfg);
}

// Constant time: every stored hash is compared, with no early exit.
function tokenMatches(cfg, token) {
  const list = tokenList(cfg);
  if (!list.length || typeof token !== 'string' || !token) return false;
  const a = Buffer.from(sha256(token));
  let hit = 0;
  for (const t of list) {
    const b = Buffer.from(t.hash);
    hit |= a.length === b.length && crypto.timingSafeEqual(a, b) ? 1 : 0;
  }
  return hit === 1;
}

// Extra pairing window, opened from Terminal with `--pair-window` (for a
// bridge that has been running for days under auto-start). The CLI writes a
// marker file in the config folder (0700); the bridge only reads it on /pair.
// Only a program running as this macOS user can create it there, and such a
// program can already read this folder, so no network caller can open the
// window. The marker must be a plain file (not a link), owned by this user,
// not readable by others, and written in the last `ms` milliseconds.
const PAIR_MARKER = 'pair-open';
// Every pair through this window needs a 6-digit code. The CLI prints it;
// the marker keeps only a salted hash. `id` lets the CLI ask the bridge
// "do you see my window?" without the bridge telling anyone else.
const codeHash = (salt, code) => crypto.createHash('sha256').update(`nicely-pair-code-v1:${salt}:${code}`).digest('hex');
const CODE_RE = /^\d{6}$/;

function openPairWindow(dir, now = Date.now(), code = String(crypto.randomInt(0, 1000000)).padStart(6, '0')) {
  ensureDir(dir);
  const file = path.join(dir, PAIR_MARKER);
  try {
    fs.unlinkSync(file);
  } catch {}
  const id = crypto.randomBytes(16).toString('hex');
  const salt = crypto.randomBytes(16).toString('hex');
  fs.writeFileSync(file, JSON.stringify({ at: new Date(now).toISOString(), id, salt, codeHash: codeHash(salt, code) }) + '\n', { mode: 0o600, flag: 'wx' });
  fs.chmodSync(file, 0o600);
  const t = new Date(now);
  fs.utimesSync(file, t, t);
  return { file, code, id };
}

// The open window as { id, salt, codeHash }, or null. The marker must be a
// plain file (not a link), owned by this user, not readable by others,
// written in the last `ms` milliseconds, and carry a code hash (a marker from
// an older CLI without a code does not open anything).
function pairWindow(dir, ms, now = Date.now()) {
  try {
    const file = path.join(dir, PAIR_MARKER);
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.isSymbolicLink()) return null;
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return null;
    if (st.mode & 0o077) return null;
    const age = now - st.mtimeMs;
    if (!(age >= -60000 && age <= ms)) return null;
    const m = JSON.parse(fs.readFileSync(file, 'utf8'));
    const hex = (v, n) => typeof v === 'string' && new RegExp(`^[0-9a-f]{${n}}$`).test(v);
    if (!m || !hex(m.id, 32) || !hex(m.salt, 32) || !hex(m.codeHash, 64)) return null;
    return { id: m.id, salt: m.salt, codeHash: m.codeHash };
  } catch {
    return null;
  }
}

function pairWindowOpen(dir, ms, now = Date.now()) {
  return !!pairWindow(dir, ms, now);
}

// Constant-time check of a typed code against the window's hash.
function codeMatches(win, code) {
  if (!win || typeof code !== 'string' || !CODE_RE.test(code)) return false;
  return crypto.timingSafeEqual(Buffer.from(codeHash(win.salt, code)), Buffer.from(win.codeHash));
}

function closePairWindow(dir) {
  try {
    fs.unlinkSync(path.join(dir, PAIR_MARKER));
  } catch {}
}

module.exports = { configState, openPairWindow, pairWindow, pairWindowOpen, codeMatches, closePairWindow, PAIR_MARKER, configDir, ensureDir, load, save, pair, migrate, tokenList, resetPairing, tokenMatches, scratchDir, EXT_ORIGIN_RE, configPath, MAX_TOKENS };
