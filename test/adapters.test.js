'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ollama = require('../bridge/backends/ollama');
const claude = require('../bridge/backends/claude');
const codex = require('../bridge/backends/codex');
const { validModel } = require('../bridge/backends');
const { runChild } = require('../bridge/lib/run');
const { childEnv } = require('../bridge/lib/paths');

const prompt = { system: 'SYS', user: 'USER <<<BEGIN X NOTES>>>secret notes<<<END X NOTES>>>' };

// A fake executable so path resolution succeeds without the real CLI.
function fakeBin(name) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'jotmail-bin-'));
  const p = path.join(d, name);
  fs.writeFileSync(p, '#!/bin/sh\necho 1.2.3\n', { mode: 0o755 });
  return p;
}

// Stub spawn: records the call, feeds stdout, exits with a code.
function stubSpawn({ stdout = '', stderr = '', code = 0, delayMs = 5, hang = false } = {}) {
  const calls = [];
  const fn = (bin, args, opts) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new PassThrough();
    child.exitCode = null;
    child.signalCode = null;
    let stdin = '';
    child.stdin.on('data', (d) => (stdin += d));
    const rec = { bin, args, opts, get stdin() { return stdin; }, killed: [] };
    calls.push(rec);
    child.kill = (sig) => {
      rec.killed.push(sig);
      child.signalCode = sig;
      setImmediate(() => child.emit('close', null, sig));
    };
    if (!hang)
      setTimeout(() => {
        child.stdout.end(stdout);
        child.stderr.end(stderr);
        child.exitCode = code;
        setImmediate(() => child.emit('close', code, null));
      }, delayMs);
    return child;
  };
  fn.calls = calls;
  return fn;
}

test('claude: real flags, no shell, prompt only on stdin', async () => {
  const spawnImpl = stubSpawn({ stdout: 'Hi Dana,\n\nSee you.\n' });
  const bin = fakeBin('claude');
  const out = await claude.generate({ prompt, model: 'haiku' }, { spawnImpl, paths: { claude: bin }, scratchDir: os.tmpdir(), env: { HOME: os.homedir() } });
  assert.equal(out, 'Hi Dana,\n\nSee you.');
  const c = spawnImpl.calls[0];
  assert.equal(c.bin, bin);
  assert.equal(c.opts.shell, false);
  for (const f of ['-p', '--tools', '--strict-mcp-config', '--safe-mode', '--no-session-persistence', '--disable-slash-commands', '--setting-sources']) assert.ok(c.args.includes(f), f);
  assert.equal(c.args[c.args.indexOf('--tools') + 1], '');
  assert.equal(c.args[c.args.indexOf('--model') + 1], 'haiku');
  assert.ok(!c.args.some((a) => a.includes('secret notes')), 'no user text in argv');
  assert.match(c.stdin, /secret notes/);
  assert.equal(c.opts.cwd, os.tmpdir());
});

test('claude: sign-in failure is classified with a fix', async () => {
  const spawnImpl = stubSpawn({ stdout: 'Failed to authenticate: OAuth session expired and could not be refreshed\n', code: 1 });
  await assert.rejects(claude.generate({ prompt, model: 'haiku' }, { spawnImpl, paths: { claude: fakeBin('claude') }, scratchDir: os.tmpdir() }), (e) => e.code === 'NOT_SIGNED_IN' && /login/.test(e.fix));
});

test('codex: read-only, tools disabled, stdin prompt, parses last message', async () => {
  const events = [
    { type: 'thread.started' },
    { type: 'item.completed', item: { type: 'reasoning', text: 'x' } },
    { type: 'item.completed', item: { type: 'agent_message', text: 'Hello Dana' } },
    { type: 'turn.completed' },
  ];
  const spawnImpl = stubSpawn({ stdout: events.map((e) => JSON.stringify(e)).join('\n') });
  const bin = fakeBin('codex');
  const out = await codex.generate({ prompt, model: '' }, { spawnImpl, paths: { codex: bin }, scratchDir: '/tmp/scratch' });
  assert.equal(out, 'Hello Dana');
  const a = spawnImpl.calls[0].args;
  assert.equal(a[0], 'exec');
  assert.equal(a[a.indexOf('-s') + 1], 'read-only');
  for (const f of ['shell_tool', 'unified_exec', 'apps', 'plugins', 'browser_use', 'computer_use', 'multi_agent']) {
    assert.ok(a.some((x, i) => x === f && a[i - 1] === '--disable'), f);
  }
  assert.ok(a.includes('mcp_servers={}'));
  assert.ok(a.includes('--ephemeral'));
  assert.ok(a.includes('--ignore-user-config'));
  assert.equal(a[a.length - 1], '-');
  assert.ok(!a.includes('-m'), 'no model flag when model is empty');
  assert.ok(!a.some((x) => x.includes('secret notes')));
  assert.match(spawnImpl.calls[0].stdin, /secret notes/);
  assert.equal(spawnImpl.calls[0].opts.shell, false);
});

test('codex: any tool item in the event stream makes the result refused', async () => {
  const events = [
    { type: 'item.completed', item: { type: 'command_execution', command: 'ls' } },
    { type: 'item.completed', item: { type: 'agent_message', text: 'Hello' } },
  ];
  const spawnImpl = stubSpawn({ stdout: events.map((e) => JSON.stringify(e)).join('\n') });
  await assert.rejects(codex.generate({ prompt, model: 'gpt-x' }, { spawnImpl, paths: { codex: fakeBin('codex') }, scratchDir: '/tmp' }), /tried to use a tool/);
  assert.ok(spawnImpl.calls[0].args.includes('-m'));
});

test('runChild: timeout kills the child', async () => {
  const spawnImpl = stubSpawn({ hang: true });
  await assert.rejects(runChild({ bin: 'x', args: [], input: 'hi', timeoutMs: 100, spawnImpl }), (e) => e.code === 'TIMEOUT');
  assert.deepEqual(spawnImpl.calls[0].killed, ['SIGTERM']);
});

test('runChild: abort signal kills the child', async () => {
  const spawnImpl = stubSpawn({ hang: true });
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 50);
  await assert.rejects(runChild({ bin: 'x', args: [], input: 'hi', timeoutMs: 5000, signal: ac.signal, spawnImpl }), (e) => e.code === 'ABORTED');
  assert.deepEqual(spawnImpl.calls[0].killed, ['SIGTERM']);
});

test('runChild with a real process: timeout kills the whole process group', async () => {
  // sh starts a grandchild `sleep`; it must die too.
  const pidFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'jotmail-pg-')), 'pid');
  await assert.rejects(runChild({ bin: '/bin/sh', args: ['-c', 'sleep 30 & echo $! > "$1"; wait', 'sh', pidFile], input: '', timeoutMs: 400 }), (e) => e.code === 'TIMEOUT');
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  assert.ok(pid > 0);
  await new Promise((r) => setTimeout(r, 300));
  assert.throws(() => process.kill(pid, 0), (e) => e.code === 'ESRCH', 'grandchild still alive');
});

test('runChild with a real process: no shell expansion of args', async () => {
  const r = await runChild({ bin: '/bin/echo', args: ['$(whoami)', '; ls'], input: '', timeoutMs: 5000 });
  assert.equal(r.stdout.trim(), '$(whoami) ; ls');
});

test('ollama: request shape and reply', async () => {
  let sent;
  const fetchImpl = async (url, init) => {
    sent = { url, init, body: JSON.parse(init.body) };
    return { ok: true, status: 200, json: async () => ({ message: { content: 'Hi there' } }) };
  };
  const out = await ollama.generate({ prompt, model: 'arete' }, { fetchImpl, env: {} });
  assert.equal(out, 'Hi there');
  assert.equal(sent.url, 'http://127.0.0.1:11434/api/chat');
  assert.equal(sent.body.stream, false);
  assert.equal(sent.body.think, false);
  assert.ok(sent.body.keep_alive);
  assert.equal(sent.body.messages[0].role, 'system');
  assert.match(sent.body.messages[1].content, /secret notes/);
});

test('ollama: down and missing model are reported plainly', async () => {
  const down = async () => {
    throw new TypeError('fetch failed');
  };
  assert.equal((await ollama.check({ fetchImpl: down, env: {} })).ok, false);
  await assert.rejects(ollama.generate({ prompt, model: 'arete' }, { fetchImpl: down, env: {} }), (e) => e.code === 'BACKEND_UNAVAILABLE');
  const tags = async () => ({ ok: true, json: async () => ({ models: [{ name: 'other:latest' }] }) });
  const r = await ollama.check({ fetchImpl: tags, env: {}, model: 'arete' });
  assert.equal(r.ok, false);
  assert.match(r.detail, /no model named "arete"/);
  const tags2 = async () => ({ ok: true, json: async () => ({ models: [{ name: 'arete:latest' }] }) });
  assert.equal((await ollama.check({ fetchImpl: tags2, env: {}, model: 'arete' })).ok, true);
  const err = async () => ({ ok: false, status: 404, json: async () => ({ error: 'model "nope" not found' }) });
  await assert.rejects(ollama.generate({ prompt, model: 'nope' }, { fetchImpl: err, env: {} }), /not found/);
});

test('model name validation blocks flag-like and odd names', () => {
  for (const ok of ['haiku', 'sonnet', 'arete', 'arete:latest', 'gpt-5.1-codex', 'hf.co/x/y:Q8_0', 'sonnet[1m]']) assert.ok(validModel(ok), ok);
  for (const bad of ['-m', '--tools', 'a b', 'x;rm', '', 'a'.repeat(200), 'a\nb']) assert.ok(!validModel(bad), bad);
});

test('child env is small and drops host-app variables', () => {
  const e = childEnv('/usr/bin/true', { HOME: '/h', PATH: '/x', ANTHROPIC_BASE_URL: 'http://proxy', CLAUDECODE: '1', CLAUDE_CODE_SIMPLE: '1', SECRET_TOKEN: 'x' }, '/h');
  assert.equal(e.HOME, '/h');
  assert.equal(e.ANTHROPIC_BASE_URL, undefined);
  assert.equal(e.CLAUDECODE, undefined);
  assert.equal(e.SECRET_TOKEN, undefined);
  assert.match(e.PATH, /\/usr\/bin/);
});
