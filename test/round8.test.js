'use strict';
// Round 8: one-time auto-start (LaunchAgent), the --pair-window marker, and
// the new /health fields. Nothing here touches the real ~/Library/LaunchAgents,
// the real launchd, the real ~/.config/jotmail, or port 47823: every test uses
// a temp HOME, a temp config folder, other ports, and either fake functions or
// test/fixtures/fake-launchctl.js in place of /bin/launchctl.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { execFileSync, spawn, execFile } = require('node:child_process');
const auto = require('../bridge/lib/autostart');
const cfgLib = require('../bridge/lib/config');
const { createBridge } = require('../bridge/server');
const fake = require('../bridge/backends/fake');

const SERVER = path.resolve(__dirname, '..', 'bridge', 'server.js');
const FAKE_LAUNCHCTL = path.join(__dirname, 'fixtures', 'fake-launchctl.js');
const EXT = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const REAL_HOME = os.homedir();

// Guard: no test may point at the real home.
function safeHome() {
  const h = tmp('jotmail-home-');
  assert.notEqual(h, REAL_HOME);
  return h;
}

test('plist: well-formed XML (plutil), absolute paths, special characters escaped and read back exactly', () => {
  const dir = tmp('jotmail-plist-');
  const odd = path.join(dir, `A & B <x> "q" 'a' é`, 'bridge', 'server.js');
  const env = auto.plistEnv({ env: { JOTMAIL_CONFIG_DIR: '/tmp/a&b', HOME: '/nope' }, nodePath: '/opt/homebrew/bin/node', port: 47999, defaultPort: 47823 });
  const xml = auto.buildPlist({ nodePath: '/opt/homebrew/bin/node', serverPath: odd, logPath: '/tmp/x & y/bridge.log', env });
  assert.doesNotMatch(xml, /A & B/, 'raw & is escaped');
  assert.match(xml, /A &amp; B &lt;x&gt; &quot;q&quot; &apos;a&apos; é/);
  const f = path.join(dir, 'p.plist');
  fs.writeFileSync(f, xml);
  execFileSync('/usr/bin/plutil', ['-lint', f]); // throws when not valid
  const j = JSON.parse(execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', f], { encoding: 'utf8' }));
  assert.equal(j.Label, 'com.jotmail.bridge');
  assert.deepEqual(j.ProgramArguments, ['/opt/homebrew/bin/node', odd]);
  assert.equal(j.RunAtLoad, true);
  assert.equal(j.KeepAlive, true);
  assert.equal(j.StandardOutPath, '/tmp/x & y/bridge.log');
  assert.equal(j.StandardErrorPath, '/tmp/x & y/bridge.log');
  assert.equal(j.EnvironmentVariables.JOTMAIL_LAUNCHD, '1');
  assert.equal(j.EnvironmentVariables.JOTMAIL_PORT, '47999', 'a non-default port is kept');
  assert.equal(j.EnvironmentVariables.JOTMAIL_CONFIG_DIR, '/tmp/a&b');
  assert.equal(j.EnvironmentVariables.HOME, undefined, 'only jotmail settings pass through');
  assert.match(j.EnvironmentVariables.PATH, /^\/opt\/homebrew\/bin:/);
  assert.throws(() => auto.buildPlist({ nodePath: 'node', serverPath: odd, logPath: '/tmp/l' }), /absolute/);
  assert.throws(() => auto.buildPlist({ nodePath: '/n', serverPath: '/a\nb', logPath: '/tmp/l' }), /cannot be used/);
  assert.throws(() => auto.buildPlist({ nodePath: '/n', serverPath: '/a\u0001b', logPath: '/tmp/l' }), /cannot be used/);
});

test('the sample plist in samples/ is valid too', () => {
  execFileSync('/usr/bin/plutil', ['-lint', path.join(__dirname, '..', 'samples', 'com.jotmail.bridge.plist')]);
});

test('stableNodePath prefers a node on PATH that is the same program', () => {
  const d = tmp('jotmail-node-');
  fs.symlinkSync(process.execPath, path.join(d, 'node'));
  assert.equal(auto.stableNodePath({ PATH: `/nonexistent:${d}` }), path.join(d, 'node'));
  assert.equal(auto.stableNodePath({ PATH: '/nonexistent' }), process.execPath);
});

test('only a node process running bridge/server.js looks like a bridge', () => {
  assert.equal(auto.looksLikeBridgeCommand('/opt/homebrew/bin/node /Users/a/jotmail/bridge/server.js'), true);
  assert.equal(auto.looksLikeBridgeCommand('node bridge/server.js --port 47900'), true);
  assert.equal(auto.looksLikeBridgeCommand('/Users/a/.hermes/node/bin/node /Users/a/My Stuff/jotmail/bridge/server.js'), true);
  assert.equal(auto.looksLikeBridgeCommand('python3 -m http.server 47823'), false);
  assert.equal(auto.looksLikeBridgeCommand('node /Users/a/other/server.js'), false);
  assert.equal(auto.looksLikeBridgeCommand('vim bridge/server.js'), false);
});

// A fake world for install/uninstall: launchd, the port, lsof, ps, kill.
function world({ port = 47931, holder = null, bootstrapFails = 0 } = {}) {
  const w = { calls: [], killed: [], loaded: false, holder, bootstrapFails };
  // holder: null | { kind: 'jotmail'|'other', pid, cmd }
  w.deps = {
    env: { PATH: process.env.PATH },
    home: safeHome(),
    uid: 501,
    launchctl: '/fake/launchctl',
    lsof: '/fake/lsof',
    ps: '/fake/ps',
    selfPid: 1,
    sleep: async () => {},
    kill: (pid, sig) => {
      w.killed.push([pid, sig]);
      if (w.holder && w.holder.pid === pid) w.holder = null;
    },
    probe: async (p) => {
      assert.equal(p, port);
      if (w.loaded) return { up: true, jotmail: true, data: { name: 'jotmail-bridge', paired: false } };
      if (!w.holder) return { up: false, jotmail: false, data: null };
      return { up: true, jotmail: w.holder.kind === 'jotmail', data: null };
    },
    run: async (cmd, args) => {
      w.calls.push([cmd, ...args]);
      if (cmd === '/fake/lsof') return { code: 0, stdout: w.holder ? `${w.holder.pid}\n` : '', stderr: '' };
      if (cmd === '/fake/ps') return { code: 0, stdout: w.holder ? w.holder.cmd + '\n' : '', stderr: '' };
      const [sub] = args;
      if (sub === 'print') return { code: w.loaded ? 0 : 113, stdout: '', stderr: '' };
      if (sub === 'bootout') {
        w.loaded = false;
        return { code: 0, stdout: '', stderr: '' };
      }
      if (sub === 'bootstrap') {
        if (w.bootstrapFails > 0) {
          w.bootstrapFails--;
          return { code: 5, stdout: '', stderr: 'Bootstrap failed: 5: Input/output error' };
        }
        w.loaded = true;
        return { code: 0, stdout: '', stderr: '' };
      }
      if (sub === 'load') {
        w.loaded = true;
        return { code: 0, stdout: '', stderr: '' };
      }
      return { code: 0, stdout: '', stderr: '' };
    },
  };
  w.opts = { port, serverPath: '/Users/a/jotmail/bridge/server.js', configDir: path.join(w.deps.home, '.config', 'jotmail'), defaultPort: 47823, nodePath: '/opt/homebrew/bin/node', deps: w.deps };
  w.plist = path.join(w.deps.home, 'Library', 'LaunchAgents', 'com.jotmail.bridge.plist');
  w.sub = () => w.calls.filter((c) => c[0] === '/fake/launchctl').map((c) => c.slice(1).join(' '));
  return w;
}

test('install: writes the plist in the given HOME, loads it in gui/<uid>, waits for /health, plain success words', async () => {
  const w = world();
  const r = await auto.install(w.opts);
  assert.equal(r.code, 0, r.lines.join('\n'));
  assert.ok(fs.existsSync(w.plist));
  assert.equal(fs.statSync(w.plist).mode & 0o777, 0o644);
  assert.equal(fs.statSync(w.opts.configDir).mode & 0o777, 0o700);
  assert.match(fs.readFileSync(w.plist, 'utf8'), /<string>\/Users\/a\/jotmail\/bridge\/server\.js<\/string>/);
  assert.ok(w.sub().includes(`bootstrap gui/501 ${w.plist}`), w.sub().join('\n'));
  assert.match(r.lines.join('\n'), /running in the background and starts by itself when you log in/);
  assert.match(r.lines.join('\n'), /click Pair within 10 minutes/);
  assert.doesNotMatch(r.lines.join('\n'), /—/);
  assert.deepEqual(w.killed, []);
});

test('install is idempotent: a second run unloads the old agent, replaces the plist and loads again', async () => {
  const w = world();
  assert.equal((await auto.install(w.opts)).code, 0);
  fs.appendFileSync(w.plist, '<!-- old -->');
  w.calls.length = 0;
  const r = await auto.install(w.opts);
  assert.equal(r.code, 0);
  const subs = w.sub();
  assert.ok(subs.indexOf('bootout gui/501/com.jotmail.bridge') >= 0 && subs.indexOf('bootout gui/501/com.jotmail.bridge') < subs.findIndex((s) => s.startsWith('bootstrap')), subs.join('\n'));
  assert.doesNotMatch(fs.readFileSync(w.plist, 'utf8'), /<!-- old -->/);
});

test('install stops a hand-started jotmail bridge on the port (checked by /health AND its command line)', async () => {
  const w = world({ holder: { kind: 'jotmail', pid: 4242, cmd: '/usr/local/bin/node /Users/a/jotmail/bridge/server.js' } });
  const r = await auto.install(w.opts);
  assert.equal(r.code, 0, r.lines.join('\n'));
  assert.deepEqual(w.killed, [[4242, 'SIGTERM']]);
  assert.match(r.lines[0], /Stopped the Nicely bridge that was running by hand \(process 4242\)/);
});

test('install never stops a process that is not a jotmail bridge', async () => {
  // Port held by another program: nothing changes at all.
  let w = world({ holder: { kind: 'other', pid: 777, cmd: 'python3 -m http.server' } });
  let r = await auto.install(w.opts);
  assert.equal(r.code, 1);
  assert.match(r.lines[0], /used by another program, not Nicely\. Nothing was changed/);
  assert.equal(fs.existsSync(w.plist), false);
  assert.deepEqual(w.killed, []);
  assert.deepEqual(w.sub(), []);
  // Answers like jotmail, but the process is not bridge/server.js: left alone.
  w = world({ holder: { kind: 'jotmail', pid: 778, cmd: 'python3 imposter.py' } });
  r = await auto.install(w.opts);
  assert.equal(r.code, 1);
  assert.deepEqual(w.killed, []);
  assert.match(r.lines.join('\n'), /not safe to stop it from here/);
  // Its own process is never stopped either.
  w = world({ holder: { kind: 'jotmail', pid: 1, cmd: 'node bridge/server.js' } });
  r = await auto.install(w.opts);
  assert.deepEqual(w.killed, []);
});

test('install falls back to launchctl load -w when bootstrap keeps failing', async () => {
  const w = world({ bootstrapFails: 2 });
  const r = await auto.install(w.opts);
  assert.equal(r.code, 0, r.lines.join('\n'));
  assert.ok(w.sub().includes(`load -w ${w.plist}`));
});

test('uninstall unloads and removes the plist; status says it in plain words', async () => {
  const w = world();
  await auto.install(w.opts);
  let s = await auto.status(w.opts);
  assert.match(s.lines.join('\n'), /Auto-start: on\. The bridge starts by itself when you log in\.\nBridge: running on port 47931 \(not paired yet\)\./);
  const r = await auto.uninstall(w.opts);
  assert.equal(r.code, 0);
  assert.equal(fs.existsSync(w.plist), false);
  assert.ok(w.sub().includes('bootout gui/501/com.jotmail.bridge'));
  assert.match(r.lines[0], /Auto-start is off/);
  s = await auto.status(w.opts);
  assert.match(s.lines.join('\n'), /Auto-start: off\.\nBridge: not running on port 47931\.\nTo start it: node \/Users\/a\/jotmail\/bridge\/server\.js --install/);
  assert.match((await auto.uninstall(w.opts)).lines[0], /was not set up/);
});

test('--stop refuses while auto-start runs it (it would only start again)', async () => {
  const w = world();
  await auto.install(w.opts);
  const r = await auto.stopManual(w.opts);
  assert.equal(r.code, 1);
  assert.match(r.lines.join('\n'), /--uninstall/);
  assert.deepEqual(w.killed, []);
});

test('review fixes: real launchctl refused with a temp HOME; uninstall does not claim success when launchd keeps the agent', async () => {
  let w = world();
  w.deps.launchctl = '/bin/launchctl';
  let r = await auto.install(w.opts);
  assert.equal(r.code, 1);
  assert.match(r.lines[0], /Refusing to use the real launchctl/);
  assert.deepEqual(w.calls, [], 'nothing was run');
  assert.equal((await auto.uninstall(w.opts)).code, 1);
  assert.deepEqual(w.calls, []);
  // bootout that does not take: plist kept, honest words.
  w = world();
  await auto.install(w.opts);
  const run = w.deps.run;
  w.deps.run = async (cmd, args) => (args[0] === 'bootout' || args[0] === 'unload' ? { code: 5, stdout: '', stderr: 'no' } : run(cmd, args));
  r = await auto.uninstall(w.opts);
  assert.equal(r.code, 1);
  assert.match(r.lines[0], /did not stop the background bridge\. Nothing was removed/);
  assert.ok(fs.existsSync(w.plist));
});

test('review fix: test-only switches and a stray JOTMAIL_PORT never reach the plist', () => {
  const env = auto.plistEnv({ env: { JOTMAIL_FAKE_BACKEND: '1', JOTMAIL_FAKE_CONNECT: '1', JOTMAIL_PAIR_WINDOW_MS: '999999999', JOTMAIL_PORT: '47900' }, nodePath: '/n/node', port: 47823, defaultPort: 47823 });
  assert.deepEqual(Object.keys(env).sort(), ['JOTMAIL_LAUNCHD', 'PATH']);
});

// ---------- pairing window marker ----------

test('pair window marker: only a fresh 0600 plain file owned by this user opens pairing', () => {
  const dir = tmp('jotmail-pw-');
  const ms = 10 * 60 * 1000;
  assert.equal(cfgLib.pairWindowOpen(dir, ms), false);
  const { file: f, code } = cfgLib.openPairWindow(dir);
  assert.equal(fs.statSync(f).mode & 0o777, 0o600);
  assert.match(code, /^\d{6}$/);
  assert.ok(!fs.readFileSync(f, 'utf8').includes(code), 'only a hash of the code is stored');
  assert.equal(cfgLib.codeMatches(cfgLib.pairWindow(dir, ms), code), true);
  assert.equal(cfgLib.codeMatches(cfgLib.pairWindow(dir, ms), code === '000000' ? '000001' : '000000'), false);
  assert.equal(cfgLib.pairWindowOpen(dir, ms), true);
  assert.equal(cfgLib.pairWindowOpen(dir, ms, Date.now() + ms + 1000), false, 'expires after 10 minutes');
  fs.chmodSync(f, 0o644);
  assert.equal(cfgLib.pairWindowOpen(dir, ms), false, 'readable by others: refused');
  fs.rmSync(f);
  fs.symlinkSync('/etc/hosts', f);
  assert.equal(cfgLib.pairWindowOpen(dir, ms), false, 'a link: refused');
  fs.rmSync(f);
  cfgLib.openPairWindow(dir);
  const old = new Date(Date.now() - ms - 5000);
  fs.utimesSync(f, old, old);
  assert.equal(cfgLib.pairWindowOpen(dir, ms), false, 'old file: refused');
  // Round 10: a marker from an older CLI (no code hash) opens nothing.
  fs.rmSync(f);
  fs.writeFileSync(f, JSON.stringify({ at: new Date().toISOString() }) + '\n', { mode: 0o600 });
  assert.equal(cfgLib.pairWindowOpen(dir, ms), false, 'no code hash: refused');
});

function req(port, { method = 'GET', p = '/health', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, method, path: p, headers: { Host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      let d = '';
      res.on('data', (c) => (d += c));
      res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(d || 'null') }));
    });
    r.on('error', reject);
    if (body !== undefined) r.write(JSON.stringify(body));
    r.end();
  });
}
const post = { Origin: EXT, 'Content-Type': 'application/json', 'X-Jotmail': '1' };

test('bridge: /pair is closed after the start window, opens with the marker and its code; refusals carry no command', async () => {
  // Round 10: the marker window needs its code and closes after one pair;
  // no `command` strings in answers (was: installCommand, pairWindowCommand).
  const dir = tmp('jotmail-pwb-');
  const home = safeHome();
  const b = createBridge({ port: 0, configDir: dir, env: { PATH: '' }, home, log: () => {}, backends: { fake }, pairWindowMs: 0 });
  const port = await b.listen();
  try {
    await new Promise((r) => setTimeout(r, 5));
    let h = await req(port);
    assert.equal(h.json.firstPairOpen, false);
    assert.equal(h.json.pairingOpen, undefined, 'not told to callers without a token');
    assert.equal(h.json.installCommand, undefined);
    assert.equal(h.json.pairWindowCommand, undefined);
    let r = await req(port, { method: 'POST', p: '/pair', headers: post, body: {} });
    assert.equal(r.status, 403);
    assert.equal(r.json.error.code, 'PAIR_WINDOW_CLOSED');
    assert.equal(r.json.error.command, undefined);
    assert.doesNotMatch(r.json.error.message + r.json.error.fix, /Ctrl\+C|—/);
    let w = cfgLib.openPairWindow(dir);
    r = await req(port, { method: 'POST', p: '/pair', headers: post, body: {} });
    assert.equal(r.json.error.code, 'CODE_REQUIRED');
    r = await req(port, { method: 'POST', p: '/pair', headers: post, body: { code: w.code } });
    assert.equal(r.status, 200);
    const token = r.json.token;
    assert.equal(fs.existsSync(path.join(dir, 'pair-open')), false, 'one window, one pair');
    h = await req(port, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(h.json.pairingOpen, false);
    assert.equal(h.json.autoStart, false);
    assert.equal(h.json.background, false);
    // A second profile (same origin) also only with a fresh marker and code.
    r = await req(port, { method: 'POST', p: '/pair', headers: post, body: { code: w.code } });
    assert.equal(r.status, 403);
    assert.equal(r.json.error.code, 'PAIR_WINDOW_CLOSED');
    w = cfgLib.openPairWindow(dir);
    assert.equal((await req(port, { headers: { Authorization: `Bearer ${token}` } })).json.pairingOpen, true);
    r = await req(port, { method: 'POST', p: '/pair', headers: post, body: { code: w.code } });
    assert.equal(r.status, 200);
    assert.equal(cfgLib.load(dir).tokens.length, 2);
    // autoStart reflects the plist in this HOME (read only).
    fs.mkdirSync(path.join(home, 'Library', 'LaunchAgents'), { recursive: true });
    fs.writeFileSync(path.join(home, 'Library', 'LaunchAgents', 'com.jotmail.bridge.plist'), '<plist/>');
    h = await req(port, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(h.json.autoStart, true);
    assert.equal((await req(port)).json.autoStart, undefined, 'not told without a token');
  } finally {
    await b.close();
  }
});

// ---------- the real CLI, with a fake launchctl ----------

function cli(args, env, timeout = 40000) {
  return new Promise((resolve) => {
    execFile(process.execPath, [SERVER, ...args], { env, timeout }, (err, stdout, stderr) => resolve({ code: err ? err.code : 0, out: String(stdout), err: String(stderr) }));
  });
}

test('CLI round trip with a fake launchctl: a hand-started bridge is replaced by the background one; status, smart start, pair window, restart, uninstall', { timeout: 120000 }, async () => {
  const PORT = 47933;
  const home = safeHome();
  const configDir = path.join(home, '.config', 'jotmail');
  const launchd = tmp('jotmail-launchd-');
  fs.chmodSync(FAKE_LAUNCHCTL, 0o755);
  const env = { PATH: process.env.PATH, HOME: home, JOTMAIL_CONFIG_DIR: configDir, JOTMAIL_PORT: String(PORT), JOTMAIL_LAUNCHCTL: FAKE_LAUNCHCTL, FAKE_LAUNCHD_DIR: launchd, JOTMAIL_FAKE_BACKEND: '1' };
  // A bridge started by hand, like an old Terminal window.
  const manual = spawn(process.execPath, [SERVER], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let mlog = '';
  manual.stdout.on('data', (d) => (mlog += d));
  for (let i = 0; i < 100 && !/listening on/.test(mlog); i++) await new Promise((r) => setTimeout(r, 50));
  assert.match(mlog, /run this once instead, and it starts by itself at every login: node .*--install/);
  const manualExit = new Promise((r) => manual.once('exit', r));
  try {
    // Smart start: a second hand start says one is running and how to stop it.
    let r = await cli([], env);
    assert.equal(r.code, 0);
    assert.match(r.out, /already running on port 47933, started in another Terminal window/);
    assert.match(r.out, /--stop/);

    r = await cli(['--install'], env);
    assert.equal(r.code, 0, r.out + r.err);
    assert.match(r.out, /Stopped the Nicely bridge that was running by hand/);
    assert.match(r.out, /running in the background/);
    await manualExit;
    const plist = path.join(home, 'Library', 'LaunchAgents', 'com.jotmail.bridge.plist');
    assert.ok(fs.existsSync(plist));
    const state = JSON.parse(fs.readFileSync(path.join(launchd, 'state.json'), 'utf8'));
    // Round 10: background and autoStart need the token; pair first (first-time window).
    const tok = (await req(PORT, { method: 'POST', p: '/pair', headers: post, body: {} })).json.token;
    const h = await req(PORT, { headers: { Authorization: `Bearer ${tok}` } });
    assert.equal(h.json.name, 'jotmail-bridge');
    assert.equal(h.json.background, true, 'the running bridge was started from the plist');
    assert.equal(h.json.autoStart, true);

    r = await cli(['--status'], env);
    assert.equal(r.code, 0);
    assert.match(r.out, /Auto-start: on/);
    assert.match(r.out, /Bridge: running on port 47933/);

    r = await cli([], env);
    assert.equal(r.code, 0);
    assert.match(r.out, /already running in the background \(auto-start is on\)\. Nothing to do\./);

    r = await cli(['--stop'], env);
    assert.equal(r.code, 1);
    assert.match(r.out, /--uninstall/);

    r = await cli(['--pair-window'], env);
    assert.equal(r.code, 0, r.out + r.err);
    assert.match(r.out, /Pairing is open for 10 minutes/);
    assert.match(r.out, /Code: \d{3} \d{3}/);
    assert.equal(fs.statSync(path.join(configDir, 'pair-open')).mode & 0o777, 0o600);
    assert.ok(!fs.readFileSync(path.join(configDir, 'pair-open'), 'utf8').includes(r.out.match(/Code: (\d{3}) (\d{3})/).slice(1).join('')), 'the code itself is not stored');

    // Idempotent: install again restarts it with a new process.
    r = await cli(['--install'], env);
    assert.equal(r.code, 0, r.out + r.err);
    const state2 = JSON.parse(fs.readFileSync(path.join(launchd, 'state.json'), 'utf8'));
    assert.notEqual(state2.pid, state.pid);

    r = await cli(['--restart'], env);
    assert.equal(r.code, 0, r.out + r.err);
    assert.match(r.out, /Restarted the Nicely bridge in the background/);

    r = await cli(['--uninstall'], env);
    assert.equal(r.code, 0, r.out + r.err);
    assert.match(r.out, /Auto-start is off/);
    assert.equal(fs.existsSync(plist), false);
    await assert.rejects(req(PORT), 'nothing answers any more');
    // Review fix: --pair-window only says "open" when the bridge confirms it.
    r = await cli(['--pair-window'], env);
    assert.equal(r.code, 1);
    assert.match(r.out, /No Nicely bridge answers on port 47933/);
    assert.doesNotMatch(r.out, /Pairing is open/);
    // The log has only metadata lines and the startup words.
    const logText = fs.readFileSync(path.join(configDir, 'bridge.log'), 'utf8');
    assert.match(logText, /listening on/);
    const calls = fs.readFileSync(path.join(launchd, 'calls.jsonl'), 'utf8');
    assert.match(calls, /"bootstrap","gui\/\d+"/);
  } finally {
    try {
      manual.kill();
    } catch {}
    try {
      const s = JSON.parse(fs.readFileSync(path.join(launchd, 'state.json'), 'utf8'));
      process.kill(s.pid, 'SIGTERM');
    } catch {}
  }
});

// ---------- sign-off picker logic (extension/lib/signoff-pick.js) ----------
const SO = require('../extension/lib/signoff-pick.js');

test('sign-off picker: compose, parse, and the first name from Gmail\'s account label', () => {
  assert.deepEqual(SO.CLOSINGS, ['Best,', 'Thanks,', 'Best regards,', 'Kind regards,', 'Warm regards,', 'Cheers,']);
  assert.equal(SO.compose('Best,', 'Alex'), 'Best,\nAlex');
  assert.equal(SO.compose('', 'Alex'), 'Alex', 'None plus a name: just the name');
  assert.equal(SO.compose('Cheers,', ''), 'Cheers,');
  assert.equal(SO.compose('', '  '), '');
  assert.equal(SO.compose('  Talk   soon, ', ' Alex  Kim '), 'Talk soon,\nAlex Kim');
  assert.deepEqual(SO.parse('Best regards,\nAlex'), { closing: 'Best regards,', name: 'Alex', kind: 'chip' });
  assert.deepEqual(SO.parse('best, Alex'), { closing: 'Best,', name: 'Alex', kind: 'chip' });
  assert.deepEqual(SO.parse('Talk soon,\nAlex'), { closing: 'Talk soon,', name: 'Alex', kind: 'other' });
  assert.deepEqual(SO.parse(''), { closing: '', name: '', kind: 'none' });
  assert.equal(SO.firstNameFromAccountLabel('Google Account: Alex Kim  \n(alex@example.com)'), 'Alex');
  assert.equal(SO.firstNameFromAccountLabel('Google Account: Alex Kim (alex@example.com)'), 'Alex');
  assert.equal(SO.firstNameFromAccountLabel('Google 帐号：李雷\n(li@example.com)'), '李雷');
  assert.equal(SO.firstNameFromAccountLabel('Google Account: alex.kim@example.com'), '', 'never from the address');
  assert.equal(SO.firstNameFromAccountLabel('Google Account: \n(alex@example.com)'), '');
  assert.equal(SO.firstNameFromAccountLabel(''), '');
});

test('no personal name is hardcoded in code, tests, fixtures or docs', () => {
  const root = path.resolve(__dirname, '..');
  const files = [];
  const walk = (d) => {
    for (const f of fs.readdirSync(d, { withFileTypes: true })) {
      if (['node_modules', '.git', 'screenshots', 'dist'].includes(f.name)) continue;
      const p = path.join(d, f.name);
      if (f.isDirectory()) walk(p);
      else if (/\.(js|mjs|html|json|md|plist)$/.test(f.name)) files.push(p);
    }
  };
  walk(root);
  const hits = files.filter((f) => f !== __filename && /\bJoy\b/i.test(fs.readFileSync(f, 'utf8')));
  assert.deepEqual(hits.map((f) => path.relative(root, f)), []);
});
