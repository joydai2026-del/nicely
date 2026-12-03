'use strict';
// Bridge proof: before the extension sends its token or any email text, it
// sends a random nonce and the bridge answers with an HMAC over it. Only a
// program that knows the stored token hash can answer, so a fake server on
// the port cannot.
//
// Everything is derived from H = sha256 hex of the pairing token, which is
// what config.json already stores. So profiles paired before this change
// work at once, and the token itself is never stored or used as a key.
//   kid   = first 32 hex of sha256("nicely-kid-v1:" + H)       (which token)
//   key   = HMAC-SHA256(key = H, "nicely-proof-key-v1")         (proof key)
//   proof = hex HMAC-SHA256(key, "nicely-proof-v1:" + port + ":" + nonce)
// The port is in the proof so a relay on another port cannot reuse the real
// bridge's answer. extension/lib/bridge-trust.js computes the same values.

const crypto = require('node:crypto');

const NONCE_RE = /^[0-9a-f]{32,64}$/;
const KID_RE = /^[0-9a-f]{32}$/;

const kidFromHash = (h) => crypto.createHash('sha256').update('nicely-kid-v1:' + h).digest('hex').slice(0, 32);
const keyFromHash = (h) => crypto.createHmac('sha256', h).update('nicely-proof-key-v1').digest();

function proofFromHash(h, port, nonce) {
  return crypto.createHmac('sha256', keyFromHash(h)).update(`nicely-proof-v1:${port}:${nonce}`).digest('hex');
}

// hashes: the stored token hashes (lower-case hex). Returns the proof for the
// one whose kid matches, or null. Bad input gives null.
function proofFor(hashes, kid, nonce, port) {
  if (typeof kid !== 'string' || typeof nonce !== 'string' || !KID_RE.test(kid) || !NONCE_RE.test(nonce)) return null;
  let found = null;
  for (const h of hashes) if (kidFromHash(h) === kid) found = h;
  return found ? proofFromHash(found, port, nonce) : null;
}

module.exports = { kidFromHash, keyFromHash, proofFromHash, proofFor, NONCE_RE, KID_RE };
