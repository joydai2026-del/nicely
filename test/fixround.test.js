'use strict';
// Tests for the reviewer fix round (bridge and extension helpers).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { cleanOutput } = require('../bridge/lib/cleanup');
const { buildPrompt } = require('../bridge/lib/prompt');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'jotmail-fix-'));

// ---------- B3: cleanup must not delete real lines ----------

test('B3: real lines survive cleanup untouched', () => {
  const keep = [
    'Sure!\n\nI will be there at 3.',
    'Below is my response to your three questions:\n\n1. Yes\n2. No',
    'Here is the agenda for the reply-all meeting:\n- intro\n- budget',
    'Hi Dana,\n\nThanks.\n\nLet me know if you would like to change the meeting time.',
    'Hi Dana,\n\nThanks.\n\nFeel free to edit the draft directly.',
    '# of seats: 4',
  ];
  for (const k of keep) assert.equal(cleanOutput(k).body, k, JSON.stringify(k));
});

test('B3: chatty wrapper lines are still removed', () => {
  assert.equal(cleanOutput("Sure! Here's a polished version of your email:\n\nHi Dana,\n\nSee you Friday.").body, 'Hi Dana,\n\nSee you Friday.');
  assert.equal(cleanOutput('Here is your reply:\n\nThanks!').body, 'Thanks!');
  assert.equal(cleanOutput('Hi,\n\nThanks.\n\nLet me know if you want a shorter version.').body, 'Hi,\n\nThanks.');
  assert.equal(cleanOutput('Hi,\n\nThanks.\n\nLet me know if this draft needs changes.').body, 'Hi,\n\nThanks.');
});

// ---------- B4: commitments ----------

test('B4: prompt says commitments come only from the user', () => {
  const p = buildPrompt({ notes: 'received thanks', isReply: true, thread: [{ text: 'Comments welcome by Friday.' }] });
  assert.match(p.system, /Commitments come only from the user/);
  assert.match(p.system, /If the thread asks for something by a date, do not accept the date unless the notes do/);
  assert.match(p.system, /do not add facts, numbers, names, dates, or links that are in neither the notes, the draft, nor the thread/);
  assert.match(p.system, /If the notes are only an acknowledgement/);
  assert.match(p.user, /Do not add any plan, promise, or date\./);
  assert.doesNotMatch(p.system, /Do not invent facts, dates, numbers, names, links, or promises that are not in the notes, the draft, or the thread/);
});

test('B4: commitment guard flags new promises, never deletes', () => {
  const { findNewCommitments } = require('../bridge/lib/commitments');
  const w = findNewCommitments('Thanks, received. I will review it by Friday.', 'received thanks');
  assert.ok(w.some((x) => /friday/i.test(x)), JSON.stringify(w));
  assert.ok(w.some((x) => /I will/i.test(x)), JSON.stringify(w));
  assert.deepEqual(findNewCommitments('Thanks, I will send it Friday.', 'tell her I will send it friday'), []);
  const zh = findNewCommitments('收到，谢谢！我会在周五前回复。', '收到谢谢');
  assert.ok(zh.some((x) => /我会/.test(x)) && zh.some((x) => /周五/.test(x)), JSON.stringify(zh));
  assert.ok(findNewCommitments('See you on 3月5日.', '').some((x) => /3月5日/.test(x)));
  assert.deepEqual(findNewCommitments('Received, thanks!', 'received thanks'), []);
});

// ---------- B6 + C12: bridge behaviour ----------

function req(port, method, p, { token, body, origin = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop' } = {}) {
  return new Promise((resolve, reject) => {
    const headers = { 'X-Jotmail': '1', Origin: origin };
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

function captureBackend(id, local) {
  const seen = [];
  return {
    seen,
    b: { id, label: id, local, defaultModel: 'm', check: async () => ({ ok: true }), generate: async ({ prompt }) => (seen.push(prompt), 'Hello there, this is fine.') },
  };
}

test('B6: examples go to cloud backends only when the user allows it (bridge enforces)', async () => {
  const { createBridge } = require('../bridge/server');
  const style = require('../bridge/lib/style');
  const dir = tmp();
  style.add(dir, 'Got it, thanks. I will send the file today.');
  const cloud = captureBackend('claude', false);
  const local = captureBackend('ollama', true);
  const b = createBridge({ port: 0, configDir: dir, env: { PATH: '' }, log: () => {}, backends: { claude: cloud.b, ollama: local.b } });
  const port = await b.listen();
  try {
    const { json } = await req(port, 'POST', '/pair', { body: {} });
    const token = json.token;
    await req(port, 'POST', '/draft', { token, body: { backend: 'claude', notes: 'send it friday' } });
    assert.equal(cloud.seen[0].normalized.examples.length, 0, 'cloud + default: no examples');
    await req(port, 'POST', '/draft', { token, body: { backend: 'claude', notes: 'send it friday', examplesCloud: false } });
    assert.equal(cloud.seen[1].normalized.examples.length, 0, 'cloud + toggle off: no examples');
    await req(port, 'POST', '/draft', { token, body: { backend: 'claude', notes: 'send it friday', examplesCloud: true } });
    assert.equal(cloud.seen[2].normalized.examples.length, 1, 'cloud + toggle on: examples');
    await req(port, 'POST', '/draft', { token, body: { backend: 'ollama', notes: 'send it friday' } });
    assert.equal(local.seen[0].normalized.examples.length, 1, 'local: examples by default');
  } finally {
    await b.close();
  }
});

test('B4: /draft returns warnings for new commitments', async () => {
  const { createBridge } = require('../bridge/server');
  const dir = tmp();
  const promising = { id: 'ollama', label: 'x', local: true, defaultModel: 'm', check: async () => ({ ok: true }), generate: async () => 'Thanks, received. I will review it by Friday.' };
  const b = createBridge({ port: 0, configDir: dir, env: { PATH: '' }, log: () => {}, backends: { ollama: promising } });
  const port = await b.listen();
  try {
    const { json } = await req(port, 'POST', '/pair', { body: {} });
    const r = await req(port, 'POST', '/draft', { token: json.token, body: { backend: 'ollama', notes: 'received thanks', isReply: true } });
    assert.equal(r.json.text, 'Thanks, received. I will review it by Friday.', 'never auto-deleted');
    assert.ok(Array.isArray(r.json.warnings) && r.json.warnings.some((w) => /friday/i.test(w)), JSON.stringify(r.json.warnings));
  } finally {
    await b.close();
  }
});

test('C12: Keychain presence check is cached for /health', async () => {
  const or = require('../bridge/backends/openrouter');
  or._resetCache();
  let calls = 0;
  const kc = { has: async () => (calls++, true), read: async () => 'k' };
  for (let i = 0; i < 5; i++) await or.check({ keychain: kc });
  assert.equal(calls, 1);
});

test('C12: queue abort listener uses once', async () => {
  const { makeQueue } = require('../bridge/server');
  const q = makeQueue(2);
  let release;
  q.run('a', () => new Promise((r) => (release = r)));
  const opts = [];
  const sig = { aborted: false, addEventListener: (t, fn, o) => opts.push(o) };
  q.run('a', async () => 1, sig);
  release();
  assert.ok(opts.length >= 1 && opts.every((o) => o && o.once === true), JSON.stringify(opts));
});

test('C12: corrupt style file is reset, kept as .bak, logged without content', () => {
  const style = require('../bridge/lib/style');
  const dir = tmp();
  fs.writeFileSync(style.file(dir), '{not json SECRET-TEXT', { mode: 0o600 });
  const logs = [];
  const r = style.add(dir, 'Got it, thanks. I will send the file today.', Date.now(), (f) => logs.push(f));
  assert.equal(r.stored, true);
  const bak = fs.readdirSync(dir).find((f) => f.startsWith('style-examples.json.bak-'));
  assert.ok(bak, 'timestamped .bak kept');
  assert.equal(fs.readFileSync(path.join(dir, bak), 'utf8'), '{not json SECRET-TEXT');
  assert.ok(logs.some((l) => l.reason === 'reset_corrupt'));
  assert.ok(!JSON.stringify(logs).includes('SECRET'));
});

// ---------- C9: OpenRouter ----------

test('C9: OpenRouter denies provider data collection and treats a cut-off reply as an error', async () => {
  const or = require('../bridge/backends/openrouter');
  let body;
  const kc = { has: async () => true, read: async () => 'k' };
  const ok = async (url, init) => ((body = JSON.parse(init.body)), { ok: true, status: 200, json: async () => ({ choices: [{ finish_reason: 'stop', message: { content: 'Hi' } }] }) });
  await or.generate({ prompt: { system: 's', user: 'u' }, model: 'a/b' }, { fetchImpl: ok, keychain: kc });
  assert.deepEqual(body.provider, { data_collection: 'deny' });
  const cut = async () => ({ ok: true, status: 200, json: async () => ({ choices: [{ finish_reason: 'length', message: { content: 'Hi the' } }] }) });
  await assert.rejects(or.generate({ prompt: { system: 's', user: 'u' }, model: 'a/b' }, { fetchImpl: cut, keychain: kc }), /The reply was cut off\. Try Shorter or another model\./);
});

// ---------- C10: sender check ----------

test('C10: only Gmail tabs and our options page may talk to the service worker', () => {
  const { senderAllowed } = require('../extension/lib/sender-check.js');
  const id = 'abcdefghijklmnopabcdefghijklmnop';
  const opts = `chrome-extension://${id}/options.html`;
  assert.equal(senderAllowed({ id, origin: 'https://mail.google.com', url: 'https://mail.google.com/mail/u/0/#inbox' }, id, opts), true);
  assert.equal(senderAllowed({ id, url: 'https://mail.google.com/mail/u/1/' }, id, opts), true);
  assert.equal(senderAllowed({ id, url: opts }, id, opts), true);
  assert.equal(senderAllowed({ id: 'other', url: 'https://mail.google.com/' }, id, opts), false);
  assert.equal(senderAllowed({ id, origin: 'https://evil.example', url: 'https://evil.example/' }, id, opts), false);
  assert.equal(senderAllowed({ id, url: 'https://mail.google.com.evil.example/' }, id, opts), false);
  assert.equal(senderAllowed({ id, url: `chrome-extension://${id}/other.html` }, id, opts), false);
  assert.equal(senderAllowed({ id }, id, opts), false);
});
