'use strict';
// Round 6: more than one Chrome profile (token list), and the sign-off.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { createBridge } = require('../bridge/server');
const cfgLib = require('../bridge/lib/config');
const fake = require('../bridge/backends/fake');
const { buildPrompt } = require('../bridge/lib/prompt');
const so = require('../bridge/lib/signoff');

const EXT = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';
const EXT2 = 'chrome-extension://ponmlkjihgfedcbaponmlkjihgfedcba';

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'jotmail-r6-'));

function req(port, { method = 'GET', path: p = '/health', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, method, path: p, headers: { Host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      let data = '';
      res.on('data', (d) => (data += d));
      res.on('end', () => {
        let json = null;
        try {
          json = JSON.parse(data);
        } catch {}
        resolve({ status: res.statusCode, json });
      });
    });
    r.on('error', reject);
    if (body !== undefined) r.write(JSON.stringify(body));
    r.end();
  });
}
const post = (extra = {}) => ({ Origin: EXT, 'Content-Type': 'application/json', 'X-Jotmail': '1', ...extra });

async function start(opts = {}, dir = tmpDir()) {
  const bridge = createBridge({ port: 0, configDir: dir, env: { PATH: '' }, log: () => {}, backends: { fake }, ...opts });
  const port = await bridge.listen();
  return { port, dir, close: () => bridge.close() };
}
const pairReq = (port, origin = EXT, body = {}) => req(port, { method: 'POST', path: '/pair', headers: post({ Origin: origin }), body });
// Round 10: every pair after the first needs --pair-window and its code.
const pairWithCode = (s, origin = EXT) => pairReq(s.port, origin, { code: cfgLib.openPairWindow(s.dir).code });
const draftReq = (port, token, body = { backend: 'fake', notes: 'hello' }, origin = EXT) =>
  req(port, { method: 'POST', path: '/draft', headers: post({ Origin: origin, Authorization: `Bearer ${token}` }), body });

// ---------- 4. more than one Chrome profile ----------

test('R6 pairing: a second profile of the same extension gets its own token; both work; others refused', async () => {
  const s = await start();
  try {
    const a = await pairReq(s.port);
    const b = await pairWithCode(s);
    assert.equal(a.status, 200);
    assert.equal(b.status, 200);
    assert.notEqual(a.json.token, b.json.token);
    assert.equal((await draftReq(s.port, a.json.token)).status, 200, 'first profile still works');
    assert.equal((await draftReq(s.port, b.json.token)).status, 200, 'second profile works');
    assert.equal((await draftReq(s.port, 'nope')).json.error.code, 'BAD_TOKEN');
    const other = await pairWithCode(s, EXT2);
    assert.equal(other.status, 409);
    assert.equal(other.json.error.code, 'PAIRED_TO_OTHER');
    assert.equal((await draftReq(s.port, a.json.token, undefined, EXT2)).json.error.code, 'WRONG_ORIGIN');
    const cfg = JSON.parse(fs.readFileSync(path.join(s.dir, 'config.json'), 'utf8'));
    assert.equal(cfg.tokens.length, 2);
    assert.equal(cfg.tokenHash, undefined);
    assert.ok(!JSON.stringify(cfg).includes(a.json.token) && !JSON.stringify(cfg).includes(b.json.token), 'only hashes stored');
    // health: each profile sees pairedToCaller with its own token
    const h = await req(s.port, { headers: { Authorization: `Bearer ${b.json.token}` } });
    assert.equal(h.json.pairedToCaller, true);
    cfgLib.closePairWindow(s.dir);
    // reset clears every token
    cfgLib.resetPairing(s.dir);
    assert.equal((await draftReq(s.port, a.json.token)).json.error.code, 'NOT_PAIRED');
    assert.equal((await draftReq(s.port, b.json.token)).json.error.code, 'NOT_PAIRED');
    assert.deepEqual(cfgLib.tokenList(cfgLib.load(s.dir)), []);
  } finally {
    await s.close();
  }
});

test('R6 pairing: after the first pair, the same extension gets PAIR_WINDOW_CLOSED with a plain fix and no command', async () => {
  // Round 10: was ALREADY_PAIRED with a `command` string. The bridge no
  // longer sends commands; the extension builds its own.
  const s = await start({ pairWindowMs: 150 });
  try {
    const a = await pairReq(s.port);
    assert.equal(a.status, 200);
    const b = await pairReq(s.port);
    assert.equal(b.status, 403);
    assert.equal(b.json.error.code, 'PAIR_WINDOW_CLOSED');
    assert.match(b.json.error.fix, /--pair-window/);
    assert.equal(b.json.error.command, undefined);
    assert.doesNotMatch(b.json.error.fix + b.json.error.message, /—|\/bridge\/server\.js|node /);
    assert.equal(cfgLib.tokenList(cfgLib.load(s.dir)).length, 1, 'no extra token');
    assert.equal((await draftReq(s.port, a.json.token)).status, 200);
  } finally {
    await s.close();
  }
});

test('R6 pairing: Pair again from a still-paired profile says already paired; when 8 are kept, a 9th is refused, never evicted', async () => {
  // Round 10 (H2): was "swap the old token" and "drop the oldest when full".
  const s = await start();
  try {
    const first = (await pairReq(s.port)).json.token;
    const again = await req(s.port, { method: 'POST', path: '/pair', headers: post({ Authorization: `Bearer ${first}` }), body: {} });
    assert.equal(again.status, 200);
    assert.equal(again.json.alreadyPaired, true);
    assert.equal(again.json.token, undefined, 'no new token');
    assert.equal(cfgLib.tokenList(cfgLib.load(s.dir)).length, 1);
    assert.equal((await draftReq(s.port, first)).status, 200, 'the token keeps working');
    const tokens = [first];
    for (let i = 0; i < cfgLib.MAX_TOKENS - 1; i++) tokens.push((await pairWithCode(s)).json.token);
    assert.equal(cfgLib.tokenList(cfgLib.load(s.dir)).length, cfgLib.MAX_TOKENS);
    const ninth = await pairWithCode(s);
    assert.equal(ninth.status, 409);
    assert.equal(ninth.json.error.code, 'PAIR_FULL');
    assert.match(ninth.json.error.fix, /--reset-pairing/);
    assert.equal(cfgLib.tokenList(cfgLib.load(s.dir)).length, cfgLib.MAX_TOKENS, 'nothing dropped');
    for (const t of tokens) assert.equal((await draftReq(s.port, t)).status, 200, 'every paired profile still works');
  } finally {
    await s.close();
  }
});

test('R6 pairing: an old single-token config keeps working and is migrated in place', async () => {
  const dir = tmpDir();
  const oldToken = crypto.randomBytes(32).toString('base64url');
  const oldHash = crypto.createHash('sha256').update(oldToken).digest('hex');
  fs.writeFileSync(
    path.join(dir, 'config.json'),
    JSON.stringify({ pairedOrigin: EXT, tokenHash: oldHash, pairedAt: '2026-12-01T10:00:00.000Z', models: { ollama: 'arete' }, paths: { claude: '/x/claude' } }),
    { mode: 0o600 }
  );
  // Reading the old format works before any migration.
  assert.equal(cfgLib.tokenMatches(cfgLib.load(dir), oldToken), true);
  const s = await start({}, dir);
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
    assert.equal(cfg.tokenHash, undefined, 'old field gone');
    assert.deepEqual(cfg.tokens, [{ hash: oldHash, at: '2026-12-01T10:00:00.000Z' }]);
    assert.equal(cfg.pairedOrigin, EXT);
    assert.deepEqual(cfg.models, { ollama: 'arete' }, 'other settings kept');
    assert.deepEqual(cfg.paths, { claude: '/x/claude' });
    assert.equal(fs.statSync(path.join(dir, 'config.json')).mode & 0o777, 0o600);
    assert.equal((await draftReq(s.port, oldToken)).status, 200, 'existing pairing survives');
    const second = await pairWithCode(s);
    assert.equal(second.status, 200);
    assert.equal((await draftReq(s.port, oldToken)).status, 200, 'still works after a second profile pairs');
    assert.equal((await draftReq(s.port, second.json.token)).status, 200);
  } finally {
    await s.close();
  }
  assert.equal(cfgLib.migrate(dir), false, 'migrating twice changes nothing');
  // An invalid old hash: reported, not silently kept.
  const bad = tmpDir();
  fs.writeFileSync(path.join(bad, 'config.json'), JSON.stringify({ pairedOrigin: EXT, tokenHash: 'xyz' }), { mode: 0o600 });
  assert.equal(cfgLib.migrate(bad), 'dropped');
  const upper = tmpDir();
  fs.writeFileSync(path.join(upper, 'config.json'), JSON.stringify({ pairedOrigin: EXT, tokenHash: oldHash.toUpperCase() }), { mode: 0o600 });
  assert.equal(cfgLib.migrate(upper), true);
  assert.equal(cfgLib.tokenMatches(cfgLib.load(upper), oldToken), true, 'upper-case hex still works');
});

test('R6 tokenMatches: compares against every stored hash, rejects junk', () => {
  const h = (t) => crypto.createHash('sha256').update(t).digest('hex');
  const cfg = { pairedOrigin: EXT, tokens: [{ hash: h('one') }, { hash: h('two') }, { hash: 'not-a-hash' }] };
  assert.equal(cfgLib.tokenMatches(cfg, 'one'), true);
  assert.equal(cfgLib.tokenMatches(cfg, 'two'), true);
  assert.equal(cfgLib.tokenMatches(cfg, 'three'), false);
  assert.equal(cfgLib.tokenMatches(cfg, ''), false);
  assert.equal(cfgLib.tokenMatches(cfg, undefined), false);
  assert.equal(cfgLib.tokenMatches({}, 'one'), false);
  assert.equal(cfgLib.tokenList(cfg).length, 2, 'a malformed hash is ignored');
});

// ---------- 2. sign-off ----------

test('R6 applySignoff: appended once, after a blank line; a lone closing is not doubled', () => {
  const S = 'Best,\nAlex';
  assert.equal(so.applySignoff('Hi Dana,\n\nThe deck is attached.', S), 'Hi Dana,\n\nThe deck is attached.\n\nBest,\nAlex');
  assert.equal(so.applySignoff('The deck is attached.\n\nBest,\nAlex', S), 'The deck is attached.\n\nBest,\nAlex', 'already there');
  assert.equal(so.applySignoff('The deck is attached.\n\nbest,   alex  ', S), 'The deck is attached.\n\nbest,   alex', 'case and spaces do not matter');
  assert.equal(so.applySignoff('The deck is attached.\n\nBest, Alex', S), 'The deck is attached.\n\nBest, Alex', 'one-line form counts as the same');
  assert.equal(so.applySignoff('The deck is attached.\n\nBest,', S), 'The deck is attached.\n\nBest,\nAlex', 'model wrote "Best," alone');
  assert.equal(so.applySignoff('The deck is attached.\nThanks!', S), 'The deck is attached.\n\nBest,\nAlex', 'a different lone closing is replaced');
  assert.equal(so.applySignoff('Thanks for the deck.', S), 'Thanks for the deck.\n\nBest,\nAlex', 'a real sentence is kept');
  assert.equal(so.applySignoff('The deck is attached.\n\nBest regards,\nAlex', S), 'The deck is attached.\n\nBest,\nAlex', 'a different two-line closing is replaced');
  assert.equal(so.applySignoff('Got it.\n\nSee you at 3.\nSam', S), 'Got it.\n\nSee you at 3.\nSam\n\nBest,\nAlex', 'a plain last line is never dropped');
  assert.equal(so.applySignoff('Thanks!', S), 'Thanks!\n\nBest,\nAlex', 'a one-line reply is kept');
  // Reviewer cases: real last lines are never dropped.
  assert.equal(so.applySignoff('Can we move it to Friday?\nThanks!\nSee you then', S), 'Can we move it to Friday?\nThanks!\nSee you then\n\nBest,\nAlex');
  assert.equal(so.applySignoff('Got the file.\nThanks, see you Friday', S), 'Got the file.\nThanks, see you Friday\n\nBest,\nAlex');
  assert.equal(so.applySignoff('Sounds good.\nCheers.\nTalk tomorrow morning', S), 'Sounds good.\nCheers.\nTalk tomorrow morning\n\nBest,\nAlex');
  assert.equal(so.applySignoff('Thanks for the deck.\n\nThanks, Alex', S), 'Thanks for the deck.\n\nBest,\nAlex', 'closing plus her own name is replaced');
  assert.equal(so.applySignoff('Say thanks to Sal', 'Al'), 'Say thanks to Sal\n\nAl', 'a sign-off inside a word does not count');
  assert.equal(so.applySignoff('Hello', ''), 'Hello', 'no sign-off set');
  assert.equal(so.applySignoff('Hello', '   \n  '), 'Hello');
  assert.equal(so.applySignoff('收到，谢谢。', '祝好，\n小乔'), '收到，谢谢。\n\n祝好，\n小乔');
});

test('R6 normalizeSignoff: trimmed, at most 4 lines and 200 characters', () => {
  assert.equal(so.normalizeSignoff('\n  Best,  \r\n  Alex  \n\n'), 'Best,\nAlex');
  assert.equal(so.normalizeSignoff('a\nb\nc\nd\ne'), 'a\nb\nc\nd');
  assert.equal(so.normalizeSignoff('x'.repeat(201)), '');
  assert.equal(so.normalizeSignoff(42), '');
});

test('R6 suggestSignoff: most common closing of her sent emails, at least twice', () => {
  const ex = (text) => ({ text });
  const list = [
    ex('Hi Sam,\n\nSounds good, see you then.\n\nBest,\nAlex'),
    ex('Thanks for the update.\n\nThanks,\nAlex'),
    ex('Got it, will do.\n\nbest,\n Alex'),
    ex('Quick question about the budget line for March.\n\nBest,\nAlex'),
    ex('Please call me at 555 0100 tomorrow.'),
  ];
  assert.equal(so.suggestSignoff(list), 'Best,\nAlex');
  assert.equal(so.suggestSignoff([ex('A long note here.\n\nBest, Alex'), ex('Another one.\nBest, Alex')]), 'Best, Alex');
  assert.equal(so.suggestSignoff([ex('Only once.\n\nBest,\nAlex')]), '', 'one email is not a habit');
  assert.equal(so.suggestSignoff([ex('See the doc.\n\nCall me: 555 0100'), ex('See the doc.\n\nCall me: 555 0100')]), '', 'a phone line is not a closing');
  assert.equal(so.suggestSignoff([]), '');
  assert.equal(so.suggestSignoff(null), '');
  assert.equal(so.closingOf('Thanks for coming.\nSam Example\nProgram Manager'), '', 'a signature block is not a closing');
});

test('R6 prompt: with a sign-off the model is told to write no closing line; the sign-off text is not sent', () => {
  const p = buildPrompt({ notes: 'deck attached', signoff: 'Best,\nAlexSECRETNAME' });
  assert.match(p.system, /Do not write a closing line/);
  assert.match(p.system, /sign-off is added after your text automatically/);
  assert.ok(!p.system.includes('AlexSECRETNAME') && !p.user.includes('AlexSECRETNAME'));
  const q = buildPrompt({ notes: 'deck attached' });
  assert.doesNotMatch(q.system, /Do not write a closing line/);
  assert.match(q.system, /A short closing word like "Thanks," is fine/);
});

test('R6 bridge: /draft appends the sign-off once; GET /style suggests one', async () => {
  const s = await start();
  try {
    const token = (await pairReq(s.port)).json.token;
    // fake output ends with "Best,\n[Your Name]" -> "[Your Name]" dropped, lone "Best," replaced
    let r = await draftReq(s.port, token, { backend: 'fake', notes: 'hello', signoff: 'Thanks,\nAlex' });
    assert.equal(r.status, 200);
    assert.match(r.json.text, /\n\nThanks,\nAlex$/);
    assert.doesNotMatch(r.json.text, /Best,/);
    r = await draftReq(s.port, token, { backend: 'fake', notes: 'hello', signoff: 'Best,\nAlex' });
    assert.equal((r.json.text.match(/Best,/g) || []).length, 1, 'not doubled: ' + JSON.stringify(r.json.text));
    assert.match(r.json.text, /\n\nBest,\nAlex$/);
    r = await draftReq(s.port, token, { backend: 'fake', notes: 'hello' });
    assert.doesNotMatch(r.json.text, /Alex/, 'no sign-off when none is set');
    r = await draftReq(s.port, token, { backend: 'fake', notes: 'hello', signoff: 'x'.repeat(500) });
    assert.doesNotMatch(r.json.text, /xxxxx/, 'an over-long sign-off is ignored');

    const auth = { Authorization: `Bearer ${token}` };
    for (const text of ['Sounds good, see you Monday.\n\nBest,\nAlex', 'I sent the file this morning.\n\nBest,\nAlex']) {
      const w = await req(s.port, { method: 'POST', path: '/style', headers: post(auth), body: { text } });
      assert.equal(w.json.stored, true);
    }
    const g = await req(s.port, { path: '/style', headers: auth });
    assert.equal(g.json.suggestedSignoff, 'Best,\nAlex');
  } finally {
    await s.close();
  }
});

// Round 7: warm-up of the local model through /health.
test('round7: ollama.warm posts a load-only request with keep_alive', async () => {
  const ollama = require('../bridge/backends/ollama');
  const calls = [];
  await ollama.warm('arete', { fetchImpl: async (url, init) => { calls.push({ url, body: JSON.parse(init.body) }); return { arrayBuffer: async () => new ArrayBuffer(0) }; } });
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /\/api\/generate$/);
  assert.deepEqual(calls[0].body, { model: 'arete', keep_alive: '30m' });
});
