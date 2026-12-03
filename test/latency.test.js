'use strict';
// Speed fixes of 2026-12-03: least thinking on OpenRouter, the early warm-up
// of the local model, and Codex answering at its last event.
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const or = require('../bridge/backends/openrouter');
const codex = require('../bridge/backends/codex');
const { runChild } = require('../bridge/lib/run');

const prompt = { system: 'SYS', user: 'USER' };
const kc = { has: async () => true, read: async () => 'sk-or-test' };
const LIST = {
  data: [
    { id: 'a/always', reasoning: { mandatory: true, supported_efforts: ['xhigh', 'high', 'medium', 'low'], default_effort: 'medium' } },
    { id: 'a/optional', reasoning: { mandatory: false, default_enabled: true, supported_efforts: ['high', 'low', 'none'] } },
    { id: 'a/plain' },
    { id: 'a/odd', reasoning: { mandatory: true } },
    { id: 'a/toggle', reasoning: { mandatory: false, default_enabled: true } },
  ],
};

// Answers the model list and the chat call; records each chat body.
function stubFetch({ listOk = true, listDelayMs = 0 } = {}) {
  const chats = [];
  let lists = 0;
  const f = async (url, init) => {
    if (url.endsWith('/models')) {
      lists++;
      if (listDelayMs) await new Promise((r) => setTimeout(r, listDelayMs));
      return listOk ? { ok: true, status: 200, json: async () => LIST } : { ok: false, status: 500, json: async () => ({}) };
    }
    chats.push(JSON.parse(init.body));
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: 'Hi' } }] }) };
  };
  return { f, chats, lists: () => lists };
}

test('openrouter: asks each model for the least thinking it allows', async () => {
  or._resetCache();
  const s = stubFetch();
  for (const m of ['a/always', 'a/optional', 'a/plain', 'a/odd', 'not/listed']) await or.generate({ prompt, model: m }, { fetchImpl: s.f, keychain: kc });
  assert.deepEqual(s.chats[0].reasoning, { effort: 'low' }); // cannot be off: the lowest step
  assert.deepEqual(s.chats[1].reasoning, { effort: 'none' }); // can be off
  assert.equal('reasoning' in s.chats[2], false); // does not think: nothing sent
  assert.equal('reasoning' in s.chats[3], false); // always thinks, no steps listed: nothing sent
  assert.equal('reasoning' in s.chats[4], false); // unknown model: nothing sent
  await or.generate({ prompt, model: 'a/toggle' }, { fetchImpl: s.f, keychain: kc });
  assert.equal('reasoning' in s.chats[5], false); // can be off, but "none" is not listed: nothing sent
  assert.equal(s.lists(), 1); // the list is loaded once, then cached
  assert.equal(or.alwaysThinks('a/always'), true);
  assert.equal(or.alwaysThinks('a/optional'), false);
  assert.deepEqual(or.thinkingIds(), ['a/always', 'a/odd']);
});

test('openrouter: a failed or slow model list never blocks or breaks a draft', async () => {
  or._resetCache();
  const bad = stubFetch({ listOk: false });
  assert.equal(await or.generate({ prompt, model: 'a/always' }, { fetchImpl: bad.f, keychain: kc }), 'Hi');
  assert.equal('reasoning' in bad.chats[0], false);
  or._resetCache();
  const slow = stubFetch({ listDelayMs: 1500 });
  const t = Date.now();
  assert.equal(await or.generate({ prompt, model: 'a/always' }, { fetchImpl: slow.f, keychain: kc, listWaitMs: 20 }), 'Hi');
  assert.ok(Date.now() - t < 1000, 'did not wait for the slow list');
  assert.equal('reasoning' in slow.chats[0], false);
  await new Promise((r) => setTimeout(r, 1600)); // let the list land
  or._resetCache();
});

test('openrouter: check() loads the list early only when asked to', async () => {
  or._resetCache();
  const s = stubFetch();
  await or.check({ keychain: kc, fetchImpl: s.f });
  assert.equal(s.lists(), 0);
  await or.check({ keychain: kc, fetchImpl: s.f, prefetch: true });
  for (let i = 0; i < 100 && s.lists() < 1; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(s.lists(), 1);
  or._resetCache();
});

test('openrouter: a refused thinking setting is retried once without it', async () => {
  or._resetCache();
  const bodies = [];
  const f = async (url, init) => {
    if (url.endsWith('/models')) return { ok: true, status: 200, json: async () => LIST };
    const b = JSON.parse(init.body);
    bodies.push(b);
    if (b.reasoning) return { ok: false, status: 400, json: async () => ({ error: { code: 400, message: 'reasoning not supported' } }) };
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: 'Hi' } }] }) };
  };
  assert.equal(await or.generate({ prompt, model: 'a/optional' }, { fetchImpl: f, keychain: kc }), 'Hi');
  assert.equal(bodies.length, 2);
  assert.equal('reasoning' in bodies[1], false);
  // A 400 with no setting sent is not retried.
  const g = async (url) => (url.endsWith('/models') ? { ok: true, status: 200, json: async () => LIST } : (bodies.push({}), { ok: false, status: 400, json: async () => ({ error: { code: 400, message: 'bad' } }) }));
  await assert.rejects(or.generate({ prompt, model: 'a/plain' }, { fetchImpl: g, keychain: kc }), /bad/);
  assert.equal(bodies.length, 3);
  or._resetCache();
});

test('openrouter: an old model list is used at once while a new one loads', async () => {
  or._resetCache();
  const s = stubFetch();
  const realNow = Date.now;
  try {
    await or.generate({ prompt, model: 'a/always' }, { fetchImpl: s.f, keychain: kc });
    Date.now = () => realNow() + 2 * 3600000; // two hours later
    const slow = stubFetch({ listDelayMs: 200 });
    await or.generate({ prompt, model: 'a/always' }, { fetchImpl: slow.f, keychain: kc, listWaitMs: 5000 });
    assert.deepEqual(slow.chats[0].reasoning, { effort: 'low' }); // from the old list, no wait
  } finally {
    Date.now = realNow;
    await new Promise((r) => setTimeout(r, 250));
    or._resetCache();
  }
});

// A codex child that prints its events and then stays alive until stopped.
function codexChild(lines, { exitCode } = {}) {
  const killed = [];
  const spawnImpl = () => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new PassThrough();
    child.exitCode = null;
    child.signalCode = null;
    child.kill = (sig) => {
      killed.push(sig);
      child.signalCode = sig;
      setImmediate(() => child.emit('close', null, sig));
    };
    setTimeout(() => {
      child.stdout.write(lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
      if (exitCode !== undefined) {
        child.exitCode = exitCode;
        setImmediate(() => child.emit('close', exitCode, null));
      }
    }, 5);
    return child;
  };
  return { spawnImpl, killed };
}
const codexCtx = (c) => ({ spawnImpl: c.spawnImpl, paths: { codex: process.execPath }, scratchDir: require('node:os').tmpdir(), env: { HOME: require('node:os').homedir() } });

test('codex: answers at turn.completed without waiting for exit; a tool item is still refused; a failed turn keeps the old error', async () => {
  const ok = codexChild([{ type: 'item.completed', item: { type: 'agent_message', text: 'Hi Dana' } }, { type: 'turn.completed', usage: {} }]);
  assert.equal(await codex.generate({ prompt, model: '' }, codexCtx(ok)), 'Hi Dana');
  assert.deepEqual(ok.killed, ['SIGTERM']);
  const tool = codexChild([{ type: 'item.completed', item: { type: 'command_execution' } }, { type: 'item.completed', item: { type: 'agent_message', text: 'done' } }, { type: 'turn.completed', usage: {} }]);
  await assert.rejects(codex.generate({ prompt, model: '' }, codexCtx(tool)), /tried to use a tool/);
  const failed = codexChild([{ type: 'turn.failed', error: { message: 'usage limit reached' } }], { exitCode: 1 });
  await assert.rejects(codex.generate({ prompt, model: '' }, codexCtx(failed)), (e) => e.code === 'LIMIT');
});

test('codex: turnDone only on a complete turn.completed event line', () => {
  const msg = '{"type":"item.completed","item":{"type":"agent_message","text":"say \\"turn.completed\\" now"}}\n';
  assert.equal(codex.turnDone(msg), false); // the words inside a message do not count
  assert.equal(codex.turnDone(msg + '{"type":"turn.completed","usage":{}}'), false); // line not finished yet
  assert.equal(codex.turnDone(msg + '{"type":"turn.completed","usage":{}}\n'), true);
});

test('runChild: doneWhen resolves at once and stops the child', async () => {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new PassThrough();
  child.exitCode = null;
  child.signalCode = null;
  const killed = [];
  child.kill = (sig) => killed.push(sig);
  const p = runChild({ bin: '/x', args: [], input: 'in', spawnImpl: () => child, doneWhen: (out) => out.includes('DONE\n') });
  child.stdout.write('part ');
  child.stdout.write('DONE\n');
  const r = await p; // the child never exits by itself in this test
  assert.equal(r.early, true);
  assert.equal(r.stdout, 'part DONE\n');
  assert.deepEqual(killed, ['SIGTERM']);
});

// ---------- the bridge: early warm-up through the quick /health ----------
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createBridge } = require('../bridge/server');
const fake = require('../bridge/backends/fake');
const EXT = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';

function get(port, p, headers = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, method: p === '/pair' ? 'POST' : 'GET', path: p, headers: { Host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      let data = '';
      res.on('data', (d) => (data += d));
      res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(data || '{}') }));
    });
    r.on('error', reject);
    if (p === '/pair') r.write('{}');
    r.end();
  });
}

test('bridge: /health?quick=1&warm= loads the local model for a paired caller only, once a minute, and still answers at once', async () => {
  const warmed = [];
  const ollama = { id: 'ollama', label: 'Local', local: true, defaultModel: '', check: async () => ({ ok: true }), warm: (m) => (warmed.push(m), new Promise(() => {})) };
  let checks = 0;
  const counted = { ...fake, check: async (...a) => (checks++, fake.check(...a)) };
  const bridge = createBridge({ port: 0, configDir: fs.mkdtempSync(path.join(os.tmpdir(), 'jotmail-test-')), env: { PATH: '' }, log: () => {}, backends: { fake: counted, ollama } });
  const port = await bridge.listen();
  try {
    // Not paired, or no token: nothing is loaded.
    await get(port, '/health?quick=1&warm=arete');
    assert.deepEqual(warmed, []);
    const tok = (await get(port, '/pair', { Origin: EXT, 'Content-Type': 'application/json', 'X-Jotmail': '1' })).json.token;
    await get(port, '/health?quick=1&warm=arete', { Authorization: 'Bearer wrong', Origin: EXT });
    assert.deepEqual(warmed, []);
    const auth = { Authorization: `Bearer ${tok}`, Origin: EXT };
    // Paired: the load starts, the answer does not wait for it, no model checks run.
    const r = await get(port, '/health?quick=1&warm=arete', auth);
    assert.equal(r.status, 200);
    assert.equal(r.json.pairedToCaller, true);
    assert.equal('backends' in r.json, false);
    assert.equal(checks, 0);
    assert.deepEqual(warmed, ['arete']);
    // Again within the minute, and a bad name: no second load.
    await get(port, '/health?quick=1&warm=arete', auth);
    await get(port, '/health?quick=1&warm=' + encodeURIComponent('a b;rm'), auth);
    assert.deepEqual(warmed, ['arete']);
  } finally {
    await bridge.close();
  }
});
