#!/usr/bin/env node
'use strict';
// Test stand-in for /bin/launchctl. It never talks to launchd. It acts like
// a tiny launchd for ONE agent: "bootstrap" reads the plist (with plutil,
// read only) and starts its ProgramArguments in the background with its
// EnvironmentVariables and log file; "bootout" stops it; "print" says
// whether it runs. State lives in $FAKE_LAUNCHD_DIR. Every call is appended
// to $FAKE_LAUNCHD_DIR/calls.jsonl.
//
// Used by test/round8.test.js through JOTMAIL_LAUNCHCTL.

const fs = require('node:fs');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');

const dir = process.env.FAKE_LAUNCHD_DIR;
if (!dir) {
  console.error('FAKE_LAUNCHD_DIR is not set');
  process.exit(64);
}
const args = process.argv.slice(2);
fs.appendFileSync(path.join(dir, 'calls.jsonl'), JSON.stringify(args) + '\n');
const stateFile = path.join(dir, 'state.json');
const read = () => {
  try {
    return JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  } catch {
    return null;
  }
};
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

function start(plist) {
  const j = JSON.parse(execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', plist], { encoding: 'utf8' }));
  const out = fs.openSync(j.StandardOutPath, 'a');
  const child = spawn(j.ProgramArguments[0], j.ProgramArguments.slice(1), {
    env: { HOME: process.env.HOME, ...(j.EnvironmentVariables || {}) },
    detached: true,
    stdio: ['ignore', out, out],
  });
  child.unref();
  fs.writeFileSync(stateFile, JSON.stringify({ pid: child.pid, plist }));
}

function stop() {
  const s = read();
  if (s && alive(s.pid)) {
    process.kill(s.pid, 'SIGTERM');
    const t = Date.now();
    while (alive(s.pid) && Date.now() - t < 5000) execFileSync('/bin/sleep', ['0.05']);
  }
  fs.rmSync(stateFile, { force: true });
}

const [cmd] = args;
const s = read();
if (cmd === 'print') process.exit(s && alive(s.pid) ? 0 : 113);
if (cmd === 'enable') process.exit(0);
if (cmd === 'bootout' || cmd === 'unload') {
  if (!s) process.exit(3);
  stop();
  process.exit(0);
}
if (cmd === 'bootstrap' || cmd === 'load') {
  const plist = args[args.length - 1];
  if (process.env.FAKE_LAUNCHD_FAIL_BOOTSTRAP === '1' && cmd === 'bootstrap') {
    console.error('Bootstrap failed: 5: Input/output error');
    process.exit(5);
  }
  if (s && alive(s.pid)) {
    console.error('Bootstrap failed: 37: Operation already in progress');
    process.exit(37);
  }
  start(plist);
  process.exit(0);
}
if (cmd === 'kickstart') {
  if (!s) process.exit(113);
  if (!process.argv.includes('-k')) process.exit(0); // like the real one: no restart of a running job without -k
  stop();
  start(s.plist);
  process.exit(0);
}
console.error('fake launchctl: unknown command ' + cmd);
process.exit(64);
