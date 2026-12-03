'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const style = require('../bridge/lib/style');
const { buildPrompt, resolveLanguage } = require('../bridge/lib/prompt');
const { createBridge } = require('../bridge/server');
const fake = require('../bridge/backends/fake');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'jotmail-style-'));
const EXT = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';

test('store: min length, cap, dedupe, rotation, 0600, language tag', () => {
  const dir = tmp();
  assert.equal(style.add(dir, 'too short').stored, false);
  assert.equal(style.add(dir, 'Received, thanks! Will review today.').stored, true);
  assert.equal(style.add(dir, 'Received, thanks! Will review today.').reason, 'duplicate');
  const long = 'x'.repeat(5000);
  style.add(dir, long);
  assert.equal(style.load(dir).at(-1).text.length, style.MAX_CHARS);
  for (let i = 0; i < 40; i++) style.add(dir, `Example number ${i} with enough characters.`);
  const list = style.load(dir);
  assert.equal(list.length, style.MAX_ITEMS);
  assert.match(list.at(-1).text, /number 39/);
  assert.ok(!list.some((e) => /number 0 /.test(e.text)), 'oldest rotated out');
  assert.equal(fs.statSync(style.file(dir)).mode & 0o777, 0o600);
  style.add(dir, '收到，谢谢！我今天会看一下这个文件。');
  assert.equal(style.load(dir).at(-1).lang, 'zh');
  // no recipient fields stored
  assert.deepEqual(Object.keys(style.load(dir)[0]).sort(), ['acct', 'chars', 'lang', 't', 'text']);
});

test('pick: same language, newest first, at most 4, within budget', () => {
  const dir = tmp();
  for (let i = 0; i < 6; i++) style.add(dir, `English example ${i}, thanks a lot.`);
  style.add(dir, '收到，谢谢！我今天会看一下这个文件。');
  const en = style.pick(dir, 'en');
  assert.equal(en.length, 4);
  assert.match(en[0], /example 5/);
  assert.deepEqual(style.pick(dir, 'zh'), ['收到，谢谢！我今天会看一下这个文件。']);
  assert.ok(style.pick(dir, 'en', { budget: 40 }).join('').length <= 40);
});

test('prompt: examples in a delimited data block, preferences win', () => {
  const p = buildPrompt({ notes: 'ok', examples: ['Received, thanks! Will review today.'], style: 'No exclamation marks.' }, { marker: 'M' });
  assert.match(p.user, /Examples of how the sender writes/);
  assert.match(p.user, /tone and phrasing only, not for content/);
  assert.match(p.user, /<<<BEGIN M EXAMPLE 1>>>\nReceived, thanks!/);
  assert.match(p.system, /win over any style examples/);
  assert.equal(resolveLanguage({ notes: '收到' }), 'zh');
  assert.equal(resolveLanguage({ notes: 'got it' }), 'en');
});

function req(port, method, p, { token, body, origin = EXT } = {}) {
  return new Promise((resolve, reject) => {
    const headers = { 'X-Jotmail': '1' };
    if (origin) headers.Origin = origin;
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

test('bridge: /style add, list (GET without Origin), delete; examples reach the prompt; toggle off uses none', async () => {
  const dir = tmp();
  const b = createBridge({ port: 0, configDir: dir, env: { PATH: '' }, log: () => {}, backends: { fake } });
  const port = await b.listen();
  try {
    const { json: pj } = await req(port, 'POST', '/pair', { body: {} });
    const token = pj.token;
    assert.equal((await req(port, 'POST', '/style', { body: { text: 'Got it, thanks. I will send the file today.' } })).status, 401, 'needs token');
    let r = await req(port, 'POST', '/style', { token, body: { text: 'Got it, thanks. I will send the file today.' } });
    assert.equal(r.json.stored, true);
    r = await req(port, 'GET', '/style', { token, origin: null });
    assert.equal(r.json.count, 1);
    r = await req(port, 'GET', '/style', { origin: null });
    assert.equal(r.status, 401, 'GET without token refused');
    r = await req(port, 'GET', '/style', { token, origin: 'https://evil.example' });
    assert.equal(r.status, 403);
    r = await req(port, 'POST', '/draft', { token, body: { backend: 'fake', notes: 'send it friday' } });
    assert.match(r.json.text, /examples=1/);
    r = await req(port, 'POST', '/draft', { token, body: { backend: 'fake', notes: '周五发', language: 'auto' } });
    assert.match(r.json.text, /examples=0/, 'Chinese output gets no English examples');
    r = await req(port, 'POST', '/draft', { token, body: { backend: 'fake', notes: 'send it friday', useExamples: false } });
    assert.match(r.json.text, /examples=0/, 'toggle off: none used');
    r = await req(port, 'DELETE', '/style', { token });
    assert.equal(r.json.count, 0);
    assert.equal(style.load(dir).length, 0);
  } finally {
    await b.close();
  }
});
