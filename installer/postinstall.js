'use strict';
// Nicely Bridge installer, second half. Runs with the package's own Node, as
// the person installing (never as root).
//
//   1. Copy the bridge and the Node runtime into
//      ~/Library/Application Support/Nicely (a staging folder first).
//   2. Swap the new files in by renaming. A running old bridge keeps its open
//      files, so nothing breaks halfway. The old files go to the Trash.
//   3. Run `<node> bridge/server.js --install`: the LaunchAgent now points at
//      this private node and this folder, starts the bridge, waits for /health.
//
// Settings, pairing and the Keychain key (~/.config/jotmail) are not touched.
// Nothing is ever deleted: old versions go to the Trash, or stay in a hidden
// ".previous-*" folder if the Trash cannot be reached.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

// Files and folders this installer owns inside the install folder.
const ITEMS = ['bridge', 'runtime', 'Uninstall Nicely Bridge.command', 'README.txt', 'LICENSE', 'VERSION'];
const ARCHS = ['arm64', 'x64'];

function say(line) {
  process.stdout.write(`Nicely Bridge: ${line}\n`);
}

function fail(line) {
  process.stderr.write(`Nicely Bridge: ${line}\n`);
  return 1;
}

// The home folder of the person installing. HOME first (tests use a temp
// HOME), else the account's own record.
function homeDir(env) {
  const h = env.HOME || os.userInfo().homedir;
  if (!h || !path.isAbsolute(h)) return '';
  try {
    const st = fs.statSync(h);
    if (!st.isDirectory() || st.uid !== process.getuid()) return '';
  } catch {
    return '';
  }
  return h;
}

// A reinstall keeps a custom port or folder set by an earlier --install
// (they live in the auto-start file, not in the Installer's environment).
const KEEP = ['JOTMAIL_PORT', 'JOTMAIL_CONFIG_DIR', 'JOTMAIL_OLLAMA_URL', 'JOTMAIL_TIMEOUT_MS'];
function keptSettings(home) {
  try {
    const plist = path.join(home, 'Library', 'LaunchAgents', 'com.jotmail.bridge.plist');
    const j = JSON.parse(spawnSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', plist], { encoding: 'utf8', timeout: 10000 }).stdout || '{}');
    const e = (j && j.EnvironmentVariables) || {};
    return Object.fromEntries(KEEP.filter((k) => typeof e[k] === 'string' && e[k]).map((k) => [k, e[k]]));
  } catch {
    return {};
  }
}

function installDir(home) {
  return path.join(home, 'Library', 'Application Support', 'Nicely');
}

function stamp(now = new Date()) {
  return now.toISOString().replace(/[-:]/g, '').replace(/\..*$/, '');
}

// -> exit code
function main(argv = process.argv.slice(2), env = process.env, here = __dirname) {
  const arch = argv[0];
  if (!ARCHS.includes(arch)) return fail(`unknown chip "${String(arch).slice(0, 20)}".`);
  if (typeof process.getuid === 'function' && process.getuid() === 0) {
    return fail('this package installs for one person only. Open it again and choose "Install for me only".');
  }
  // Outside the macOS Installer (a developer or a test running this file by
  // hand) this must never touch the real home folder. The Installer sets
  // INSTALL_PKG_SESSION_ID; anything else needs a HOME that is not the real one.
  if (!env.INSTALL_PKG_SESSION_ID) {
    let real = '';
    try {
      real = fs.realpathSync(os.userInfo().homedir);
    } catch {}
    let given = '';
    try {
      given = env.HOME ? fs.realpathSync(env.HOME) : '';
    } catch {}
    if (!given || given === real) {
      return fail('Not run by the macOS Installer, so nothing was changed. To test, set HOME to a temp folder.');
    }
  }
  const home = homeDir(env);
  if (!home) return fail('could not find your home folder.');
  const payload = path.join(here, 'payload');
  const srcNode = path.join(payload, 'runtime', `node-${arch}`);
  if (!fs.existsSync(path.join(payload, 'bridge', 'server.js')) || !fs.existsSync(srcNode)) return fail('the package is incomplete. Download it again.');

  const dest = installDir(home);
  try {
    if (fs.lstatSync(dest).isSymbolicLink()) return fail(`${dest} is a link, not a folder. Nothing was changed.`);
  } catch {}
  fs.mkdirSync(dest, { recursive: true, mode: 0o755 });

  // 1. Stage.
  const stage = fs.mkdtempSync(path.join(dest, '.incoming-'));
  // Skip AppleDouble "._*" files: the build machine's file metadata can end up
  // in the package as such files; they are not part of the bridge.
  fs.cpSync(path.join(payload, 'bridge'), path.join(stage, 'bridge'), { recursive: true, filter: (src) => !path.basename(src).startsWith('._') });
  fs.mkdirSync(path.join(stage, 'runtime'));
  fs.copyFileSync(srcNode, path.join(stage, 'runtime', 'node'));
  fs.chmodSync(path.join(stage, 'runtime', 'node'), 0o755);
  for (const f of ['Uninstall Nicely Bridge.command', 'README.txt', 'LICENSE', 'VERSION']) {
    const from = path.join(payload, f);
    if (fs.existsSync(from)) fs.copyFileSync(from, path.join(stage, f));
  }
  fs.chmodSync(path.join(stage, 'Uninstall Nicely Bridge.command'), 0o755);

  // The staged copy must start before anything is swapped.
  const smoke = spawnSync(path.join(stage, 'runtime', 'node'), [path.join(stage, 'bridge', 'server.js'), '--help'], { encoding: 'utf8', timeout: 30000 });
  if (smoke.status !== 0) {
    return fail(`the new bridge did not start (${(smoke.stderr || smoke.error || '').toString().trim().slice(0, 200)}). Your old version was left in place. Staged files: ${stage}`);
  }

  // 2. Swap by renaming.
  const old = fs.mkdtempSync(path.join(dest, `.previous-${stamp()}-`));
  for (const name of ITEMS) {
    const cur = path.join(dest, name);
    if (fs.existsSync(cur)) fs.renameSync(cur, path.join(old, name));
    const fresh = path.join(stage, name);
    if (fs.existsSync(fresh)) fs.renameSync(fresh, cur);
  }
  fs.rmdirSync(stage); // empty now (not recursive)
  if (!fs.readdirSync(old).length) fs.rmdirSync(old); // first install: nothing was there
  else {
    const trash = env.NICELY_TRASH_CMD || '/usr/bin/trash';
    const t = fs.existsSync(trash) ? spawnSync(trash, [old], { encoding: 'utf8', timeout: 30000 }) : { status: 1 };
    if (t.status === 0) say('the previous version was moved to the Trash.');
    else say(`the previous version was kept in ${old} (the Trash could not be reached).`);
  }

  // 3. Auto-start with the installed paths.
  say(`installed in ${dest}.`);
  const node = path.join(dest, 'runtime', 'node');
  const r = spawnSync(node, [path.join(dest, 'bridge', 'server.js'), '--install'], { env: { ...keptSettings(home), ...env }, encoding: 'utf8', timeout: 90000 });
  for (const l of String(r.stdout || '').split('\n')) if (l.trim()) say(l);
  for (const l of String(r.stderr || '').split('\n')) if (l.trim()) say(l);
  if (r.status !== 0) return fail('the bridge is installed, but auto-start did not finish. Open Nicely settings in Chrome for the next step.');
  return 0;
}

if (require.main === module) process.exitCode = main();

module.exports = { main, homeDir, installDir, keptSettings, ITEMS };
