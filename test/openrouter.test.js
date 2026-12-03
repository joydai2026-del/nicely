'use strict';
// OpenRouter adapter with a stubbed fetch and a stubbed Keychain only.
// Not verified against the live API.
const test = require('node:test');
const assert = require('node:assert/strict');
const or = require('../bridge/backends/openrouter');

const prompt = { system: 'SYS', user: 'USER' };
const KEY = 'sk-or-test-not-a-real-key';
const kc = (key) => ({ has: async () => !!key, read: async () => key });

test('health reports key presence only', async () => {
  const yes = await or.check({ keychain: kc(KEY) });
  assert.equal(yes.keyPresent, true);
  assert.ok(!JSON.stringify(yes).includes(KEY));
  assert.equal((await or.check({ keychain: kc('') })).keyPresent, false);
});

test('request shape: bridge-side call, bearer from keychain, stream false; reads choices[0].message.content', async () => {
  let sent;
  const fetchImpl = async (url, init) => {
    sent = { url, init, body: JSON.parse(init.body) };
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { role: 'assistant', content: 'Hi Dana' } }] }) };
  };
  const out = await or.generate({ prompt, model: 'some/model' }, { fetchImpl, keychain: kc(KEY) });
  assert.equal(out, 'Hi Dana');
  assert.equal(sent.url, 'https://openrouter.ai/api/v1/chat/completions');
  assert.equal(sent.init.headers.Authorization, `Bearer ${KEY}`);
  assert.equal(sent.body.stream, false);
  assert.equal(sent.body.model, 'some/model');
  assert.deepEqual(sent.body.messages.map((m) => m.role), ['system', 'user']);
});

test('no model set, no key: clear errors, no request made', async () => {
  let called = false;
  const fetchImpl = async () => ((called = true), {});
  await assert.rejects(or.generate({ prompt, model: '' }, { fetchImpl, keychain: kc(KEY) }), (e) => e.code === 'BAD_MODEL');
  await assert.rejects(or.generate({ prompt, model: 'a/b' }, { fetchImpl, keychain: kc('') }), (e) => e.code === 'BACKEND_UNAVAILABLE');
  assert.equal(called, false);
});

test('errors: HTTP error object, 402 credits, 200 with error in body, never echo the key', async () => {
  const mk = (status, body) => async () => ({ ok: status < 400, status, json: async () => body });
  await assert.rejects(or.generate({ prompt, model: 'a/b' }, { fetchImpl: mk(401, { error: { code: 401, message: 'No auth credentials found' } }), keychain: kc(KEY) }), (e) => e.code === 'NOT_SIGNED_IN' && !e.message.includes(KEY));
  await assert.rejects(or.generate({ prompt, model: 'a/b' }, { fetchImpl: mk(402, { error: { code: 402, message: 'Insufficient credits' } }), keychain: kc(KEY) }), (e) => e.code === 'LIMIT');
  await assert.rejects(or.generate({ prompt, model: 'a/b' }, { fetchImpl: mk(200, { error: { code: 502, message: 'provider down' } }), keychain: kc(KEY) }), /provider down/);
  await assert.rejects(or.generate({ prompt, model: 'a/b' }, { fetchImpl: mk(200, { choices: [{ error: { code: 500, message: 'mid-gen fail' }, message: { content: 'partial' } }] }), keychain: kc(KEY) }), /mid-gen fail/);
});

test('model list from the public endpoint, cached', async () => {
  or._resetCache();
  let n = 0;
  const fetchImpl = async (url) => {
    n++;
    assert.equal(url, 'https://openrouter.ai/api/v1/models');
    return { ok: true, json: async () => ({ data: [{ id: 'b/two' }, { id: 'a/one' }, {}] }) };
  };
  assert.deepEqual(await or.models({ fetchImpl }), ['a/one', 'b/two']);
  await or.models({ fetchImpl });
  assert.equal(n, 1);
});

test('the real keychain reader uses an args array, no shell, -w only for read', () => {
  const src = require('node:fs').readFileSync(require.resolve('../bridge/backends/openrouter'), 'utf8');
  assert.match(src, /execFile\('\/usr\/bin\/security', \['find-generic-password', '-s', SERVICE, '-w'\]/);
  assert.doesNotMatch(src, /shell:\s*true|exec\(/);
});
