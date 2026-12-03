'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createBridge, makeQueue } = require('../bridge/server');
const sec = require('../bridge/lib/security');
const cfgLib = require('../bridge/lib/config');
const fake = require('../bridge/backends/fake');

const EXT = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';
const EXT2 = 'chrome-extension://ponmlkjihgfedcbaponmlkjihgfedcba';

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'jotmail-test-'));
}

// Raw request so we control Host and Origin exactly.
function req(port, { method = 'GET', path: p = '/health', headers = {}, body, abortAfterMs } = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, method, path: p, headers: { Host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      let data = '';
      res.on('data', (d) => (data += d));
      res.on('end', () => {
        let json = null;
        try {
          json = JSON.parse(data);
        } catch {}
        resolve({ status: res.statusCode, json, headers: res.headers });
      });
    });
    r.on('error', (e) => (abortAfterMs ? resolve({ aborted: true }) : reject(e)));
    if (abortAfterMs) setTimeout(() => r.destroy(), abortAfterMs);
    if (body !== undefined) r.write(typeof body === 'string' ? body : JSON.stringify(body));
    r.end();
  });
}

const postHeaders = (extra = {}) => ({ Origin: EXT, 'Content-Type': 'application/json', 'X-Jotmail': '1', ...extra });

async function start(opts = {}) {
  const dir = tmpDir();
  const logs = [];
  const bridge = createBridge({ port: 0, configDir: dir, env: { PATH: '' }, log: (f) => logs.push(f), backends: { fake }, ...opts });
  const port = await bridge.listen();
  return { port, dir, logs, close: () => bridge.close() };
}

async function pairAndToken(port) {
  const r = await req(port, { method: 'POST', path: '/pair', headers: postHeaders(), body: {} });
  assert.equal(r.status, 200);
  return r.json.token;
}

test('security helpers: host and origin rules', () => {
  assert.equal(sec.hostAllowed('127.0.0.1:47823', 47823), true);
  assert.equal(sec.hostAllowed('localhost:47823', 47823), true);
  assert.equal(sec.hostAllowed('evil.example:47823', 47823), false);
  assert.equal(sec.hostAllowed('127.0.0.1', 47823), false);
  assert.equal(sec.hostAllowed(undefined, 47823), false);
  assert.equal(sec.originAllowed(EXT, 'POST', '/draft'), true);
  assert.equal(sec.originAllowed('https://mail.google.com', 'POST', '/draft'), false);
  assert.equal(sec.originAllowed('http://127.0.0.1:47823', 'GET', '/health'), false);
  assert.equal(sec.originAllowed('null', 'POST', '/pair'), false);
  assert.equal(sec.originAllowed(undefined, 'POST', '/pair'), false);
  assert.equal(sec.originAllowed(undefined, 'GET', '/health'), true);
  assert.equal(sec.originAllowed(undefined, 'GET', '/draft'), false);
  assert.equal(sec.originAllowed('chrome-extension://short', 'POST', '/pair'), false);
});

test('rejects bad Host (DNS rebinding) and web origins', async () => {
  const s = await start();
  try {
    let r = await req(s.port, { headers: { Host: `evil.example:${s.port}` } });
    assert.equal(r.status, 403);
    assert.equal(r.json.error.code, 'BAD_HOST');
    r = await req(s.port, { headers: { Origin: 'https://evil.example' } });
    assert.equal(r.status, 403);
    assert.equal(r.json.error.code, 'BAD_ORIGIN');
    r = await req(s.port, { method: 'POST', path: '/pair', headers: { 'Content-Type': 'application/json', 'X-Jotmail': '1' }, body: {} });
    assert.equal(r.status, 403, 'POST with no Origin is rejected');
    r = await req(s.port, { method: 'OPTIONS', path: '/draft', headers: { Origin: EXT } });
    assert.equal(r.status, 403, 'no CORS preflight answers');
    assert.equal(r.headers['access-control-allow-origin'], undefined);
    r = await req(s.port, { method: 'POST', path: '/pair', headers: { Origin: EXT, 'Content-Type': 'text/plain' }, body: '{}' });
    assert.equal(r.status, 415, 'simple (non-preflighted) POST is rejected');
  } finally {
    await s.close();
  }
});

test('health works without Origin and reports pairing state', async () => {
  const s = await start();
  try {
    let r = await req(s.port);
    assert.equal(r.status, 200);
    assert.equal(r.json.paired, false);
    assert.equal(r.json.firstPairOpen, true);
    // Round 10 (L1): no model checks for a caller without a token. Was: backends listed.
    assert.equal(r.json.backends, undefined);
    assert.equal(r.headers['access-control-allow-origin'], undefined);
    const token = await pairAndToken(s.port);
    r = await req(s.port, { headers: { Origin: EXT } });
    assert.equal(r.json.paired, true);
    assert.equal(r.json.pairedToCaller, undefined, 'origin alone is not enough');
    assert.equal(r.json.firstPairOpen, undefined, 'pairing state is not shown once paired');
    r = await req(s.port, { headers: { Origin: EXT, Authorization: `Bearer ${token}` } });
    assert.equal(r.json.pairedToCaller, true);
    assert.equal(r.json.backends.fake.ok, true);
    r = await req(s.port, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(r.json.pairedToCaller, true, 'GET without Origin, valid token');
    r = await req(s.port, { headers: { Origin: EXT2, Authorization: `Bearer ${token}` } });
    assert.equal(r.json.pairedToCaller, undefined);
    assert.equal(r.json.backends, undefined);
  } finally {
    await s.close();
  }
});

test('pairing: first origin pinned, token required, others refused, reset works', async () => {
  const s = await start();
  try {
    const token = await pairAndToken(s.port);
    assert.ok(token.length >= 40);
    // config has only a hash of the token, and strict permissions
    const cfg = JSON.parse(fs.readFileSync(path.join(s.dir, 'config.json'), 'utf8'));
    assert.equal(cfg.pairedOrigin, EXT);
    assert.equal(cfg.token, undefined);
    assert.ok(!JSON.stringify(cfg).includes(token));
    assert.equal(fs.statSync(path.join(s.dir, 'config.json')).mode & 0o777, 0o600);
    assert.equal(fs.statSync(s.dir).mode & 0o777, 0o700);

    let r = await req(s.port, { method: 'POST', path: '/pair', headers: postHeaders({ Origin: EXT2 }), body: {} });
    assert.equal(r.status, 409);
    assert.equal(r.json.error.code, 'PAIRED_TO_OTHER');
    // Round 10 (H2): the first pair closes the start window. Another Chrome
    // profile needs --pair-window and its code. (Round 6: was 200 here.)
    r = await req(s.port, { method: 'POST', path: '/pair', headers: postHeaders(), body: {} });
    assert.equal(r.status, 403);
    assert.equal(r.json.error.code, 'PAIR_WINDOW_CLOSED');
    const w = cfgLib.openPairWindow(s.dir);
    r = await req(s.port, { method: 'POST', path: '/pair', headers: postHeaders(), body: { code: w.code } });
    assert.equal(r.status, 200);
    assert.notEqual(r.json.token, token);

    const draft = { backend: 'fake', notes: 'hello' };
    r = await req(s.port, { method: 'POST', path: '/draft', headers: postHeaders(), body: draft });
    assert.equal(r.status, 401, 'no token');
    r = await req(s.port, { method: 'POST', path: '/draft', headers: postHeaders({ Authorization: 'Bearer wrong' }), body: draft });
    assert.equal(r.status, 401);
    assert.equal(r.json.error.code, 'BAD_TOKEN');
    r = await req(s.port, { method: 'POST', path: '/draft', headers: postHeaders({ Origin: EXT2, Authorization: `Bearer ${token}` }), body: draft });
    assert.equal(r.status, 401, 'right token, wrong origin');
    assert.equal(r.json.error.code, 'WRONG_ORIGIN');
    r = await req(s.port, { method: 'POST', path: '/draft', headers: postHeaders({ Authorization: `Bearer ${token}` }), body: draft });
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true);

    cfgLib.resetPairing(s.dir);
    r = await req(s.port, { method: 'POST', path: '/draft', headers: postHeaders({ Authorization: `Bearer ${token}` }), body: draft });
    assert.equal(r.status, 401);
    assert.equal(r.json.error.code, 'NOT_PAIRED');
    const t2 = await pairAndToken(s.port);
    assert.notEqual(t2, token);
  } finally {
    await s.close();
  }
});

test('draft output is cleaned: no em dash, no preamble, subject separated', async () => {
  const s = await start();
  try {
    const token = await pairAndToken(s.port);
    const r = await req(s.port, { method: 'POST', path: '/draft', headers: postHeaders({ Authorization: `Bearer ${token}` }), body: { backend: 'fake', notes: 'lunch', style: 'Sign off as Sam' } });
    assert.equal(r.status, 200);
    assert.doesNotMatch(r.json.text, /—/);
    assert.doesNotMatch(r.json.text, /Here is your email/);
    assert.match(r.json.text, /Best,\nSam$/);
    assert.equal(r.json.subject, 'Quick update');
    const r2 = await req(s.port, { method: 'POST', path: '/draft', headers: postHeaders({ Authorization: `Bearer ${token}` }), body: { backend: 'fake', notes: 'lunch', subject: 'Lunch' } });
    assert.equal(r2.json.subject, '');
  } finally {
    await s.close();
  }
});

test('logs carry no notes or email text', async () => {
  const s = await start();
  try {
    const token = await pairAndToken(s.port);
    const secret = 'SECRET-NOTE-' + Math.random();
    await req(s.port, { method: 'POST', path: '/draft', headers: postHeaders({ Authorization: `Bearer ${token}` }), body: { backend: 'fake', notes: secret, body: secret, thread: [{ text: secret }], isReply: true } });
    const all = JSON.stringify(s.logs);
    assert.ok(!all.includes(secret));
    assert.ok(s.logs.some((l) => l.event === 'draft.done' && typeof l.ms === 'number'));
  } finally {
    await s.close();
  }
});

test('request validation: size limit, bad json, unknown backend, bad model, empty', async () => {
  const s = await start({ maxBody: 2000 });
  try {
    const token = await pairAndToken(s.port);
    const h = postHeaders({ Authorization: `Bearer ${token}` });
    let r = await req(s.port, { method: 'POST', path: '/draft', headers: h, body: { backend: 'fake', notes: 'x'.repeat(5000) } });
    assert.equal(r.status, 413);
    r = await req(s.port, { method: 'POST', path: '/draft', headers: h, body: '{nope' });
    assert.equal(r.status, 400);
    assert.equal(r.json.error.code, 'BAD_JSON');
    r = await req(s.port, { method: 'POST', path: '/draft', headers: h, body: { backend: 'gpt9', notes: 'x' } });
    assert.equal(r.json.error.code, 'BAD_BACKEND');
    r = await req(s.port, { method: 'POST', path: '/draft', headers: h, body: { backend: 'fake', model: '--dangerous', notes: 'x' } });
    assert.equal(r.json.error.code, 'BAD_MODEL');
    r = await req(s.port, { method: 'POST', path: '/draft', headers: h, body: { backend: 'fake' } });
    assert.equal(r.json.error.code, 'EMPTY');
    r = await req(s.port, { method: 'POST', path: '/draft', headers: h, body: { backend: 'fake', notes: 'FAKE_FAIL' } });
    assert.equal(r.status, 502);
    assert.equal(r.json.error.code, 'BACKEND_FAILED');
  } finally {
    await s.close();
  }
});

test('timeout returns 504 with a fix', async () => {
  const s = await start({ timeoutMs: 300 });
  try {
    const token = await pairAndToken(s.port);
    const t0 = Date.now();
    const r = await req(s.port, { method: 'POST', path: '/draft', headers: postHeaders({ Authorization: `Bearer ${token}` }), body: { backend: 'fake', notes: 'FAKE_SLOW' } });
    assert.equal(r.status, 504);
    assert.equal(r.json.error.code, 'TIMEOUT');
    assert.ok(r.json.error.fix);
    assert.ok(Date.now() - t0 < 3000);
  } finally {
    await s.close();
  }
});

test('client disconnect aborts the generation', async () => {
  let aborted = false;
  const slow = {
    id: 'fake',
    label: 'slow',
    local: true,
    defaultModel: 'x',
    check: async () => ({ ok: true }),
    generate: ({ signal }) =>
      new Promise((resolve, reject) => {
        const t = setTimeout(() => resolve('late'), 5000);
        signal.addEventListener('abort', () => {
          aborted = true;
          clearTimeout(t);
          const e = new Error('cancelled');
          e.code = 'ABORTED';
          reject(e);
        });
      }),
  };
  const s = await start({ backends: { fake: slow } });
  try {
    const token = await pairAndToken(s.port);
    await req(s.port, { method: 'POST', path: '/draft', headers: postHeaders({ Authorization: `Bearer ${token}` }), body: { backend: 'fake', notes: 'x' }, abortAfterMs: 150 });
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(aborted, true);
  } finally {
    await s.close();
  }
});

test('queue: one at a time per backend, extra callers get BUSY', async () => {
  const q = makeQueue(1);
  const order = [];
  let release;
  const first = q.run('a', () => new Promise((r) => (release = r)).then(() => order.push(1)));
  const second = q.run('a', async () => order.push(2));
  await assert.rejects(q.run('a', async () => 3), (e) => e.code === 'BUSY');
  const other = await q.run('b', async () => 'b ran while a was busy');
  assert.equal(other, 'b ran while a was busy');
  release();
  await first;
  await second;
  assert.deepEqual(order, [1, 2]);
});

test('pairing window closes after the set time', async () => {
  const s = await start({ pairWindowMs: 50 });
  try {
    await new Promise((r) => setTimeout(r, 120));
    const r = await req(s.port, { method: 'POST', path: '/pair', headers: postHeaders(), body: {} });
    assert.equal(r.status, 403);
    assert.equal(r.json.error.code, 'PAIR_WINDOW_CLOSED');
    assert.ok(!fs.existsSync(path.join(s.dir, 'config.json')) || !JSON.parse(fs.readFileSync(path.join(s.dir, 'config.json'), 'utf8')).pairedOrigin);
  } finally {
    await s.close();
  }
});

test('queue: a waiter that aborts frees its slot', async () => {
  const q = makeQueue(1);
  let release;
  const first = q.run('a', () => new Promise((r) => (release = r)));
  const ac = new AbortController();
  const waiting = q.run('a', async () => 'should not run', ac.signal);
  ac.abort();
  await assert.rejects(waiting, (e) => e.code === 'ABORTED');
  const next = q.run('a', async () => 'ran');
  release();
  await first;
  assert.equal(await next, 'ran');
});
