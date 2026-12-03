'use strict';
// Round 9, part A: the one-file installer.
//   - build helpers (Node version pick, SHASUMS check, distribution XML,
//     PackageInfo auth patch)
//   - the package's postinstall run for real against a temp HOME, a fake
//     launchctl and port 47941: install, upgrade in place, uninstall.
// Never touches the real launchd, ~/Library, ~/.config/jotmail or port 47823.
//
//   node --test test/installer.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { execFileSync, execFile } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const FAKE_LAUNCHCTL = path.join(__dirname, 'fixtures', 'fake-launchctl.js');
const FAKE_TRASH = path.join(__dirname, 'fixtures', 'fake-trash.js');
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const lib = import(path.join(ROOT, 'scripts', 'build-installer.mjs'));

test('build: picks the newest Node 22 LTS from index.json', async () => {
  const { pickLts } = await lib;
  const index = [
    { version: 'v25.1.0', lts: false },
    { version: 'v24.9.0', lts: 'Krypton' },
    { version: 'v22.23.5', lts: 'Jod' },
    { version: 'v22.23.4', lts: 'Jod' },
  ];
  assert.equal(pickLts(index, 22), 'v22.23.5');
  assert.throws(() => pickLts([{ version: 'v22.0.0', lts: false }], 22), /No Node 22 LTS/);
});

test('build: the SHA-256 comes from exactly one SHASUMS256.txt line; a wrong file is refused', async () => {
  const { shaFor, sha256, tarballName } = await lib;
  const a = 'a'.repeat(64);
  const b = 'b'.repeat(64);
  const sums = `${a}  node-v22.1.0-darwin-arm64.tar.gz\n${b}  node-v22.1.0-darwin-arm64.tar.xz\n`;
  assert.equal(shaFor(sums, tarballName('v22.1.0', 'arm64')), a);
  assert.throws(() => shaFor(sums, 'node-v22.1.0-darwin-x64.tar.gz'), /0 lines/);
  assert.throws(() => shaFor(sums + `${b}  node-v22.1.0-darwin-arm64.tar.gz\n`, 'node-v22.1.0-darwin-arm64.tar.gz'), /2 lines/);
  assert.equal(sha256(Buffer.from('abc')), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});

test('build: distribution allows only "Install for me only"; PackageInfo asks for no admin password', async () => {
  const { distributionXml, patchAuth } = await lib;
  const x = distributionXml({ version: '0.1.0', archs: ['arm64', 'x64'], componentFile: 'nicely-bridge.pkg' });
  assert.match(x, /<domains enable_anywhere="false" enable_currentUserHome="true" enable_localSystem="false"\/>/);
  assert.match(x, /hostArchitectures="arm64,x86_64"/);
  assert.match(x, /require-scripts="true"/);
  assert.match(x, />#nicely-bridge\.pkg<\/pkg-ref>/);
  assert.throws(() => distributionXml({ version: '1"', archs: ['arm64'], componentFile: 'x' }), /bad version/);
  const info = '<pkg-info overwrite-permissions="true" identifier="com.nicely.bridge" auth="root"><scripts/></pkg-info>';
  assert.match(patchAuth(info), /auth="none"/);
  assert.doesNotMatch(patchAuth(info), /auth="root"/);
  assert.throws(() => patchAuth('<pkg-info auth="none"/>'), /expected one/);
});

test('build: no em dashes in the installer texts', () => {
  for (const f of ['installer/README.txt', 'installer/resources/welcome.html', 'installer/resources/conclusion.html', 'installer/Uninstall Nicely Bridge.command', 'installer/postinstall', 'installer/postinstall.js']) {
    assert.doesNotMatch(fs.readFileSync(path.join(ROOT, f), 'utf8'), /—/, f);
  }
});

// ---------- postinstall, for real, in a temp HOME ----------

// The package's scripts folder, laid out like the build does it, with this
// machine's node standing in for the downloaded one.
function scriptsDir() {
  const s = tmp('nicely-scripts-');
  const payload = path.join(s, 'payload');
  fs.mkdirSync(path.join(payload, 'runtime'), { recursive: true });
  fs.cpSync(path.join(ROOT, 'bridge'), path.join(payload, 'bridge'), { recursive: true });
  // An AppleDouble leftover, as pkgbuild can add one: it must not be installed.
  fs.writeFileSync(path.join(payload, 'bridge', '._server.js'), 'x');
  for (const a of ['arm64', 'x64']) fs.symlinkSync(process.execPath, path.join(payload, 'runtime', `node-${a}`));
  for (const f of ['Uninstall Nicely Bridge.command', 'README.txt']) fs.copyFileSync(path.join(ROOT, 'installer', f), path.join(payload, f));
  fs.copyFileSync(path.join(ROOT, 'LICENSE'), path.join(payload, 'LICENSE'));
  fs.writeFileSync(path.join(payload, 'VERSION'), '0.1.0\n');
  fs.copyFileSync(path.join(ROOT, 'installer', 'postinstall'), path.join(s, 'postinstall'));
  fs.chmodSync(path.join(s, 'postinstall'), 0o755);
  fs.copyFileSync(path.join(ROOT, 'installer', 'postinstall.js'), path.join(s, 'postinstall.js'));
  return s;
}

function runFile(file, args, env, input) {
  return new Promise((resolve) => {
    const c = execFile(file, args, { env, timeout: 120000 }, (err, stdout, stderr) => resolve({ code: err ? err.code : 0, out: String(stdout), err: String(stderr) }));
    if (input !== undefined) c.stdin.end(input);
  });
}

function health(port, token) {
  return new Promise((resolve) => {
    const headers = { Host: `127.0.0.1:${port}` };
    if (token) headers.Authorization = `Bearer ${token}`;
    const r = http.get({ host: '127.0.0.1', port, path: '/health', headers }, (res) => {
      let b = '';
      res.on('data', (d) => (b += d));
      res.on('end', () => resolve(JSON.parse(b)));
    });
    r.on('error', () => resolve(null));
  });
}

// First-time pairing (fresh config in the temp HOME), for the paired /health.
function pairToken(port) {
  return new Promise((resolve) => {
    const r = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/pair', headers: { Host: `127.0.0.1:${port}`, Origin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop', 'Content-Type': 'application/json', 'X-Jotmail': '1' } }, (res) => {
      let b = '';
      res.on('data', (d) => (b += d));
      res.on('end', () => resolve(JSON.parse(b).token));
    });
    r.on('error', () => resolve(null));
    r.end('{}');
  });
}

test('postinstall: installs into ~/Library/Application Support/Nicely with its own node, auto-start points there; upgrade keeps settings; uninstall moves the folder to the Trash', { timeout: 240000 }, async () => {
  const PORT = 47941;
  const home = fs.realpathSync(tmp('nicely-home-')); // /var is a link to /private/var
  assert.notEqual(home, os.homedir());
  const launchd = tmp('nicely-launchd-');
  const trash = tmp('nicely-trash-');
  fs.chmodSync(FAKE_LAUNCHCTL, 0o755);
  fs.chmodSync(FAKE_TRASH, 0o755);
  const env = { PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin:/usr/sbin:/sbin`, HOME: home, JOTMAIL_PORT: String(PORT), JOTMAIL_LAUNCHCTL: FAKE_LAUNCHCTL, FAKE_LAUNCHD_DIR: launchd, NICELY_TRASH_CMD: FAKE_TRASH, FAKE_TRASH_DIR: trash, JOTMAIL_QUIET: '1' };
  const dest = path.join(home, 'Library', 'Application Support', 'Nicely');
  const node = path.join(dest, 'runtime', 'node');
  const server = path.join(dest, 'bridge', 'server.js');
  try {
    // 1. First install.
    const s1 = scriptsDir();
    const r1 = await runFile(path.join(s1, 'postinstall'), [], env);
    assert.equal(r1.code, 0, r1.out + r1.err);
    assert.match(r1.out, /Done\. The Nicely bridge is running in the background/);
    assert.ok(fs.statSync(node).isFile() && !fs.lstatSync(node).isSymbolicLink(), 'a real copy of node');
    assert.ok(fs.existsSync(server));
    assert.equal(fs.existsSync(path.join(dest, 'bridge', '._server.js')), false, 'no AppleDouble leftovers');
    assert.ok(fs.statSync(path.join(dest, 'Uninstall Nicely Bridge.command')).mode & 0o100, 'uninstaller is executable');
    const plist = path.join(home, 'Library', 'LaunchAgents', 'com.jotmail.bridge.plist');
    const j = JSON.parse(execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', plist], { encoding: 'utf8' }));
    assert.deepEqual(j.ProgramArguments, [node, server], 'auto-start uses the installed node and path, not the repo');
    assert.equal(j.EnvironmentVariables.JOTMAIL_PORT, String(PORT));
    assert.ok(j.EnvironmentVariables.PATH.endsWith(':' + path.dirname(node)), 'private node is last on PATH');
    // Round 10: paths only for a paired caller, as facts (no command strings).
    assert.equal((await health(PORT)).serverPath, undefined, 'no paths without a token');
    const h = await health(PORT, await pairToken(PORT));
    assert.equal(h.name, 'jotmail-bridge');
    assert.equal(h.bundled, true);
    assert.equal(h.serverPath, server);
    assert.equal(h.nodePath, node);
    assert.equal(h.installCommand, undefined);
    assert.equal(h.extHash, '', 'no extension folder next to an installed bridge');

    // 2. Upgrade in place: settings and pairing kept, old files to the Trash.
    const cfg = path.join(home, '.config', 'jotmail', 'config.json');
    fs.writeFileSync(cfg, JSON.stringify({ pairedOrigin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop', tokenHashes: [] }));
    const s2 = scriptsDir();
    fs.writeFileSync(path.join(s2, 'payload', 'VERSION'), '0.1.1\n');
    // The Installer's environment has no JOTMAIL_PORT: the custom port is kept from the auto-start file.
    const { JOTMAIL_PORT, ...envNoPort } = env;
    const r2 = await runFile(path.join(s2, 'postinstall'), [], envNoPort);
    assert.equal(r2.code, 0, r2.out + r2.err);
    assert.match(r2.out, /previous version was moved to the Trash/);
    assert.equal(fs.readFileSync(path.join(dest, 'VERSION'), 'utf8'), '0.1.1\n');
    assert.match(fs.readFileSync(cfg, 'utf8'), /pairedOrigin/, 'config kept');
    const trashed = fs.readdirSync(trash);
    assert.equal(trashed.length, 1);
    assert.match(trashed[0], /\.previous-/);
    assert.ok(fs.existsSync(path.join(trash, trashed[0], 'bridge', 'server.js')));
    assert.deepEqual(fs.readdirSync(dest).filter((n) => n.startsWith('.')), [], 'no staging or previous folders left');
    assert.equal((await health(PORT)).name, 'jotmail-bridge', 'still on the custom port after the upgrade');
    assert.equal(JSON.parse(execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', plist], { encoding: 'utf8' })).EnvironmentVariables.JOTMAIL_PORT, String(PORT));

    // 3. Uninstall by "double-click" (stdin gives the Return).
    const r3 = await runFile('/bin/bash', [path.join(dest, 'Uninstall Nicely Bridge.command')], env, '\n');
    assert.equal(r3.code, 0, r3.out + r3.err);
    assert.match(r3.out, /Auto-start is off/);
    assert.match(r3.out, /Moved to the Trash/);
    assert.equal(fs.existsSync(dest), false);
    assert.equal(fs.existsSync(plist), false);
    assert.equal(await health(PORT), null, 'bridge stopped');
    assert.ok(fs.existsSync(cfg), 'settings kept after uninstall');
  } finally {
    try {
      const s = JSON.parse(fs.readFileSync(path.join(launchd, 'state.json'), 'utf8'));
      process.kill(s.pid, 'SIGTERM');
    } catch {}
  }
});

test('postinstall refuses a link in place of the install folder and a bad chip name', async () => {
  const home = tmp('nicely-home-');
  fs.mkdirSync(path.join(home, 'Library', 'Application Support'), { recursive: true });
  fs.symlinkSync(tmp('elsewhere-'), path.join(home, 'Library', 'Application Support', 'Nicely'));
  const s = scriptsDir();
  const env = { PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`, HOME: home, JOTMAIL_LAUNCHCTL: FAKE_LAUNCHCTL, FAKE_LAUNCHD_DIR: tmp('nicely-launchd-') };
  const r = await runFile(process.execPath, [path.join(s, 'postinstall.js'), 'arm64'], env);
  assert.equal(r.code, 1);
  assert.match(r.err, /is a link, not a folder\. Nothing was changed/);
  const r2 = await runFile(process.execPath, [path.join(s, 'postinstall.js'), 'ppc'], env);
  assert.equal(r2.code, 1);
  assert.match(r2.err, /unknown chip/);
});

test('uninstaller leaves a folder alone that is not a Nicely Bridge folder', async () => {
  const d = path.join(tmp('nicely-other-'), 'Nicely');
  fs.mkdirSync(d);
  fs.copyFileSync(path.join(ROOT, 'installer', 'Uninstall Nicely Bridge.command'), path.join(d, 'u.command'));
  const r = await runFile('/bin/bash', [path.join(d, 'u.command')], { PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`, HOME: tmp('nicely-home-'), NICELY_TRASH_CMD: FAKE_TRASH, FAKE_TRASH_DIR: tmp('nicely-trash-') }, '\n');
  assert.equal(r.code, 1);
  assert.match(r.out, /does not look like a Nicely Bridge folder\. Nothing was changed/);
  assert.ok(fs.existsSync(d));
});

test('bridge: commands name the bundled node only when it runs from ../runtime/node', () => {
  const { bundledNode } = require('../bridge/server.js');
  const d = tmp('nicely-b-');
  fs.mkdirSync(path.join(d, 'runtime'));
  fs.mkdirSync(path.join(d, 'bridge'));
  fs.symlinkSync(process.execPath, path.join(d, 'runtime', 'node'));
  assert.equal(bundledNode(process.execPath, path.join(d, 'bridge')), process.execPath);
  assert.equal(bundledNode(process.execPath, path.join(ROOT, 'bridge')), '', 'repo checkout: plain "node"');
});
