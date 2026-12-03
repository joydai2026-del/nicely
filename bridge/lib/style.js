'use strict';
// Style examples: the user's own sent text, kept on this Mac only, in
// ~/.config/jotmail/style-examples.json (0600). Each example is tagged with
// a one-way account tag (first 10 hex of SHA-256 of the Gmail address,
// computed in the browser) or "unknown". The address itself is never stored.
// No recipients are stored. Never logged.

const fs = require('node:fs');
const path = require('node:path');
const { ensureDir } = require('./config');

const MAX_ITEMS = 30; // per account
const MIN_CHARS = 15;
const MAX_CHARS = 1500;
const MAX_BAKS = 3;
const TAG_RE = /^[0-9a-f]{10}$/;

function file(dir) {
  return path.join(dir, 'style-examples.json');
}

function accountTag(a) {
  return typeof a === 'string' && TAG_RE.test(a) ? a : 'unknown';
}

function langOf(text) {
  const s = String(text || '');
  const cjk = (s.match(/[㐀-鿿]/g) || []).length;
  const latin = (s.match(/[A-Za-z]/g) || []).length;
  return cjk > latin / 3 ? 'zh' : 'en';
}

// Read without ever changing the file.
// Returns { examples } or { examples: [], error: 'corrupt' | 'unreadable' }.
function read(dir) {
  let raw;
  try {
    raw = fs.readFileSync(file(dir), 'utf8');
  } catch (e) {
    if (e && e.code === 'ENOENT') return { examples: [] };
    return { examples: [], error: 'unreadable' };
  }
  try {
    const j = JSON.parse(raw);
    if (!j || !Array.isArray(j.examples)) throw new Error('bad shape');
    return { examples: j.examples.filter((e) => e && typeof e.text === 'string').map((e) => ({ ...e, acct: accountTag(e.acct) })) };
  } catch {
    return { examples: [], error: 'corrupt' };
  }
}

function load(dir) {
  return read(dir).examples;
}

function save(dir, examples) {
  ensureDir(dir);
  const f = file(dir);
  const tmp = f + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify({ examples }, null, 2) + '\n', { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, f);
  fs.chmodSync(f, 0o600);
}

// Keep a timestamped copy of a corrupt file; only the newest MAX_BAKS stay.
function backupCorrupt(dir, now) {
  const stamp = new Date(now).toISOString().replace(/[:.]/g, '-');
  const bak = `${file(dir)}.bak-${stamp}`;
  fs.copyFileSync(file(dir), bak);
  fs.chmodSync(bak, 0o600);
  const prefix = path.basename(file(dir)) + '.bak-';
  const baks = fs.readdirSync(dir).filter((f) => f.startsWith(prefix)).sort();
  for (const old of baks.slice(0, Math.max(0, baks.length - MAX_BAKS))) fs.rmSync(path.join(dir, old));
}

function normalize(text) {
  return String(text || '').replace(/\r\n?/g, '\n').replace(/[ \t]+$/gm, '').replace(/\n{3,}/g, '\n\n').trim();
}

// Returns { stored, reason, count }.
function add(dir, text, now = Date.now(), log, account) {
  const acct = accountTag(account);
  let t = normalize(text);
  const r = read(dir);
  if (r.error === 'unreadable') return { stored: false, reason: 'unreadable', count: 0 };
  let list = r.examples;
  if (r.error === 'corrupt') {
    // Only a write may reset the store, and only after keeping a copy.
    try {
      backupCorrupt(dir, now);
    } catch {
      return { stored: false, reason: 'unreadable', count: 0 };
    }
    list = [];
    if (typeof log === 'function') log({ event: 'style.load', reason: 'reset_corrupt' });
  }
  const mine = () => list.filter((e) => e.acct === acct).length;
  if (t.length < MIN_CHARS) return { stored: false, reason: 'too_short', count: mine() };
  if (t.length > MAX_CHARS) t = t.slice(0, MAX_CHARS);
  if (list.some((e) => e.acct === acct && e.text === t)) return { stored: false, reason: 'duplicate', count: mine() };
  list.push({ t: new Date(now).toISOString(), acct, lang: langOf(t), chars: t.length, text: t });
  // Rotate per account: drop this account's oldest beyond MAX_ITEMS.
  while (list.filter((e) => e.acct === acct).length > MAX_ITEMS) list.splice(list.findIndex((e) => e.acct === acct), 1);
  save(dir, list);
  return { stored: true, count: mine() };
}

// Delete one account's examples, or all of them.
function clear(dir, account) {
  if (account === undefined || account === null || account === '') return save(dir, []);
  const r = read(dir);
  if (r.error) return save(dir, []);
  save(dir, r.examples.filter((e) => e.acct !== accountTag(account)));
}

// Up to `max` most recent examples for this account in `lang`, total <= budget.
function pick(dir, lang, { max = 4, budget = 2000 } = {}, log, account) {
  const acct = accountTag(account);
  const out = [];
  let used = 0;
  const list = load(dir);
  for (let i = list.length - 1; i >= 0 && out.length < max; i--) {
    const e = list[i];
    if (e.acct !== acct || e.lang !== lang) continue;
    if (used + e.text.length > budget) continue;
    out.push(e.text);
    used += e.text.length;
  }
  return out;
}

// Counts per account, for the Options page.
function accounts(examples) {
  const m = new Map();
  for (const e of examples) m.set(e.acct, (m.get(e.acct) || 0) + 1);
  return [...m.entries()].map(([account, count]) => ({ account, count }));
}

module.exports = { add, clear, load, read, pick, accounts, accountTag, langOf, file, MAX_ITEMS, MIN_CHARS, MAX_CHARS, MAX_BAKS };
