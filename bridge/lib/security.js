'use strict';
// Request gatekeeping. Pure functions so they are easy to test.

const { EXT_ORIGIN_RE, tokenMatches } = require('./config');

// DNS rebinding guard: the Host header must name the loopback address and
// our port exactly.
function hostAllowed(host, port) {
  if (typeof host !== 'string') return false;
  const h = host.trim().toLowerCase();
  return h === `127.0.0.1:${port}` || h === `localhost:${port}`;
}

// Only a chrome-extension:// origin is accepted. A GET with no Origin is
// allowed only for /health (so `curl` works for troubleshooting). Every web
// origin, "null", and a missing Origin on POST are rejected.
function originAllowed(origin, method, pathname) {
  if (origin === undefined || origin === '') {
    // /style and the model lists still need the token (checked later).
    return method === 'GET' && ['/health', '/style', '/openrouter/models', '/ollama/models'].includes(pathname);
  }
  return EXT_ORIGIN_RE.test(origin);
}

function bearer(req) {
  const h = req.headers['authorization'];
  if (typeof h !== 'string') return '';
  const m = h.match(/^Bearer\s+(\S+)$/);
  return m ? m[1] : '';
}

// For paired endpoints: origin must be the pinned one and the token must match.
function authorized(cfg, origin, token) {
  if (!cfg || !cfg.pairedOrigin) return { ok: false, code: 'NOT_PAIRED' };
  if (origin !== cfg.pairedOrigin) return { ok: false, code: 'WRONG_ORIGIN' };
  if (!tokenMatches(cfg, token)) return { ok: false, code: 'BAD_TOKEN' };
  return { ok: true };
}

// POSTs must be JSON and carry our custom header. Both force a CORS
// preflight for any caller without host permission, and we never answer
// preflights, so such callers cannot even send the request.
function postShapeAllowed(req) {
  const ct = String(req.headers['content-type'] || '').toLowerCase();
  if (req.method === 'DELETE') return req.headers['x-jotmail'] === '1';
  return ct.startsWith('application/json') && req.headers['x-jotmail'] === '1';
}

module.exports = { hostAllowed, originAllowed, bearer, authorized, postShapeAllowed };
