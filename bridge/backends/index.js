'use strict';
// Backend adapters behind one interface:
//   { id, label, local, defaultModel,
//     check(ctx) -> Promise<{ ok, detail }>,
//     generate({ prompt, model, signal, timeoutMs }, ctx) -> Promise<string> }
// `prompt` is the object from buildPrompt(): { system, user }.

const ollama = require('./ollama');
const claude = require('./claude');
const codex = require('./codex');
const fake = require('./fake');
const openrouter = require('./openrouter');

function makeBackends(env = process.env) {
  const list = [ollama, claude, codex, openrouter];
  if (env.JOTMAIL_FAKE_BACKEND === '1') list.push(fake);
  return Object.fromEntries(list.map((b) => [b.id, b]));
}

// Model names go on a command line as one argv element, so keep them to a
// safe character set and never let them look like a flag.
function validModel(m) {
  return typeof m === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:\/\[\]-]{0,99}$/.test(m);
}

module.exports = { makeBackends, validModel };
