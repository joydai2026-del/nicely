'use strict';
// One-time auto-start for macOS: a per-user LaunchAgent that starts the
// bridge at login and keeps it running.
//
//   --install     write ~/Library/LaunchAgents/com.jotmail.bridge.plist,
//                 stop any other jotmail bridge on the port, load the agent,
//                 wait for /health
//   --uninstall   unload the agent and remove its plist
//   --status      plain words: is auto-start on, is the bridge answering
//   --stop        stop a jotmail bridge that was started by hand
//   --restart     restart the background bridge (or a hand-started one)
//
// Every outside effect goes through `deps` (launchctl runner, health probe,
// kill, sleep, paths), so tests run with a temp HOME and a fake launchctl.
// Only a process that answers /health as "jotmail-bridge" AND whose command
// line runs bridge/server.js is ever stopped.

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const childProcess = require('node:child_process');

const LABEL = 'com.jotmail.bridge';
const PRODUCT = 'Nicely'; // product name in messages; rename here
// Settings the bridge reads from the environment that should survive into
// the background process when they were set at install time.
// Test-only switches (fake backend, pairing window length) are never copied
// into the plist, and the port comes only from the install's own port.
const PASS_ENV = ['JOTMAIL_CONFIG_DIR', 'JOTMAIL_OLLAMA_URL', 'JOTMAIL_TIMEOUT_MS'];

function agentPaths(home) {
  const agentsDir = path.join(home, 'Library', 'LaunchAgents');
  return { agentsDir, plist: path.join(agentsDir, `${LABEL}.plist`) };
}

function xmlEscape(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

// Characters XML 1.0 cannot hold at all. A path with one is refused.
const BAD_XML = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/;

function buildPlist({ nodePath, serverPath, logPath, env = {} }) {
  for (const [k, v] of [['node', nodePath], ['server', serverPath], ['log', logPath]]) {
    if (typeof v !== 'string' || !path.isAbsolute(v)) throw new Error(`${k} path must be absolute`);
    if (BAD_XML.test(v) || /[\r\n]/.test(v)) throw new Error(`${k} path has characters that cannot be used`);
  }
  const s = (v) => `<string>${xmlEscape(v)}</string>`;
  const envLines = Object.entries(env)
    .filter(([k, v]) => /^[A-Z_][A-Z0-9_]*$/.test(k) && typeof v === 'string' && !BAD_XML.test(v))
    .map(([k, v]) => `    <key>${xmlEscape(k)}</key>\n    ${s(v)}`);
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<!-- Written by the Nicely bridge (node bridge/server.js --install). Remove with --uninstall. -->',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  ${s(LABEL)}`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    `    ${s(nodePath)}`,
    `    ${s(serverPath)}`,
    '  </array>',
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    ...envLines,
    '  </dict>',
    '  <key>RunAtLoad</key>',
    '  <true/>',
    '  <key>KeepAlive</key>',
    '  <true/>',
    '  <key>StandardOutPath</key>',
    `  ${s(logPath)}`,
    '  <key>StandardErrorPath</key>',
    `  ${s(logPath)}`,
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

// A stable node path: the `node` on PATH when it is the same program as the
// one running now (a symlink such as /opt/homebrew/bin/node survives
// upgrades), else this process's own binary.
function stableNodePath(env = process.env, execPath = process.execPath) {
  let real;
  try {
    real = fs.realpathSync(execPath);
  } catch {
    return execPath;
  }
  for (const d of String(env.PATH || '').split(path.delimiter)) {
    if (!d || !path.isAbsolute(d)) continue;
    const p = path.join(d, 'node');
    try {
      if (fs.realpathSync(p) === real) return p;
    } catch {}
  }
  return execPath;
}

function plistEnv({ env, nodePath, port, defaultPort, bundled = false }) {
  const out = { JOTMAIL_LAUNCHD: '1' };
  const sys = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'];
  // A private (bundled) node goes last here. Note: when the bridge starts the
  // Claude or Codex command, paths.js childEnv puts the running node's folder
  // first, so a CLI with "#!/usr/bin/env node" runs on the bundled Node 22.
  const dirs = bundled ? [...sys, path.dirname(nodePath)] : [path.dirname(nodePath), ...sys];
  out.PATH = [...new Set(dirs)].join(':');
  for (const k of PASS_ENV) if (typeof env[k] === 'string' && env[k]) out[k] = env[k];
  if (port && port !== defaultPort) out.JOTMAIL_PORT = String(port);
  return out;
}

// ---------- default outside effects ----------

function runCmd(cmd, args, { timeoutMs = 10000 } = {}) {
  return new Promise((resolve) => {
    childProcess.execFile(cmd, args, { timeout: timeoutMs, shell: false, maxBuffer: 256 * 1024 }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

// GET /health?quick=1 on 127.0.0.1 (no model checks, so it answers at once;
// an older bridge ignores `quick` and may take a few seconds, hence the
// long timeout). -> { up, jotmail, data }
async function probeHealth(port, { fetchImpl = globalThis.fetch, timeoutMs = 8000, query = '' } = {}) {
  try {
    const res = await fetchImpl(`http://127.0.0.1:${port}/health?quick=1${query ? `&${query}` : ''}`, { signal: AbortSignal.timeout(timeoutMs), cache: 'no-store' });
    let data = null;
    try {
      data = await res.json();
    } catch {}
    return { up: true, jotmail: !!(data && data.name === 'jotmail-bridge'), data };
  } catch {
    return { up: false, jotmail: false, data: null };
  }
}

function makeDeps(over = {}) {
  const env = over.env || process.env;
  return {
    env,
    home: env.HOME || os.homedir(),
    uid: typeof process.getuid === 'function' ? process.getuid() : 0,
    launchctl: env.JOTMAIL_LAUNCHCTL || '/bin/launchctl',
    lsof: '/usr/sbin/lsof',
    ps: '/bin/ps',
    run: runCmd,
    probe: (port) => probeHealth(port),
    kill: (pid, sig) => process.kill(pid, sig),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    selfPid: process.pid,
    ...over,
  };
}

// ---------- finding and stopping a hand-started bridge ----------

function looksLikeBridgeCommand(cmd) {
  return /(^|[\s/])node(\s|$)/.test(String(cmd)) && /bridge\/server\.js(\s|$)/.test(String(cmd));
}

async function listenerPid(port, d) {
  const r = await d.run(d.lsof, ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t']);
  const pids = r.stdout.split(/\s+/).filter((x) => /^\d+$/.test(x)).map(Number);
  return pids.length === 1 ? pids[0] : null;
}

// -> { stopped: bool, reason: 'none'|'other'|'nopid'|'notbridge'|'self'|'stuck', pid }
async function stopBridgeOnPort(port, d) {
  const h = await d.probe(port);
  if (!h.up) return { stopped: false, reason: 'none' };
  if (!h.jotmail) return { stopped: false, reason: 'other' };
  const pid = await listenerPid(port, d);
  if (!pid) return { stopped: false, reason: 'nopid' };
  if (pid === d.selfPid) return { stopped: false, reason: 'self', pid };
  const cmd = (await d.run(d.ps, ['-o', 'command=', '-p', String(pid)])).stdout.trim();
  if (!looksLikeBridgeCommand(cmd)) return { stopped: false, reason: 'notbridge', pid };
  try {
    d.kill(pid, 'SIGTERM');
  } catch {
    return { stopped: false, reason: 'nopid', pid };
  }
  for (let i = 0; i < 40; i++) {
    await d.sleep(125);
    if (!(await d.probe(port)).up) return { stopped: true, reason: '', pid };
  }
  return { stopped: false, reason: 'stuck', pid };
}

// ---------- launchctl ----------

const target = (d) => `gui/${d.uid}/${LABEL}`;

async function isLoaded(d) {
  return (await d.run(d.launchctl, ['print', target(d)])).code === 0;
}

async function unload(d, plist) {
  if (!(await isLoaded(d))) return;
  const r = await d.run(d.launchctl, ['bootout', target(d)]);
  if (r.code !== 0 && plist) await d.run(d.launchctl, ['unload', plist]); // older macOS
  for (let i = 0; i < 40 && (await isLoaded(d)); i++) await d.sleep(125);
}

async function load(d, plist) {
  await d.run(d.launchctl, ['enable', target(d)]);
  let r = await d.run(d.launchctl, ['bootstrap', `gui/${d.uid}`, plist]);
  if (r.code !== 0) {
    await d.sleep(1000); // a just-unloaded agent can take a moment to go away
    r = await d.run(d.launchctl, ['bootstrap', `gui/${d.uid}`, plist]);
  }
  if (r.code !== 0) r = await d.run(d.launchctl, ['load', '-w', plist]); // older macOS
  // macOS can hold a freshly loaded job as "pended" and not start it. Ask for a start now.
  if (r.code === 0) await d.run(d.launchctl, ['kickstart', target(d)]).catch(() => {});
  return r;
}

async function waitHealthy(port, d, ms = 15000) {
  const end = Date.now() + ms;
  for (let i = 0; i < 400; i++) {
    const h = await d.probe(port);
    if (h.jotmail) return h;
    if (Date.now() >= end) break;
    await d.sleep(250);
  }
  return null;
}

// Tests must never reach the real launchd: the real launchctl is refused
// when HOME is not this user's real home folder.
function realDomainGuard(d) {
  let real = '';
  try {
    real = os.userInfo().homedir;
  } catch {}
  if (d.launchctl === '/bin/launchctl' && real && path.resolve(d.home) !== path.resolve(real)) {
    return { code: 1, lines: ['Refusing to use the real launchctl with a HOME that is not your own (test setup?). Nothing was changed.'] };
  }
  return null;
}

// ---------- commands ----------

// nodeCmd: "node", or the quoted path of the bundled node (installer).
function cmdLine(serverPath, flag, nodeCmd = 'node') {
  const q = /^[A-Za-z0-9_./-]+$/.test(serverPath) ? serverPath : `"${serverPath.replace(/(["\\$`])/g, '\\$1')}"`;
  return `${nodeCmd || 'node'} ${q}${flag ? ' ' + flag : ''}`;
}

// -> { code, lines }
async function install(opts) {
  const d = makeDeps(opts.deps);
  const guard = realDomainGuard(d);
  if (guard) return guard;
  const { port, serverPath, configDir, defaultPort } = opts;
  const lines = [];
  const { agentsDir, plist } = agentPaths(d.home);
  const logPath = path.join(configDir, 'bridge.log');
  const nodePath = opts.nodePath || stableNodePath(d.env);

  // Something that is not jotmail holds the port: change nothing.
  const first = await d.probe(port);
  if (first.up && !first.jotmail) {
    return { code: 1, lines: [`Port ${port} is used by another program, not ${PRODUCT}. Nothing was changed.`, `Close that program, or pick another port: ${cmdLine(serverPath, `--install --port ${port + 1}`, opts.nodeCmd)}`, `(then set the same port in ${PRODUCT} Options > Advanced).`] };
  }

  let xml;
  try {
    xml = buildPlist({ nodePath, serverPath, logPath, env: plistEnv({ env: d.env, nodePath, port, defaultPort, bundled: !!opts.bundled }) });
  } catch (e) {
    return { code: 1, lines: [`Could not set up auto-start: ${e.message}.`] };
  }
  fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(configDir, 0o700);
  } catch {}
  fs.mkdirSync(agentsDir, { recursive: true });
  const tmp = `${plist}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, xml, { mode: 0o644 });
  fs.renameSync(tmp, plist);

  // Stop the old background one (if any), then any hand-started one.
  await unload(d, plist);
  const stop = await stopBridgeOnPort(port, d);
  if (stop.stopped) lines.push(`Stopped the ${PRODUCT} bridge that was running by hand (process ${stop.pid}).`);
  else if (stop.reason === 'other' || stop.reason === 'notbridge' || stop.reason === 'stuck' || stop.reason === 'nopid') {
    return { code: 1, lines: [...lines, `Port ${port} is still held by another program, and it is not safe to stop it from here.`, 'If a Terminal window is running the bridge, press Ctrl+C there, then run this command again.', `Auto-start is set up but not running yet: ${plist}`] };
  }

  const r = await load(d, plist);
  if (r.code !== 0) {
    return { code: 1, lines: [...lines, 'macOS did not accept the auto-start file.', `launchctl said: ${(r.stderr || r.stdout).trim().slice(0, 200) || 'no message'}`, `You can still start it by hand: ${cmdLine(serverPath, '', opts.nodeCmd)}`] };
  }
  const h = await waitHealthy(port, d);
  if (!h) {
    return { code: 1, lines: [...lines, `Auto-start is set up, but the bridge did not answer on port ${port} within 15 seconds.`, `Look at the log: ${logPath}`, `Check later with: ${cmdLine(serverPath, '--status', opts.nodeCmd)}`] };
  }
  lines.push(`Done. The ${PRODUCT} bridge is running in the background and starts by itself when you log in.`);
  lines.push('You can close this Terminal window.');
  if (h.data && !h.data.paired) lines.push(`Next: in Chrome, open ${PRODUCT} Options and click Pair within 10 minutes.`);
  lines.push(`To turn auto-start off later: ${cmdLine(serverPath, '--uninstall', opts.nodeCmd)}`);
  return { code: 0, lines };
}

async function uninstall(opts) {
  const d = makeDeps(opts.deps);
  const guard = realDomainGuard(d);
  if (guard) return guard;
  const { plist } = agentPaths(d.home);
  const had = fs.existsSync(plist);
  await unload(d, plist);
  // Only claim it stopped when launchd no longer has it.
  if (await isLoaded(d)) {
    return { code: 1, lines: ['macOS did not stop the background bridge. Nothing was removed.', `Try again in a moment, or log out and back in, then run: ${cmdLine(opts.serverPath, '--uninstall', opts.nodeCmd)}`] };
  }
  if (had) fs.rmSync(plist, { force: true });
  const lines = [had ? 'Auto-start is off. The background bridge is stopped and will not start at login.' : 'Auto-start was not set up. Nothing to remove.'];
  const h = await d.probe(opts.port);
  if (h.jotmail) lines.push(`A ${PRODUCT} bridge is still running on port ${opts.port} (started by hand). To stop it: ${cmdLine(opts.serverPath, '--stop', opts.nodeCmd)}`);
  lines.push(`To start the bridge again: ${cmdLine(opts.serverPath, '--install', opts.nodeCmd)} (once) or ${cmdLine(opts.serverPath, '', opts.nodeCmd)} (by hand).`);
  return { code: 0, lines };
}

async function status(opts) {
  const d = makeDeps(opts.deps);
  const { plist } = agentPaths(d.home);
  const installed = fs.existsSync(plist);
  const loaded = installed && (await isLoaded(d));
  const h = await d.probe(opts.port);
  const lines = [];
  if (installed) lines.push(loaded ? 'Auto-start: on. The bridge starts by itself when you log in.' : 'Auto-start: set up, but not loaded right now.');
  else lines.push('Auto-start: off.');
  if (h.jotmail) {
    const p = h.data && h.data.paired ? 'paired with Chrome' : 'not paired yet';
    lines.push(`Bridge: running on port ${opts.port} (${p}).`);
  } else if (h.up) lines.push(`Bridge: not running. Port ${opts.port} is used by another program.`);
  else lines.push(`Bridge: not running on port ${opts.port}.`);
  if (!h.jotmail) lines.push(installed ? `To start it again: ${cmdLine(opts.serverPath, '--install', opts.nodeCmd)}  (log: ${path.join(opts.configDir, 'bridge.log')})` : `To start it: ${cmdLine(opts.serverPath, '--install', opts.nodeCmd)}  (once, then it starts at login)`);
  return { code: h.jotmail ? 0 : 1, lines, installed, loaded, running: h.jotmail };
}

// Stop a hand-started bridge. A background one would only start again.
async function stopManual(opts) {
  const d = makeDeps(opts.deps);
  const { plist } = agentPaths(d.home);
  if (fs.existsSync(plist) && (await isLoaded(d))) {
    return { code: 1, lines: ['The bridge runs in the background with auto-start, so stopping it here would only start it again.', `To turn auto-start off: ${cmdLine(opts.serverPath, '--uninstall', opts.nodeCmd)}`] };
  }
  const r = await stopBridgeOnPort(opts.port, d);
  if (r.stopped) return { code: 0, lines: [`Stopped the ${PRODUCT} bridge on port ${opts.port}.`] };
  if (r.reason === 'none') return { code: 0, lines: [`No ${PRODUCT} bridge is running on port ${opts.port}.`] };
  if (r.reason === 'other' || r.reason === 'notbridge') return { code: 1, lines: [`Port ${opts.port} is used by another program, not ${PRODUCT}. It was left alone.`] };
  return { code: 1, lines: ['Could not stop it from here. If a Terminal window is running the bridge, press Ctrl+C there.'] };
}

// Background bridge: ask launchd to restart it. -> null when not installed.
async function restartAgent(opts) {
  const d = makeDeps(opts.deps);
  const { plist } = agentPaths(d.home);
  if (!fs.existsSync(plist)) return null;
  if (!(await isLoaded(d))) return install(opts);
  const r = await d.run(d.launchctl, ['kickstart', '-k', target(d)]);
  if (r.code !== 0) return install(opts);
  await d.sleep(300);
  const h = await waitHealthy(opts.port, d);
  return h ? { code: 0, lines: [`Restarted the ${PRODUCT} bridge in the background.`] } : { code: 1, lines: [`Restarted, but the bridge did not answer on port ${opts.port}. Log: ${path.join(opts.configDir, 'bridge.log')}`] };
}

function installedSync(home) {
  try {
    return fs.statSync(agentPaths(home).plist).isFile();
  } catch {
    return false;
  }
}

module.exports = { LABEL, PRODUCT, agentPaths, xmlEscape, buildPlist, stableNodePath, plistEnv, probeHealth, makeDeps, looksLikeBridgeCommand, stopBridgeOnPort, install, uninstall, status, stopManual, restartAgent, installedSync, cmdLine };
