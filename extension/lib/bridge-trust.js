'use strict';
// Trust checks for the local bridge.
// Loaded by the service worker (importScripts) and by the unit tests (Node),
// so it uses only Web Crypto and plain JavaScript.
//
// 1. Bridge proof. Before the extension sends its token or any email text, it
//    sends a random nonce and the bridge must answer with an HMAC over it.
//    Everything is derived from H = sha256 hex of the token (what the bridge
//    already stores), so profiles paired before this change keep working.
//      kid   = first 32 hex of sha256("nicely-kid-v1:" + H)
//      key   = HMAC-SHA256(key = H, "nicely-proof-key-v1")
//      proof = hex HMAC-SHA256(key, "nicely-proof-v1:" + port + ":" + nonce)
//    bridge/lib/proof.js computes the same values.
// 2. Commands. The bridge sends only facts (bundled or not, absolute paths).
//    Commands are built here from fixed templates, after a strict path check.
//    A path that fails the check gives no command at all.
(() => {
  const enc = new TextEncoder();
  const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
  const subtle = () => globalThis.crypto.subtle;

  async function sha256Hex(text) {
    return hex(await subtle().digest('SHA-256', enc.encode(text)));
  }
  async function hmac(keyBytes, text) {
    const key = await subtle().importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    return subtle().sign('HMAC', key, enc.encode(text));
  }

  async function kidFor(token) {
    const h = await sha256Hex(String(token));
    return (await sha256Hex('nicely-kid-v1:' + h)).slice(0, 32);
  }
  async function proofFor(token, port, nonce) {
    const h = await sha256Hex(String(token));
    const key = await hmac(enc.encode(h), 'nicely-proof-key-v1');
    return hex(await hmac(new Uint8Array(key), `nicely-proof-v1:${port}:${nonce}`));
  }
  function newNonce() {
    const a = new Uint8Array(16);
    globalThis.crypto.getRandomValues(a);
    return hex(a);
  }
  // Same length, no early exit.
  function sameHex(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length || !/^[0-9a-f]+$/.test(a)) return false;
    let d = 0;
    for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
    return d === 0;
  }

  // ---------- commands ----------
  const SERVER_TAIL = '/bridge/server.js';
  const NODE_TAIL = '/runtime/node';
  // Absolute, only letters, digits, space, dot, dash, underscore, slash; no
  // empty, "." or ".." parts. No quotes, $, `, \, ;, newlines: nothing a
  // shell would read as anything but a path inside single quotes.
  function safePath(p) {
    if (typeof p !== 'string' || p.length > 400 || !/^\/[A-Za-z0-9 ._/-]+$/.test(p)) return false;
    return p.slice(1).split('/').every((part) => part !== '' && part !== '.' && part !== '..' && part.trim() === part);
  }
  // Facts from a proven /health -> { serverPath, nodePath, bundled } or null.
  function checkInstall(f) {
    if (!f || typeof f !== 'object') return null;
    const serverPath = f.serverPath;
    if (!safePath(serverPath) || !serverPath.endsWith(SERVER_TAIL)) return null;
    if (f.bundled === true) {
      const nodePath = serverPath.slice(0, -SERVER_TAIL.length) + NODE_TAIL;
      if (f.nodePath !== nodePath || !safePath(nodePath)) return null;
      return { serverPath, nodePath, bundled: true };
    }
    if (f.bundled !== false) return null;
    return { serverPath, nodePath: '', bundled: false };
  }
  const q = (p) => (/^[A-Za-z0-9_./-]+$/.test(p) ? p : `'${p}'`);
  // { start, install, status, pairWindow, restart, uninstall, reset } or null.
  // A port other than the default is added as --port, so the command fits
  // the port the extension uses.
  const DEFAULT_PORT = 47823;
  const portArg = (port) => (Number.isInteger(port) && port > 1024 && port < 65536 && port !== DEFAULT_PORT ? ` --port ${port}` : '');
  function commands(facts, port) {
    const c = checkInstall(facts);
    if (!c) return null;
    const base = `${c.bundled ? q(c.nodePath) : 'node'} ${q(c.serverPath)}${portArg(port)}`;
    return {
      start: base,
      install: `${base} --install`,
      status: `${base} --status`,
      pairWindow: `${base} --pair-window`,
      restart: `${base} --restart`,
      uninstall: `${base} --uninstall`,
      reset: `${base} --reset-pairing`,
    };
  }
  // The installer's fixed place, for when no bridge was ever proven in this
  // profile. A fixed template, not anything a server sent.
  const INSTALLER_BASE = '"$HOME/Library/Application Support/Nicely/runtime/node" "$HOME/Library/Application Support/Nicely/bridge/server.js"';
  const installerCommand = (flag, port) => `${INSTALLER_BASE}${portArg(port)} ${flag}`;

  // Older versions stored the bridge's own install command string. Keep only
  // the paths in it, and only when they pass the same check.
  function factsFromOldCommand(cmd) {
    if (typeof cmd !== 'string' || cmd.length > 900) return null;
    const part = '("([^"\\\\$`]+)"|([A-Za-z0-9_./-]+))';
    const m = cmd.match(new RegExp(`^(node|${part}) ${part} --install$`));
    if (!m) return null;
    const node = m[1] === 'node' ? '' : m[3] || m[4];
    const server = m[6] || m[7];
    return checkInstall(node ? { bundled: true, nodePath: node, serverPath: server } : { bundled: false, serverPath: server });
  }

  const api = { kidFor, proofFor, newNonce, sameHex, sha256Hex, safePath, checkInstall, commands, factsFromOldCommand, INSTALLER_BASE, installerCommand };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else globalThis.nicelyTrust = api;
})();
