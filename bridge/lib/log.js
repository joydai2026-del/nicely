'use strict';
// Logging. Only metadata: time, event, backend, durations, sizes, error codes.
// Never pass notes, email text, prompts, or model output here.

const ALLOWED = new Set(['event', 'method', 'path', 'status', 'backend', 'model', 'ms', 'inBytes', 'outChars', 'code', 'queue', 'port', 'reason', 'exit', 'signal', 'examples']);

function makeLogger(stream = process.stderr, { silent = false } = {}) {
  return function log(fields) {
    if (silent) return;
    const safe = { t: new Date().toISOString() };
    for (const [k, v] of Object.entries(fields || {})) {
      if (!ALLOWED.has(k)) continue;
      if (typeof v === 'string') safe[k] = v.slice(0, 120);
      else if (typeof v === 'number' || typeof v === 'boolean' || v === null) safe[k] = v;
    }
    stream.write(JSON.stringify(safe) + '\n');
  };
}

module.exports = { makeLogger, ALLOWED };
