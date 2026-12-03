// Round 6 browser tests (owner feedback after the first real-Gmail try).
//   A. Panel (real content script in the Gmail-like fixture with a test
//      adapter, Trusted Types CSP on): Replace my text / Add below / Insert,
//      the "Your text" clamp, the Model select width, the sign-off tip,
//      learning with a sign-off.
//   B. Real Chromium + real extension + real bridge (fake backend, fake
//      claude/codex CLIs, stub Ollama): the Default model list, the sign-off
//      setting and its suggestion, and pairing a second Chrome profile.
//
//   node --test e2e/round6.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createRequire } from 'node:module';
import { loadPlaywright, launch, launchPlain, startBridge, ROOT, SHOTS } from './helpers.mjs';
const cfgLib = createRequire(import.meta.url)('../bridge/lib/config.js');

const GMAIL = 'https://mail.google.com/mail/u/0/#inbox/FMfcgzRound6';
const KS = fs.readFileSync(path.join(ROOT, 'extension', 'keyshield.js'), 'utf8');
// Like the manifest: the sign-off picker lib first, then the content script.
const CS = fs.readFileSync(path.join(ROOT, 'extension', 'lib', 'signoff-pick.js'), 'utf8') + '\n' + fs.readFileSync(path.join(ROOT, 'extension', 'content.js'), 'utf8');
const MARK = '.gmail_signature_prefix, .gmail_signature, [data-smartmail="gmail_signature"], .gmail_quote, .gmail_quote_container, .gmail_attr';
const SIG = '<span class="gmail_signature_prefix">-- </span><br><div dir="ltr" class="gmail_signature" data-smartmail="gmail_signature">Sam Example<br>Program Manager<br><img id="logo" alt="logo" src="data:image/gif;base64,R0lGODlhAQABAAAAACw="></div>';
const BODY_SIG = `<div dir="ltr"><div>Hi Dana,</div><div>can u send me the deck by tmrw, need it for the board mtg</div><div><br></div>${SIG}</div><br><div class="gmail_quote gmail_quote_container"><div class="gmail_attr">On Mon, Dana wrote:</div><blockquote class="gmail_quote">Question?</blockquote></div>`;
const DRAFT = 'Hi Dana,\n\nCould you send me the deck by tomorrow? I need it for the board meeting.\n\nBest,\nAlex';

// Everything from the signature/quote boundary to the end, byte for byte.
const KEPT = (mark) => {
  const b = document.getElementById('body1');
  const m = b.querySelector(mark);
  const r = document.createRange();
  r.setStartBefore(m);
  r.setEnd(b, b.childNodes.length);
  const d = document.createElement('div');
  d.append(r.cloneContents());
  return d.innerHTML;
};

function adapterSrc(settings = {}, draftText = DRAFT) {
  const s = JSON.stringify({ backend: 'ollama', tone: 'professional', language: 'auto', length: 'short', pinned: false, learnStyle: true, examplesCloud: false, models: { ollama: 'arete' }, signoff: '', signoffOn: false, ...settings });
  return `(() => {
    window.__sent = []; window.__session = window.__session || [];
    const settings = ${s};
    window.__jotmailAdapter = { async send(m) {
      window.__sent.push(m);
      if (m.type === 'getSettings') return { ok: true, settings: JSON.parse(JSON.stringify(settings)) };
      if (m.type === 'saveSettings') { Object.assign(settings, m.patch || {}); return { ok: true, settings }; }
      if (m.type === 'health') return { ok: true, data: { backends: { ollama: { ok: true }, claude: { ok: true, signedIn: false }, codex: { ok: true, signedIn: true }, openrouter: { ok: false } } } };
      if (m.type === 'draft') return { ok: true, data: { text: ${JSON.stringify(draftText)}, subject: '', warnings: [], ms: 1200 } };
      if (m.type === 'rememberOutput') { window.__session.push(m.text); return { ok: true }; }
      if (m.type === 'recentOutputs') return { ok: true, outputs: window.__session.slice() };
      return { ok: true };
    } };
  })();`;
}

async function setup(page, { settings, draftText, body } = {}) {
  await page.goto('about:blank');
  await page.goto(GMAIL);
  if (body !== undefined) await page.evaluate((h) => window.setBody1(h), body);
  await page.evaluate(adapterSrc(settings, draftText));
  await page.evaluate(KS);
  await page.evaluate(CS);
  await page.locator('#inline-reply [data-jotmail-pill] button').waitFor({ state: 'visible', timeout: 10000 });
  return page.locator('[data-jotmail-host="1"]');
}
const openPanel = (page) => page.locator('#inline-reply [data-jotmail-pill] button').click();
async function gen(panel) {
  await panel.locator('button.gen').click();
  await panel.locator('.status', { hasText: 'Done in' }).waitFor({ timeout: 10000 });
}
// Her typed part of body1 (before the signature), as text.
const typedPart = (page) =>
  page.evaluate((mark) => {
    const b = document.getElementById('body1');
    const m = b.querySelector(mark);
    const r = document.createRange();
    r.setStart(b, 0);
    if (m) r.setEndBefore(m);
    else r.setEnd(b, b.childNodes.length);
    const d = document.createElement('div');
    d.append(r.cloneContents());
    document.body.append(d);
    const t = d.innerText;
    d.remove();
    return t.replace(/\n{2,}/g, '\n\n').trim();
  }, MARK);

test('round 6 A: panel', { timeout: 300000 }, async (t) => {
  const { pw } = loadPlaywright();
  const { browser, context } = await launchPlain(pw);
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const noCsp = async () => assert.deepEqual(await page.evaluate(() => window.__cspViolations), [], 'no Trusted Types / CSP violations');
  try {
    await t.test('1: with her draft typed, the main button is "Replace my text" and it replaces her draft (no second copy)', async () => {
      const panel = await setup(page, { body: BODY_SIG });
      const before = await page.evaluate(KEPT, MARK);
      const htmlBefore = await page.evaluate(() => document.getElementById('body1').innerHTML);
      await openPanel(page);
      await gen(panel); // empty notes: polish
      const row = await panel.locator('.row.writes button:not([hidden])').evaluateAll((bs) => bs.map((b) => `${b.textContent}${b.classList.contains('primary') ? '*' : ''}`));
      assert.deepEqual(row, ['Replace my text*', 'Add below', 'Try again', 'Copy']);
      fs.mkdirSync(SHOTS, { recursive: true });
      await page.screenshot({ path: path.join(SHOTS, 'panel-draft-replace.png') });
      await panel.locator('.row.writes button.primary').click();
      assert.equal(await typedPart(page), DRAFT, 'only the polished email, her rough draft is gone');
      assert.deepEqual(await page.evaluate(KEPT, MARK), before, 'signature and quote byte for byte');
      await panel.locator('button.undo').click();
      assert.equal(await page.evaluate(() => document.getElementById('body1').innerHTML), htmlBefore, 'Undo restores exactly');
      await noCsp();
    });

    await t.test('2: no typed text: only "Insert"', async () => {
      const panel = await setup(page, { body: `<div dir="ltr"><div><br></div>${SIG}</div>` });
      const before = await page.evaluate(KEPT, MARK);
      await openPanel(page);
      await panel.locator('textarea.notes').fill('ask dana for the deck');
      await gen(panel);
      const row = await panel.locator('.row.writes button:not([hidden])').evaluateAll((bs) => bs.map((b) => `${b.textContent}${b.classList.contains('primary') ? '*' : ''}`));
      assert.deepEqual(row, ['Insert*', 'Try again', 'Copy']);
      await panel.locator('button.insert').click();
      assert.equal(await typedPart(page), DRAFT);
      assert.deepEqual(await page.evaluate(KEPT, MARK), before);
    });

    await t.test('3: "Add below" keeps her text and puts the draft under it, even with the caret at the top', async () => {
      const panel = await setup(page, { body: BODY_SIG, settings: { pinned: true } });
      const before = await page.evaluate(KEPT, MARK);
      await page.locator('#body1').getByText('Hi Dana,').first().click();
      await page.keyboard.press('Home');
      await openPanel(page);
      await gen(panel);
      await panel.locator('button.insert', { hasText: 'Add below' }).click();
      const typed = await typedPart(page);
      assert.ok(typed.startsWith('Hi Dana,\ncan u send me the deck'), typed);
      assert.ok(typed.endsWith(DRAFT), typed);
      assert.deepEqual(await page.evaluate(KEPT, MARK), before);
      assert.match(await panel.locator('.status').innerText(), /^Added below your text\.\s*Undo$/);
    });

    await t.test('4: "Your text" shows whole lines only (3 lines collapsed, no half line), all of it when clicked', async () => {
      const long = '<div dir="ltr"><div>Hi Dana,</div><div><br></div><div>Line two is here and it is fine.</div><div>Line three is here too.</div><div>Line four.</div><div>Line five.</div><div><br></div>' + SIG + '</div>';
      const panel = await setup(page, { body: long });
      await openPanel(page);
      const m = await panel.locator('.current').evaluate((cur) => {
        const wrap = cur.parentElement;
        const cs = getComputedStyle(cur);
        const r = cur.getBoundingClientRect();
        const w = wrap.getBoundingClientRect();
        return { h: r.height, lh: parseFloat(cs.lineHeight), padTop: parseFloat(cs.paddingTop), padBottom: parseFloat(cs.paddingBottom), clipped: cur.scrollHeight > cur.clientHeight + 1, gapBelow: w.bottom - r.bottom, wrapPad: parseFloat(getComputedStyle(wrap).paddingBottom) };
      });
      assert.equal(m.padTop + m.padBottom, 0, 'the clamped box has no padding a cut line could show in');
      assert.ok(Math.abs(m.h - 3 * m.lh) < 1.5, `exactly 3 lines tall: ${JSON.stringify(m)}`);
      assert.ok(m.clipped, 'the rest is hidden');
      assert.ok(Math.abs(m.gapBelow - m.wrapPad) < 1.5, 'the grey box ends right after line 3');
      const shot = await panel.locator('.curwrap').boundingBox();
      await page.screenshot({ path: path.join(SHOTS, 'your-text-clamp.png'), clip: { x: shot.x - 8, y: shot.y - 8, width: shot.width + 16, height: shot.height + 16 } });
      await panel.locator('.current').click();
      assert.match(await panel.locator('.current').innerText(), /Line five\./);
      assert.doesNotMatch(await panel.locator('.current').getAttribute('class'), /collapsed/);
    });

    await t.test('5: the Model select is wide enough for "Claude (sign in needed)"', async () => {
      const panel = await setup(page, { body: BODY_SIG });
      await openPanel(page);
      await page.waitForFunction(() => /sign in needed/.test(document.querySelector('[data-jotmail-host="1"]').shadowRoot.querySelector('select.backend option[value="claude"]').textContent));
      const fit = await panel.locator('select.backend').evaluate((sel) => {
        const c = document.createElement('canvas').getContext('2d');
        c.font = getComputedStyle(sel).font;
        const longest = Math.max(...[...sel.options].map((o) => c.measureText(o.textContent).width));
        return { longest, room: sel.clientWidth - 28 }; // about 28 px for padding and the arrow
      });
      assert.ok(fit.longest <= fit.room, JSON.stringify(fit));
    });

    // Round 8: the one-line tip became the sign-off setup row (.sosetup).
    await t.test('6: sign-off setup row shows when no sign-off is set, not when it is', async () => {
      let panel = await setup(page, { body: BODY_SIG });
      await openPanel(page);
      await gen(panel);
      assert.equal(await panel.locator('.sosetup').isVisible(), true);
      assert.match(await panel.locator('.sosetup').innerText(), /Sign-off:/);
      await panel.locator('.sosetup button.openopts').click();
      assert.ok((await page.evaluate(() => window.__sent.map((m) => m.type))).includes('openOptions'));
      panel = await setup(page, { body: BODY_SIG, settings: { signoff: 'Best,\nAlex', signoffOn: true } });
      await openPanel(page);
      await gen(panel);
      assert.equal(await panel.locator('.sosetup').isVisible(), false);
    });

    await t.test('7: learning with a sign-off: an unedited draft (sign-off included) is not learned; her edited one is', async () => {
      const panel = await setup(page, { body: '<br>', settings: { signoff: 'Best,\nAlex', signoffOn: true } });
      await openPanel(page);
      await panel.locator('textarea.notes').fill('ask dana for the deck');
      await gen(panel);
      assert.ok((await panel.locator('textarea.preview').inputValue()).endsWith('\n\nBest,\nAlex'));
      await panel.locator('button.insert').click();
      assert.ok((await page.evaluate(() => window.__session.at(-1))).endsWith('Best, Alex'), 'the remembered draft includes the sign-off');
      await page.click('#send1');
      await page.waitForTimeout(200);
      const learned = () => page.evaluate(() => window.__sent.filter((m) => m.type === 'styleExample').map((m) => m.text));
      assert.deepEqual(await learned(), [], 'unedited draft plus sign-off is not her style');
      await page.evaluate(() => window.setBody1('<div>Dana, the board moved to Thursday, so Wednesday night is fine for the deck.</div><div><br></div><div>Best,</div><div>Alex</div>'));
      await page.click('#send1');
      await page.waitForTimeout(200);
      const l = await learned();
      assert.equal(l.length, 1);
      assert.match(l[0], /Wednesday night[\s\S]*Best,\nAlex$/);
    });
  } finally {
    await browser.close();
  }
});

test('round 6 B: real extension and bridge', { timeout: 400000 }, async (t) => {
  const PORT = 47916;
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jotmail-r6-cfg-'));
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jotmail-r6-bin-'));
  const script = (name, lines) => {
    const f = path.join(binDir, name);
    fs.writeFileSync(f, ['#!/bin/sh', ...lines, ''].join('\n'), { mode: 0o755 });
    return f;
  };
  const claude = script('claude', ['if [ "$1" = auth ] && [ "$2" = status ]; then echo \'{"loggedIn": false}\'; exit 0; fi', 'cat >/dev/null', 'exit 1']);
  const codex = script('codex', ['if [ "$1" = login ] && [ "$2" = status ]; then echo "Logged in using ChatGPT" >&2; exit 0; fi', 'cat >/dev/null', 'exit 1']);
  fs.writeFileSync(path.join(configDir, 'config.json'), JSON.stringify({ paths: { claude, codex } }), { mode: 0o600 });
  // Two past sent emails that both close with "Thanks,\nAlex".
  const ex = (text, i) => ({ t: `2026-12-0${i + 1}T10:00:00.000Z`, acct: 'unknown', lang: 'en', chars: text.length, text });
  fs.writeFileSync(
    path.join(configDir, 'style-examples.json'),
    JSON.stringify({ examples: ['Sounds good, see you Monday at the office.\n\nThanks,\nAlex', 'I sent the signed form this morning.\n\nThanks,\nAlex'].map(ex) }),
    { mode: 0o600 }
  );
  const ollama = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ models: [{ name: 'arete:latest' }] }));
  });
  await new Promise((r) => ollama.listen(0, '127.0.0.1', r));
  const env = { JOTMAIL_FAKE_CONNECT: '1', JOTMAIL_OLLAMA_URL: `http://127.0.0.1:${ollama.address().port}` };
  let bridge = startBridge({ port: PORT, configDir, extraEnv: env });
  await bridge.ready;
  const { pw } = loadPlaywright();
  const one = await launch(pw);
  let two = null;
  // Round 9: no built-in local model name; she has picked "arete" (the stub has it).
  await one.sw.evaluate((port) => chrome.storage.local.set({ settings: { port, models: { ollama: 'arete' } } }), PORT);
  const opt = await one.context.newPage();
  opt.setDefaultTimeout(10000);
  await opt.goto(`chrome-extension://${one.extId}/options.html`);
  await opt.waitForFunction(() => /Bridge is running/.test(document.getElementById('status').textContent), null, { timeout: 15000 });
  await opt.click('#pair');
  await opt.waitForFunction(() => document.getElementById('pairMsg').textContent === 'Paired.');
  const saved = (sw) => sw.evaluate(async () => (await chrome.storage.local.get('settings')).settings);
  try {
    await t.test('options: one Default model list; not-ready rows explain why and cannot be picked', async () => {
      const word = (id) => opt.locator(`#models .mrow[data-backend="${id}"] .word`);
      await opt.evaluate(() => (location.hash = 'models')); // Round 8: Models is its own section
      await word('codex').filter({ hasText: 'Connected' }).waitFor(); // Round 9: "Connected" for a subscription
      assert.equal(await word('ollama').textContent(), 'Ready');
      assert.equal(await word('claude').textContent(), 'Sign in needed');
      assert.equal(await opt.isChecked('#models input[value="ollama"]'), true, 'Local is the default');
      assert.equal(await opt.isDisabled('#models input[value="claude"]'), true);
      assert.match(await opt.locator('#models .mrow[data-backend="claude"] .why').innerText(), /Sign in/);
      // No old duplicate controls.
      assert.equal(await opt.locator('#connections, #backendSeg, #backends, #recheckConn').count(), 0);
      // OpenRouter: real Keychain presence check on this Mac (no key here).
      const orWord = (await word('openrouter').textContent()).trim();
      if (orWord === 'No key') {
        await opt.click('#models details.more summary'); // Round 9: OpenRouter is under "More"
        assert.equal(await opt.isDisabled('#models input[value="openrouter"]'), true);
        const why = opt.locator('#models .mrow[data-backend="openrouter"] .why');
        // Round 10 (L3): `security` asks for the key; it is never in the command line.
        assert.match(await why.innerText(), /When it asks for the password, paste your OpenRouter key/);
        assert.equal(await why.locator('code').textContent(), 'security add-generic-password -U -s jotmail-openrouter -a jotmail -w');
        assert.equal(await why.locator('button.copycmd').count(), 1);
      } else t.diagnostic(`OpenRouter row says "${orWord}" on this Mac; copy-command check skipped`);
      // The OpenRouter model search box (shown when a key exists) is not a key field.
      assert.equal(await opt.locator('#models input:not([type="radio"]):not(.orsearch)').count(), 0, 'no key field anywhere in the model list');
      // A ready row can be picked, and it sticks (Round 8: Models is its own section).
      await opt.evaluate(() => (location.hash = 'models'));
      await opt.click('#models input[value="codex"]');
      await opt.waitForFunction(() => /Default model set to Codex/.test(document.getElementById('saved').textContent));
      assert.equal((await saved(one.sw)).backend, 'codex');
      await opt.reload();
      await opt.locator('#models input[value="codex"]:checked').waitFor({ state: 'attached' });
      await opt.click('#models input[value="ollama"]');
      await opt.waitForFunction(() => /Default model set to Local/.test(document.getElementById('saved').textContent));
    });

    // Round 8: the sign-off is a click-through (closing chips, name, preview, Save).
    await t.test('options: sign-off suggestion is shown, applied only on Save', async () => {
      await opt.evaluate(() => (location.hash = 'writing'));
      const box = opt.locator('#signoffSuggest');
      await box.waitFor({ state: 'visible' });
      assert.match(await box.innerText(), /Suggested from your sent emails: Thanks, Alex/);
      const s0 = await saved(one.sw);
      assert.equal(s0.signoff || '', '', 'not applied silently');
      assert.notEqual(s0.signoffOn, true);
      await opt.click('#useSuggest');
      assert.equal(await opt.textContent('#signoffPreview'), 'Thanks,\nAlex');
      assert.equal((await saved(one.sw)).signoff || '', '', 'still not saved before Save');
      await opt.click('#signoffSave');
      await opt.waitForFunction(() => /Sign-off saved/.test(document.getElementById('saved').textContent));
      const s1 = await saved(one.sw);
      assert.equal(s1.signoff, 'Thanks,\nAlex');
      assert.equal(s1.signoffOn, true);
      await box.waitFor({ state: 'hidden' });
      // Another chip plus Save.
      await opt.click('#signoffChips label.chip:has(input[value="Best,"])');
      await opt.click('#signoffSave');
      await opt.waitForFunction(() => document.getElementById('signoffSave').textContent === 'Saved');
      assert.equal((await saved(one.sw)).signoff, 'Best,\nAlex');
      await opt.evaluate(() => (location.hash = 'models'));
      await opt.locator('#models').screenshot({ path: path.join(SHOTS, 'connections.png') });
    });

    await t.test('panel: the draft ends with her sign-off once, exactly as it will be inserted', async () => {
      const page = await one.context.newPage();
      await page.goto(GMAIL);
      await page.locator('#inline-reply [data-jotmail-pill] button').click();
      const panel = page.locator('[data-jotmail-host="1"]');
      await panel.locator('select.backend option[value="fake"]').waitFor({ state: 'attached', timeout: 10000 });
      await panel.locator('select.backend').selectOption('fake');
      await panel.locator('textarea.notes').fill('say thanks');
      await gen(panel);
      const text = await panel.locator('textarea.preview').inputValue();
      assert.ok(text.endsWith('\n\nBest,\nAlex'), JSON.stringify(text));
      assert.equal((text.match(/Best,/g) || []).length, 1, 'the fake model\'s own "Best," was dropped');
      assert.equal(await panel.locator('.sosetup').isVisible(), false);
      await panel.locator('.row.writes button.primary').click(); // "Replace my text"
      const body = await page.evaluate(() => document.getElementById('body1').innerText);
      assert.match(body, /Best,\nAlex\n/);
      assert.doesNotMatch(body, /Received thanks!/, 'her draft was replaced');
      assert.match(body, /Sam Example/);
      await page.close();
    });

    await t.test('second Chrome profile: same extension ID, pairs with the --pair-window code; both profiles work', async () => {
      two = await launch(pw);
      assert.equal(two.extId, one.extId, 'same unpacked folder, same ID');
      await two.sw.evaluate((port) => chrome.storage.local.set({ settings: { port } }), PORT);
      const opt2 = await two.context.newPage();
      opt2.setDefaultTimeout(10000);
      await opt2.goto(`chrome-extension://${two.extId}/options.html`);
      await opt2.waitForFunction(() => /another Chrome profile/.test(document.getElementById('pairMsg').textContent), null, { timeout: 15000 });
      // Round 10 (H2): a second profile needs --pair-window and its code.
      assert.equal(await opt2.isVisible('#codeRow'), true, 'code box next to Pair');
      assert.match(await opt2.textContent('#codeRow'), /Enter the 6-digit code shown in Terminal/);
      assert.match(await opt2.textContent('#pairCmd'), /--pair-window$/);
      const win = cfgLib.openPairWindow(configDir); // what --pair-window does
      await opt2.fill('#pairCode', '00000' + (win.code.endsWith('0') ? '1' : '0'));
      await opt2.click('#pair');
      await opt2.waitForFunction(() => /That code is not right\. 4 tries left/.test(document.getElementById('pairMsg').textContent));
      await opt2.fill('#pairCode', `${win.code.slice(0, 3)} ${win.code.slice(3)}`);
      await opt2.click('#pair');
      await opt2.waitForFunction(() => document.getElementById('pairMsg').textContent === 'Paired.');
      await opt2.waitForFunction(() => /paired with this browser/.test(document.getElementById('status').textContent));
      assert.equal(await opt2.isVisible('#codeRow'), false);
      await opt.reload();
      await opt.waitForFunction(() => /paired with this browser/.test(document.getElementById('status').textContent), null, { timeout: 15000 });
      const cfg = JSON.parse(fs.readFileSync(path.join(configDir, 'config.json'), 'utf8'));
      assert.equal(cfg.tokens.length, 2);
      // Both profiles can generate.
      for (const ctx of [one.context, two.context]) {
        const page = await ctx.newPage();
        await page.goto(GMAIL);
        await page.locator('#inline-reply [data-jotmail-pill] button').click();
        const panel = page.locator('[data-jotmail-host="1"]');
        await panel.locator('select.backend option[value="fake"]').waitFor({ state: 'attached', timeout: 10000 });
        await panel.locator('select.backend').selectOption('fake');
        await gen(panel);
        await page.close();
      }
      await opt2.close();
    });

    await t.test('pairing after the window closed: plain words', async () => {
      await bridge.stop();
      bridge = startBridge({ port: PORT, configDir, extraEnv: { ...env, JOTMAIL_PAIR_WINDOW_MS: '1' } });
      await bridge.ready;
      await two.sw.evaluate(() => chrome.storage.local.remove('token')); // like a third profile
      const opt2 = await two.context.newPage();
      await opt2.goto(`chrome-extension://${two.extId}/options.html`);
      await opt2.waitForFunction(() => /another Chrome profile/.test(document.getElementById('pairMsg').textContent), null, { timeout: 15000 });
      const before = await opt2.textContent('#pairMsg');
      assert.match(before, /paired in another Chrome profile/);
      await opt2.click('#pair');
      // Round 10: the --pair-window command (built by the extension) and the code box.
      await opt2.waitForFunction(() => /Pairing is closed/.test(document.getElementById('pairMsg').textContent));
      const msg = await opt2.textContent('#pairMsg');
      assert.match(msg, /To open it, paste this in Terminal, then click Pair and type the 6-digit code it shows/);
      assert.doesNotMatch(msg, /—|reset-pairing|Restart the bridge/);
      assert.match(await opt2.textContent('#pairCmd'), /bridge\/server\.js'? --port 47916 --pair-window$/);
      assert.equal(await opt2.isVisible('#codeRow'), true);
      assert.equal(await opt2.isVisible('#copyPair'), true);
      await opt2.screenshot({ path: path.join(SHOTS, 'options-second-profile.png') });
      assert.equal(JSON.parse(fs.readFileSync(path.join(configDir, 'config.json'), 'utf8')).tokens.length, 2, 'no token added');
    });
  } finally {
    await one.context.close();
    if (two) await two.context.close();
    await bridge.stop();
    await new Promise((r) => ollama.close(r));
  }
});
