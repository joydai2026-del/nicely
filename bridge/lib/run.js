'use strict';
// Run a CLI as a child process. No shell, args as an array, prompt on stdin.
// Killed on timeout or when the caller aborts (client disconnect).

const childProcess = require('node:child_process');

const MAX_OUT = 1024 * 1024;

class RunError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.code = code;
    Object.assign(this, extra);
  }
}

// doneWhen(stdout): optional. When it returns true the answer is complete:
// resolve at once and stop the child, instead of waiting for it to exit by
// itself (measured 2026-12-03: codex takes about 1.4 s to exit after its last event).
function runChild({ bin, args, input, cwd, env, timeoutMs = 120000, signal, spawnImpl = childProcess.spawn, doneWhen }) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(new RunError('ABORTED', 'Request was cancelled.'));
    let child;
    try {
      // detached: the child leads its own process group, so a kill also reaches
      // grandchildren (for example a node wrapper that starts a native binary).
      child = spawnImpl(bin, args, { cwd, env, shell: false, detached: true, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    } catch (e) {
      return reject(new RunError('SPAWN_FAILED', `Could not start ${bin}: ${e.code || e.message}`));
    }
    let stdout = '';
    let stderr = '';
    let done = false;
    let killTimer = null;

    const kill = () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const sig = (s) => {
        try {
          if (child.pid) process.kill(-child.pid, s); // whole group
          else child.kill(s);
        } catch {
          try {
            child.kill(s);
          } catch {}
        }
      };
      sig('SIGTERM');
      killTimer = setTimeout(() => sig('SIGKILL'), 2000);
      if (killTimer.unref) killTimer.unref();
    };

    const finish = (err, val) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      if (err) {
        kill();
        reject(err);
      } else {
        if (val && val.early) kill();
        resolve(val);
      }
    };

    const timer = setTimeout(() => finish(new RunError('TIMEOUT', `Timed out after ${Math.round(timeoutMs / 1000)} s.`)), timeoutMs);
    const onAbort = () => finish(new RunError('ABORTED', 'Request was cancelled.'));
    if (signal) signal.addEventListener('abort', onAbort);

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => {
      stdout += d;
      if (stdout.length > MAX_OUT) finish(new RunError('OUTPUT_TOO_LARGE', 'Model output was too large.'));
      else if (doneWhen && doneWhen(stdout)) finish(null, { stdout, stderr, code: 0, early: true });
    });
    child.stderr.on('data', (d) => {
      if (stderr.length < 64 * 1024) stderr += d;
    });
    child.on('error', (e) => finish(new RunError('SPAWN_FAILED', `Could not start ${bin}: ${e.code || e.message}`)));
    child.on('close', (code, sig) => {
      clearTimeout(killTimer); // it has exited: no later SIGKILL to a process group that is gone
      if (code === 0) finish(null, { stdout, stderr, code });
      else finish(new RunError('BACKEND_FAILED', `Exited with code ${code}${sig ? ` (${sig})` : ''}.`, { stdout, stderr, exit: code }));
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input || '');
  });
}

module.exports = { runChild, RunError };
