'use strict';
// Tests for the second review's follow-ups (bridge side).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'jotmail-r4-'));

// ---------- 9: commitment warnings, table driven ----------
const CASES = [
  // [output, notes, expected flagged substrings (regex list), not flagged]
  ['Thanks, I will send it Friday.', 'tell her I will send it fri', [], ['Friday']],
  ['See you tomorrow.', 'ok see u tmrw', [], ['tomorrow']],
  ['See you tomorrow.', 'ok see u tmr', [], ['tomorrow']],
  ['Let us meet Monday.', 'meet mon', [], ['Monday']],
  ['Let us meet on Thursday.', 'thurs works', [], ['Thursday']],
  ['We are open 24/7.', 'we are always open', [], ['24/7']],
  ['You may want to check it.', 'suggest checking', [], ['may']],
  ['I will be there.', 'I will bring the notes', [/I will be/], []],
  ['Happy to send the slides.', 'thanks', [/happy to send/i], []],
  ['Happy to review it.', 'thanks', [/happy to review/i], []],
  ['See you at 3pm.', 'see you', [/at 3pm/], []],
  ['See you at 3pm.', 'see you at 3 pm', [], ['3pm']],
  ['Due on the 12th.', 'due soon', [/on the 12th/], []],
  ['Due on the 12th.', 'due the 12th', [], ['12th']],
  ['Let us meet June 5.', 'meet jun 5', [], ['June 5']],
  ['Let us meet June 5.', 'meet soon', [/June 5/], []],
  ['I will review it by Friday.', 'received thanks', [/friday/i, /I will review/], []],
  ['I will be happy to help.', 'be nice', [/I will be/], []],
  ['收到，我会周五前回复。', '收到', [/我会/, /周五/], []],
];

test('9: commitment warnings (table)', () => {
  const { findNewCommitments } = require('../bridge/lib/commitments');
  for (const [out, notes, must, mustNot] of CASES) {
    const w = findNewCommitments(out, notes);
    for (const re of must) assert.ok(w.some((x) => re.test(x)), `${JSON.stringify(out)} / ${JSON.stringify(notes)}: expected ${re} in ${JSON.stringify(w)}`);
    for (const s of mustNot) assert.ok(!w.some((x) => x.toLowerCase().includes(s.toLowerCase())), `${JSON.stringify(out)} / ${JSON.stringify(notes)}: did not expect ${s} in ${JSON.stringify(w)}`);
  }
});

function req(port, method, p, { token, body } = {}) {
  return new Promise((resolve, reject) => {
    const headers = { 'X-Jotmail': '1', Origin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (token) headers.Authorization = `Bearer ${token}`;
    const r = http.request({ host: '127.0.0.1', port, method, path: p, headers }, (res) => {
      let d = '';
      res.on('data', (c) => (d += c));
      res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(d || '{}') }));
    });
    r.on('error', reject);
    if (body !== undefined) r.write(JSON.stringify(body));
    r.end();
  });
}

async function bridgeWith(backends, dir = tmp()) {
  const { createBridge } = require('../bridge/server');
  const b = createBridge({ port: 0, configDir: dir, env: { PATH: '' }, log: () => {}, backends });
  const port = await b.listen();
  const { json } = await req(port, 'POST', '/pair', { body: {} });
  return { b, port, token: json.token, dir };
}

test('9: no commitment check for Translate', async () => {
  const promising = { id: 'ollama', label: 'x', local: true, defaultModel: 'm', check: async () => ({ ok: true }), generate: async () => 'I will review it by Friday.' };
  const { b, port, token } = await bridgeWith({ ollama: promising });
  try {
    const r = await req(port, 'POST', '/draft', { token, body: { backend: 'ollama', body: '我周五前会看。', action: 'translate' } });
    assert.deepEqual(r.json.warnings, []);
  } finally {
    await b.close();
  }
});

// ---------- 8: per-account examples ----------
test('8: examples are tagged per account, isolated, and deletable per account', async () => {
  const style = require('../bridge/lib/style');
  const seen = [];
  const local = { id: 'ollama', label: 'x', local: true, defaultModel: 'm', check: async () => ({ ok: true }), generate: async ({ prompt }) => (seen.push(prompt.normalized.examples), 'Hello there, fine.') };
  const { b, port, token, dir } = await bridgeWith({ ollama: local });
  try {
    await req(port, 'POST', '/style', { token, body: { text: 'Account one writes like this, thanks.', account: 'aaaaaaaaaa' } });
    await req(port, 'POST', '/style', { token, body: { text: 'Account two writes differently, cheers.', account: 'bbbbbbbbbb' } });
    await req(port, 'POST', '/style', { token, body: { text: 'Unknown account text, best regards.', account: 'not-a-tag' } });
    const list = style.load(dir);
    assert.deepEqual(list.map((e) => e.acct), ['aaaaaaaaaa', 'bbbbbbbbbb', 'unknown']);
    assert.ok(!JSON.stringify(list).includes('@'));
    await req(port, 'POST', '/draft', { token, body: { backend: 'ollama', notes: 'ok then', account: 'aaaaaaaaaa' } });
    await req(port, 'POST', '/draft', { token, body: { backend: 'ollama', notes: 'ok then', account: 'bbbbbbbbbb' } });
    await req(port, 'POST', '/draft', { token, body: { backend: 'ollama', notes: 'ok then' } });
    assert.deepEqual(seen.map((x) => x.length), [1, 1, 1]);
    assert.match(seen[0][0], /Account one/);
    assert.match(seen[1][0], /Account two/);
    assert.match(seen[2][0], /Unknown account/);
    let r = await req(port, 'GET', '/style', { token });
    assert.deepEqual(r.json.accounts.map((a) => [a.account, a.count]), [['aaaaaaaaaa', 1], ['bbbbbbbbbb', 1], ['unknown', 1]]);
    r = await req(port, 'DELETE', '/style?account=aaaaaaaaaa', { token });
    assert.deepEqual(style.load(dir).map((e) => e.acct), ['bbbbbbbbbb', 'unknown']);
    r = await req(port, 'DELETE', '/style', { token });
    assert.equal(style.load(dir).length, 0);
  } finally {
    await b.close();
  }
});

// ---------- 12: bridge robustness ----------
test('12: a missing Keychain key is cached only 5 s (adding it works without a restart)', async () => {
  // Round 10 (L1): "no key" is cached too, briefly, so a burst of /health
  // calls starts at most one `security` process. Was: never cached.
  const or = require('../bridge/backends/openrouter');
  or._resetCache();
  let present = false;
  let calls = 0;
  let t = 1000000;
  const now = () => t;
  const kc = { has: async () => (calls++, present), read: async () => 'k' };
  assert.equal((await or.check({ keychain: kc, now })).keyPresent, false);
  present = true;
  assert.equal((await or.check({ keychain: kc, now })).keyPresent, false, 'missing is cached for a moment');
  assert.equal(calls, 1);
  t += 5001;
  assert.equal((await or.check({ keychain: kc, now })).keyPresent, true, 'after 5 s the new key shows up');
  t += 20000;
  await or.check({ keychain: kc, now });
  assert.equal(calls, 2, 'present result is cached 30 s');
});

test('12: corrupt store: GET never resets it; add keeps timestamped .bak files, at most 3', () => {
  const style = require('../bridge/lib/style');
  const dir = tmp();
  fs.writeFileSync(style.file(dir), '{broken', { mode: 0o600 });
  const r = style.read(dir);
  assert.equal(r.error, 'corrupt');
  assert.equal(fs.readFileSync(style.file(dir), 'utf8'), '{broken', 'read does not reset');
  for (let i = 0; i < 5; i++) {
    fs.writeFileSync(style.file(dir), '{broken ' + i, { mode: 0o600 });
    style.add(dir, 'A real example sentence number ' + i + '.', Date.now() + i * 1000);
  }
  const baks = fs.readdirSync(dir).filter((f) => f.startsWith('style-examples.json.bak-'));
  assert.equal(baks.length, 3, baks.join(','));
});

test('12: unreadable for permission reasons: no reset, error state', async () => {
  const style = require('../bridge/lib/style');
  const dir = tmp();
  style.add(dir, 'A real example sentence that must survive.');
  fs.chmodSync(style.file(dir), 0o000);
  try {
    const r = style.read(dir);
    assert.equal(r.error, 'unreadable');
    const a = style.add(dir, 'Another example sentence here.');
    assert.equal(a.stored, false);
    assert.equal(a.reason, 'unreadable');
    const { b, port, token } = await bridgeWith({}, dir);
    try {
      const g = await req(port, 'GET', '/style', { token });
      assert.equal(g.status, 503);
      assert.equal(g.json.error.code, 'STYLE_UNREADABLE');
    } finally {
      await b.close();
    }
  } finally {
    fs.chmodSync(style.file(dir), 0o600);
  }
  assert.equal(style.load(dir).length, 1, 'store kept');
});

test('12: Ollama ":cloud" / "-cloud" models are not local (no examples by default)', async () => {
  const style = require('../bridge/lib/style');
  const seen = [];
  const ollama = { ...require('../bridge/backends/ollama'), generate: async ({ prompt }) => (seen.push(prompt.normalized.examples.length), 'Hello there, fine.') };
  const dir = tmp();
  style.add(dir, 'Got it, thanks. I will send the file today.');
  const { b, port, token } = await bridgeWith({ ollama }, dir);
  try {
    await req(port, 'POST', '/draft', { token, body: { backend: 'ollama', model: 'gpt-oss:120b-cloud', notes: 'send it' } });
    await req(port, 'POST', '/draft', { token, body: { backend: 'ollama', model: 'qwen3-cloud', notes: 'send it' } });
    await req(port, 'POST', '/draft', { token, body: { backend: 'ollama', model: 'arete', notes: 'send it' } });
    assert.deepEqual(seen, [0, 0, 1]);
  } finally {
    await b.close();
  }
});
