'use strict';
// Find CLI binaries without relying on the interactive shell PATH.

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

function isExecutable(p) {
  try {
    const st = fs.statSync(p);
    if (!st.isFile()) return false;
    fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

// Order: explicit override, PATH, then common install folders.
function resolveBinary(name, opts = {}) {
  const all = resolveAll(name, opts);
  return all.length ? all[0] : null;
}

function resolveAll(name, { override, env = process.env, home = os.homedir(), extraDirs = [] } = {}) {
  if (override) return isExecutable(override) ? [override] : [];
  const dirs = [];
  for (const d of String(env.PATH || '').split(path.delimiter)) if (d) dirs.push(d);
  dirs.push(...extraDirs, path.join(home, '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin', path.join(home, '.npm-global', 'bin'));
  const seen = new Set();
  const found = [];
  for (const d of dirs) {
    if (seen.has(d)) continue;
    seen.add(d);
    const p = path.join(d, name);
    if (isExecutable(p)) found.push(p);
  }
  return found;
}

// "codex-cli 0.162.1" -> [0,162,1]
function parseVersion(text) {
  const m = String(text || '').match(/(\d+)\.(\d+)\.(\d+)/);
  return m ? m.slice(1).map(Number) : null;
}

function compareVersions(a, b) {
  for (let i = 0; i < 3; i++) if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) - (b[i] || 0);
  return 0;
}

// The child gets a small, known environment. This keeps settings from a
// parent tool (for example a host app's proxy variables) from leaking into
// the CLI, and keeps the CLI's own login working. PATH includes the folder
// of the binary so script-based CLIs (node shebang) can find node.
function childEnv(binPath, env = process.env, home = os.homedir()) {
  const keep = ['HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'TMPDIR', 'SHELL', 'TERM', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'XDG_CONFIG_HOME'];
  const out = {};
  for (const k of keep) if (env[k]) out[k] = env[k];
  if (!out.HOME) out.HOME = home;
  if (!out.LANG) out.LANG = 'en_US.UTF-8';
  const pathDirs = [];
  if (binPath) {
    pathDirs.push(path.dirname(binPath));
    try {
      pathDirs.push(path.dirname(fs.realpathSync(binPath)));
    } catch {}
  }
  pathDirs.push(path.dirname(process.execPath), path.join(home, '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin');
  out.PATH = [...new Set(pathDirs)].join(path.delimiter);
  out.NO_COLOR = '1';
  return out;
}

module.exports = { resolveBinary, resolveAll, isExecutable, childEnv, parseVersion, compareVersions };
