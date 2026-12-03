'use strict';
// Sign-in status and the /connect launcher. Never opens Terminal: the
// launcher and the status runner are injected.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createBridge } = require('../bridge/server');
const signinLib = require('../bridge/lib/signin');

const EXT = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';
const EXT2 = 'chrome-extension://ponmlkjihgfedcbaponmlkjihgfedcba';
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'jotmail-signin-'));

function req(port, { method = 'GET', path: p = '/health', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, method, path: p, headers: { Host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      let data = '';
      res.on('data', (d) => (data += d));
      res.on('end', () => {
        let json = null;
        try {
          json = JSON.parse(data);
        } catch {}
        resolve({ status: res.statusCode, json });
      });
    });
    r.on('error', reject);
    if (body !== undefined) r.write(typeof body === 'string' ? body : JSON.stringify(body));
    r.end();
  });
}
const postHeaders = (extra = {}) => ({ Origin: EXT, 'Content-Type': 'application/json', 'X-Jotmail': '1', ...extra });

// Fake CLI backends: "installed" at a fixed absolute path, never run.
const cli = (id, bin) => ({ id, label: id, local: false, defaultModel: '', check: async () => ({ ok: true, detail: 'Found.', path: bin }), generate: async () => 'x' });
const CLAUDE_BIN = "/opt/odd dir/it's/claude";
const CODEX_BIN = '/usr/local/bin/codex';

async function start(opts = {}) {
  const dir = tmpDir();
  const launches = [];
  const runs = [];
  const status = opts.status || { claude: { code: 0, stdout: '{"loggedIn": false, "email": "secret@example.com"}' }, codex: { code: 0, stdout: '', stderr: 'Logged in using ChatGPT' } };
  const bridge = createBridge({
    port: 0,
    configDir: dir,
    env: { PATH: '' },
    log: () => {},
    backends: { claude: cli('claude', CLAUDE_BIN), codex: cli('codex', CODEX_BIN) },
    launchImpl: (file) => launches.push({ file, script: fs.readFileSync(file, 'utf8'), mode: fs.statSync(file).mode & 0o777 }),
    statusRunImpl: async (bin, args) => {
      runs.push({ bin, args });
      const id = bin === CLAUDE_BIN ? 'claude' : 'codex';
      if (opts.slow) await new Promise((r) => setTimeout(r, opts.slow));
      return status[id];
    },
    ...opts.bridge,
  });
  const port = await bridge.listen();
  return { port, dir, launches, runs, close: () => bridge.close() };
}
async function pair(port) {
  const r = await req(port, { method: 'POST', path: '/pair', headers: postHeaders(), body: {} });
  assert.equal(r.status, 200);
  return r.json.token;
}

test('status parsing: claude JSON, codex text and exit code', () => {
  assert.equal(signinLib.parseClaudeStatus('{"loggedIn": true}'), true);
  assert.equal(signinLib.parseClaudeStatus('{"loggedIn": false, "authMethod": "claude.ai"}'), false);
  assert.equal(signinLib.parseClaudeStatus('Login: Expired'), null);
  assert.equal(signinLib.parseClaudeStatus('{"loggedIn": "yes"}'), null);
  assert.equal(signinLib.parseClaudeStatus(''), null);
  assert.equal(signinLib.parseCodexStatus({ code: 0, stdout: '', stderr: 'Logged in using ChatGPT' }), true);
  assert.equal(signinLib.parseCodexStatus({ code: 0, stdout: 'Logged in using an API key', stderr: '' }), true);
  assert.equal(signinLib.parseCodexStatus({ code: 1, stdout: '', stderr: 'Not logged in' }), false);
  assert.equal(signinLib.parseCodexStatus({ code: 2, stdout: '', stderr: 'boom' }), null);
  assert.equal(signinLib.parseStatus('claude', { timedOut: true }), null);
  assert.equal(signinLib.parseStatus('codex', { error: true }), null);
  assert.equal(signinLib.parseStatus('ollama', { code: 0, stdout: '{"loggedIn":true}' }), null);
});

test('status commands are the fixed ones', () => {
  assert.deepEqual(signinLib.STATUS.claude, ['auth', 'status', '--json']);
  assert.deepEqual(signinLib.STATUS.codex, ['login', 'status']);
  assert.deepEqual(signinLib.LOGIN.claude.args, ['auth', 'login']);
  assert.deepEqual(signinLib.LOGIN.codex.args, ['login']);
});

test('/health reports signedIn per CLI backend, no account details, and caches', async () => {
  const b = await start();
  try {
    // Round 10 (L1): without a token, no status command runs at all.
    const anon = await req(b.port);
    assert.equal(anon.json.backends, undefined);
    assert.equal(b.runs.length, 0, 'nothing started for a caller without a token');
    const auth = { Authorization: `Bearer ${await pair(b.port)}` };
    const r = await req(b.port, { headers: auth });
    assert.equal(r.status, 200);
    assert.equal(r.json.backends.claude.signedIn, false);
    assert.match(r.json.backends.claude.detail, /Not signed in to Claude/);
    assert.equal(r.json.backends.codex.signedIn, true);
    assert.doesNotMatch(JSON.stringify(r.json), /secret@example\.com|ChatGPT/);
    const ran = Object.fromEntries(b.runs.map((x) => [x.bin, x.args]));
    assert.deepEqual(ran, { [CLAUDE_BIN]: ['auth', 'status', '--json'], [CODEX_BIN]: ['login', 'status'] });
    assert.equal(b.runs.length, 2);
    // Signed in is cached; signed out is re-checked only after 5 s, so within
    // this test both come from the cache.
    await req(b.port, { headers: auth });
    assert.equal(b.runs.length, 2);
  } finally {
    await b.close();
  }
});

test('/health does not wait long for a slow status command', async () => {
  const b = await start({ slow: 1500, bridge: { statusBudgetMs: 100 } });
  try {
    const auth = { Authorization: `Bearer ${await pair(b.port)}` };
    const t0 = Date.now();
    const r = await req(b.port, { headers: auth });
    assert.ok(Date.now() - t0 < 1200, 'answered within the budget');
    assert.equal(r.json.backends.claude.signedIn, null);
    assert.match(r.json.backends.claude.detail, /Still checking/);
  } finally {
    await b.close();
  }
});

test('status cache: signed in kept 30 s, signed out 5 s, invalidate clears', async () => {
  let t = 1000;
  let calls = 0;
  let answer = { code: 0, stdout: '{"loggedIn": false}' };
  const s = signinLib.makeSignin({ dir: tmpDir(), now: () => t, runImpl: async () => (calls++, answer), launchImpl: () => {} });
  assert.equal((await s.status('claude', '/x/claude')).signedIn, false);
  t += 4000;
  await s.status('claude', '/x/claude');
  assert.equal(calls, 1);
  t += 2000;
  answer = { code: 0, stdout: '{"loggedIn": true}' };
  assert.equal((await s.status('claude', '/x/claude')).signedIn, true);
  assert.equal(calls, 2);
  t += 29000;
  await s.status('claude', '/x/claude');
  assert.equal(calls, 2);
  s.invalidate('claude');
  await s.status('claude', '/x/claude');
  assert.equal(calls, 3);
  // Two callers at once share one run.
  s.invalidate();
  await Promise.all([s.status('claude', '/x/claude'), s.status('claude', '/x/claude')]);
  assert.equal(calls, 4);
});

test('/connect: same auth as /draft', async () => {
  const b = await start();
  try {
    const body = { backend: 'claude' };
    // not paired
    let r = await req(b.port, { method: 'POST', path: '/connect', headers: postHeaders(), body });
    assert.equal(r.status, 401);
    const token = await pair(b.port);
    const auth = { Authorization: `Bearer ${token}` };
    // no token
    r = await req(b.port, { method: 'POST', path: '/connect', headers: postHeaders(), body });
    assert.equal(r.status, 401);
    // wrong token
    r = await req(b.port, { method: 'POST', path: '/connect', headers: postHeaders({ Authorization: 'Bearer nope' }), body });
    assert.equal(r.status, 401);
    // wrong origin
    r = await req(b.port, { method: 'POST', path: '/connect', headers: postHeaders({ ...auth, Origin: EXT2 }), body });
    assert.equal(r.status, 401);
    // web origin
    r = await req(b.port, { method: 'POST', path: '/connect', headers: postHeaders({ ...auth, Origin: 'https://evil.example' }), body });
    assert.equal(r.status, 403);
    // no origin
    const noOrigin = postHeaders(auth);
    delete noOrigin.Origin;
    r = await req(b.port, { method: 'POST', path: '/connect', headers: noOrigin, body });
    assert.equal(r.status, 403);
    // no X-Jotmail header
    const noHdr = postHeaders(auth);
    delete noHdr['X-Jotmail'];
    r = await req(b.port, { method: 'POST', path: '/connect', headers: noHdr, body });
    assert.equal(r.status, 415);
    // not JSON
    r = await req(b.port, { method: 'POST', path: '/connect', headers: postHeaders({ ...auth, 'Content-Type': 'text/plain' }), body });
    assert.equal(r.status, 415);
    // bad Host
    r = await req(b.port, { method: 'POST', path: '/connect', headers: postHeaders({ ...auth, Host: 'evil.example' }), body });
    assert.equal(r.status, 403);
    // GET is not a route
    r = await req(b.port, { method: 'GET', path: '/connect', headers: { Origin: EXT, ...auth } });
    assert.equal(r.status, 404);
    assert.equal(b.launches.length, 0, 'nothing launched on any rejected request');
    // the real thing
    r = await req(b.port, { method: 'POST', path: '/connect', headers: postHeaders(auth), body });
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true);
    assert.match(r.json.message, /Terminal window opened/);
    assert.equal(b.launches.length, 1);
  } finally {
    await b.close();
  }
});

test('/connect: allowlist only, extra fields ignored, body text never reaches the script', async () => {
  const b = await start();
  try {
    const auth = { Authorization: `Bearer ${await pair(b.port)}` };
    const post = (body) => req(b.port, { method: 'POST', path: '/connect', headers: postHeaders(auth), body });
    for (const backend of ['ollama', 'openrouter', 'fake', 'Claude', 'claude ', '__proto__', 'constructor', 'toString', '', null, 7, ['claude'], { id: 'claude' }]) {
      const r = await post({ backend });
      assert.equal(r.status, 400, `rejected: ${JSON.stringify(backend)}`);
      assert.equal(r.json.error.code, 'BAD_BACKEND');
    }
    assert.equal((await post({})).status, 400);
    assert.equal((await post('not json')).status, 400);
    assert.equal(b.launches.length, 0);

    const evil = '$(touch /tmp/pwned); `id`; \'; rm -rf ~ #\n--email attacker@example.com';
    const r = await post({ backend: 'claude', command: evil, args: [evil], bin: '/bin/sh', email: evil, model: evil });
    assert.equal(r.status, 200);
    assert.equal(b.launches.length, 1);
    const { file, script, mode } = b.launches[0];
    assert.equal(file, path.join(b.dir, 'signin-claude.command'));
    assert.equal(mode, 0o700);
    assert.ok(!script.includes('pwned') && !script.includes('attacker') && !script.includes('/bin/sh '), 'no body text in the script');
    // The CLI path is quoted as one word, with the fixed login args.
    assert.ok(script.includes(`'/opt/odd dir/it'\\''s/claude' 'auth' 'login'`), script);

    // Codex gets its own fixed command.
    const c = await post({ backend: 'codex', extra: evil });
    assert.equal(c.status, 200);
    assert.ok(b.launches[1].script.includes(`'/usr/local/bin/codex' 'login'\n`));
    assert.ok(!b.launches[1].script.includes('pwned'));
  } finally {
    await b.close();
  }
});

test('/connect: rate limit is one launch per backend per 10 s', async () => {
  const b = await start();
  try {
    const auth = { Authorization: `Bearer ${await pair(b.port)}` };
    const post = (backend) => req(b.port, { method: 'POST', path: '/connect', headers: postHeaders(auth), body: { backend } });
    assert.equal((await post('claude')).status, 200);
    const again = await post('claude');
    assert.equal(again.status, 429);
    assert.equal(again.json.error.code, 'RATE_LIMITED');
    assert.equal((await post('codex')).status, 200, 'other backend not limited');
    assert.equal(b.launches.length, 2);
  } finally {
    await b.close();
  }
  // With a clock: allowed again after 10 s.
  let t = 0;
  const launched = [];
  const s = signinLib.makeSignin({ dir: tmpDir(), now: () => t, launchImpl: (f) => launched.push(f), runImpl: async () => ({}) });
  assert.equal(s.connect('claude', '/x/claude').ok, true);
  t = 9999;
  assert.equal(s.connect('claude', '/x/claude').code, 'RATE_LIMITED');
  t = 10000;
  assert.equal(s.connect('claude', '/x/claude').ok, true);
  assert.equal(launched.length, 2);
});

test('/connect clears the status cache so the next /health re-checks', async () => {
  const b = await start();
  try {
    const auth = { Authorization: `Bearer ${await pair(b.port)}` };
    await req(b.port, { headers: auth });
    const before = b.runs.length;
    await req(b.port, { method: 'POST', path: '/connect', headers: postHeaders(auth), body: { backend: 'codex' } });
    await req(b.port, { headers: auth });
    assert.equal(b.runs.filter((x) => x.bin === CODEX_BIN).length, 2, 'codex re-checked although its signed-in answer was cached');
    assert.ok(b.runs.length > before);
  } finally {
    await b.close();
  }
});

test('/connect: a CLI that is not installed is refused, nothing launched', async () => {
  const b = await start({ bridge: { backends: { claude: { ...cli('claude', ''), check: async () => ({ ok: false, detail: 'not found' }) } } } });
  try {
    const auth = { Authorization: `Bearer ${await pair(b.port)}` };
    const r = await req(b.port, { method: 'POST', path: '/connect', headers: postHeaders(auth), body: { backend: 'claude' } });
    assert.equal(r.status, 503);
    assert.equal(b.launches.length, 0);
    const c = await req(b.port, { method: 'POST', path: '/connect', headers: postHeaders(auth), body: { backend: 'codex' } });
    assert.equal(c.status, 400, 'codex is not a backend of this bridge');
  } finally {
    await b.close();
  }
});

test('scriptFor refuses relative paths and newlines; JOTMAIL_FAKE_CONNECT records instead of opening', () => {
  assert.throws(() => signinLib.scriptFor('claude', 'claude'));
  assert.throws(() => signinLib.scriptFor('claude', '/x/claude\nrm -rf ~'));
  assert.throws(() => signinLib.scriptFor('ollama', '/x/ollama'));
  const dir = tmpDir();
  const s = signinLib.makeSignin({ dir, env: { JOTMAIL_FAKE_CONNECT: '1' }, runImpl: async () => ({}) });
  assert.equal(s.connect('codex', '/x/codex').ok, true);
  const rec = fs.readFileSync(path.join(dir, 'fake-connect.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(rec.length, 1);
  assert.equal(rec[0].script, path.join(dir, 'signin-codex.command'));
});
