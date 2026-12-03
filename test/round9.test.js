'use strict';
// Round 9, part B (bridge side): the connect wizard's local model facts.
//   - Ollama: installed / running / how many models, the model list, a
//     suggested pick, no built-in model name
//   - /health checks the local model the extension names (?model=)
//   - GET /ollama/models: paired callers only, names and sizes only
//
//   node --test test/round9.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createBridge } = require('../bridge/server');
const ollama = require('../bridge/backends/ollama');
const { validModel } = require('../bridge/backends');

const EXT = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));

const TAGS = {
  models: [
    { name: 'llama3.2:latest', size: 2019393189, details: { family: 'llama', parameter_size: '3.2B' } },
    { name: 'qwen2.5:14b', size: 8988124069, details: { family: 'qwen2', parameter_size: '14.8B' } },
    { name: 'nomic-embed-text:latest', size: 274302450, details: { family: 'nomic-bert', parameter_size: '137M' } },
    { name: 'gpt-oss:120b-cloud', size: 384, details: { family: 'gptoss', parameter_size: '116.8B' } },
    { name: '-rf; bad', size: 1, details: {} },
  ],
};
const tagsFetch = (json) => async () => ({ ok: true, status: 200, json: async () => json });
const downFetch = async () => {
  throw new Error('ECONNREFUSED');
};

test('ollama rows: embedding models left out, cloud marked, sizes in GB, bad names dropped', () => {
  const rows = ollama.rowsFromTags(TAGS, validModel).map(({ _b, ...r }) => r);
  assert.deepEqual(rows, [
    { name: 'llama3.2:latest', params: '3.2B', sizeGB: 2, cloud: false },
    { name: 'qwen2.5:14b', params: '14.8B', sizeGB: 9, cloud: false },
    { name: 'gpt-oss:120b-cloud', params: '116.8B', sizeGB: 0, cloud: true },
  ]);
});

test('ollama suggestion: her saved model if installed, else a local model near 6B, never "arete" by default', () => {
  const rows = ollama.rowsFromTags(TAGS, validModel);
  assert.equal(ollama.suggest(rows, 'qwen2.5:14b'), 'qwen2.5:14b');
  assert.equal(ollama.suggest(rows, 'arete'), 'llama3.2:latest', 'saved one not installed: suggest a real one');
  assert.equal(ollama.suggest(rows, ''), 'llama3.2:latest');
  const eight = ollama.rowsFromTags({ models: [{ name: 'a:3b', details: { parameter_size: '3B' } }, { name: 'b:8b', details: { parameter_size: '8B' } }, { name: 'c:70b', details: { parameter_size: '70B' } }] });
  assert.equal(ollama.suggest(eight, ''), 'b:8b');
  const cloudOnly = ollama.rowsFromTags({ models: [{ name: 'x:cloud', details: {} }] });
  assert.equal(ollama.suggest(cloudOnly, ''), 'x:cloud');
  assert.equal(ollama.suggest([], ''), '');
  assert.equal(ollama.defaultModel, '');
  assert.equal(ollama.sameModel('llama3.2', 'llama3.2:latest'), true);
});

test('ollama check: not installed / installed but not running / no models / none picked / ready', async () => {
  const none = { JOTMAIL_OLLAMA_APPS: '' };
  const app = path.join(tmp('nicely-ol-'), 'Ollama.app');
  fs.mkdirSync(app);
  let r = await ollama.check({ fetchImpl: downFetch, env: none });
  assert.deepEqual([r.ok, r.running, r.installed], [false, false, false]);
  assert.match(r.detail, /not installed \(optional\)/);
  r = await ollama.check({ fetchImpl: downFetch, env: { JOTMAIL_OLLAMA_APPS: app } });
  assert.deepEqual([r.ok, r.running, r.installed], [false, false, true]);
  assert.match(r.detail, /installed but not running\. Open the Ollama app/);
  r = await ollama.check({ fetchImpl: tagsFetch({ models: [] }), env: none, model: '' });
  assert.deepEqual([r.ok, r.running, r.modelCount], [false, true, 0]);
  assert.match(r.detail, /no models yet/);
  r = await ollama.check({ fetchImpl: tagsFetch(TAGS), env: none, model: '' });
  assert.deepEqual([r.ok, r.modelCount], [false, 3]);
  assert.match(r.detail, /Pick one of your models/);
  r = await ollama.check({ fetchImpl: tagsFetch(TAGS), env: none, model: 'llama3.2' });
  assert.equal(r.ok, true);
});

test('ollama generate with no model picked: a plain error, no request', async () => {
  let called = false;
  await assert.rejects(
    ollama.generate({ prompt: { system: 's', user: 'u' }, model: '' }, { fetchImpl: async () => ((called = true), {}), env: {} }),
    (e) => e.code === 'BAD_MODEL' && /No local model is picked/.test(e.message) && /Get started/.test(e.fix)
  );
  assert.equal(called, false);
});

function req(port, { method = 'GET', p = '/health', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, method, path: p, headers: { Host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      let b = '';
      res.on('data', (d) => (b += d));
      res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(b) }));
    });
    r.on('error', reject);
    r.end();
  });
}

async function start(fetchImpl) {
  const dir = tmp('nicely-r9-');
  const bridge = createBridge({ port: 0, configDir: dir, env: { PATH: '', JOTMAIL_OLLAMA_APPS: '' }, log: () => {}, backends: { ollama }, fetchImpl });
  const port = await bridge.listen();
  const pr = await new Promise((resolve) => {
    const r = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/pair', headers: { Host: `127.0.0.1:${port}`, Origin: EXT, 'Content-Type': 'application/json', 'X-Jotmail': '1' } }, (res) => {
      let b = '';
      res.on('data', (d) => (b += d));
      res.on('end', () => resolve(JSON.parse(b)));
    });
    r.end('{}');
  });
  return { port, token: pr.token, close: () => bridge.close() };
}

test('/health: checks the local model the extension names, says running/installed/count, never lists names', async () => {
  const s = await start(tagsFetch(TAGS));
  try {
    let r = await req(s.port, { p: '/health', headers: { Authorization: `Bearer ${s.token}` } });
    assert.equal(r.json.backends.ollama.ok, false, 'no model named: not ready');
    assert.equal(r.json.backends.ollama.running, true);
    assert.equal(r.json.backends.ollama.installed, true);
    assert.equal(r.json.backends.ollama.modelCount, 3);
    assert.equal(r.json.bundled, false, 'run from a source folder');
    assert.doesNotMatch(JSON.stringify(r.json), /llama3\.2|qwen/, 'no model names in /health');
    r = await req(s.port, { p: '/health?model=llama3.2', headers: { Authorization: `Bearer ${s.token}` } });
    assert.equal(r.json.backends.ollama.ok, true);
    r = await req(s.port, { p: '/health?model=' + encodeURIComponent('-x;rm'), headers: { Authorization: `Bearer ${s.token}` } });
    assert.equal(r.json.backends.ollama.ok, false, 'a bad name is ignored');
  } finally {
    await s.close();
  }
  const d = await start(downFetch);
  try {
    const r = await req(d.port, { p: '/health', headers: { Authorization: `Bearer ${d.token}` } });
    assert.deepEqual([r.json.backends.ollama.running, r.json.backends.ollama.installed], [false, false]);
  } finally {
    await d.close();
  }
});

test('GET /ollama/models: token needed; names and sizes only, with a suggestion', async () => {
  const s = await start(tagsFetch(TAGS));
  try {
    let r = await req(s.port, { p: '/ollama/models' });
    assert.equal(r.status, 401);
    r = await req(s.port, { p: '/ollama/models', headers: { Origin: 'https://evil.example', Authorization: `Bearer ${s.token}` } });
    assert.equal(r.status, 403);
    r = await req(s.port, { p: '/ollama/models', headers: { Authorization: `Bearer ${s.token}` } });
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.models.map((m) => m.name), ['llama3.2:latest', 'qwen2.5:14b', 'gpt-oss:120b-cloud']);
    assert.deepEqual(Object.keys(r.json.models[0]).sort(), ['cloud', 'name', 'params', 'sizeGB']);
    assert.equal(r.json.suggested, 'llama3.2:latest');
    r = await req(s.port, { p: '/ollama/models?saved=qwen2.5:14b', headers: { Origin: EXT, Authorization: `Bearer ${s.token}` } });
    assert.equal(r.json.suggested, 'qwen2.5:14b');
  } finally {
    await s.close();
  }
  const d = await start(downFetch);
  try {
    const r = await req(d.port, { p: '/ollama/models', headers: { Authorization: `Bearer ${d.token}` } });
    assert.deepEqual(r.json, { ok: true, running: false, installed: false, models: [], suggested: '' });
  } finally {
    await d.close();
  }
});

test('extension: no built-in local model name; OpenRouter hidden from the panel menu without a key; one download constant', () => {
  const root = path.resolve(__dirname, '..');
  const bg = fs.readFileSync(path.join(root, 'extension', 'background.js'), 'utf8');
  assert.match(bg, /models: \{ ollama: '', claude: 'haiku'/);
  assert.equal((bg.match(/BRIDGE_DOWNLOAD_URL = 'https:\/\/[^']+'/g) || []).length, 1, 'one download link constant');
  const cs = fs.readFileSync(path.join(root, 'extension', 'content.js'), 'utf8');
  assert.doesNotMatch(cs, /\(no key\)/);
  assert.doesNotMatch(cs, /'arete'/);
  for (const f of ['extension/options.js', 'extension/options.html', 'extension/content.js', 'extension/background.js']) {
    assert.doesNotMatch(fs.readFileSync(path.join(root, f), 'utf8'), /—/, `no em dash in ${f}`);
  }
});

// Security review H1: a malformed request line must not stop the bridge.
test('security: GET //[ gets 400 and the bridge keeps answering', async () => {
  const net = require('node:net');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jm-h1-'));
  const bridge = createBridge({ configDir: dir, port: 0, env: { ...process.env, JOTMAIL_FAKE_BACKEND: '1' } });
  const port = await bridge.listen();
  try {
    const reply = await new Promise((resolve, reject) => {
      const s = net.connect(port, '127.0.0.1', () => s.write(`GET //[ HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`));
      let buf = '';
      s.on('data', (d) => (buf += d));
      s.on('end', () => resolve(buf));
      s.on('error', reject);
      setTimeout(() => { s.destroy(); resolve(buf); }, 1500);
    });
    assert.match(reply, /^HTTP\/1\.1 400/);
    const r = await fetch(`http://127.0.0.1:${port}/health?quick=1`);
    assert.equal(r.status, 200);
  } finally {
    await bridge.close();
  }
});
