// Browser end-to-end test. Real Chromium, real unpacked extension, real
// bridge process (fake backend for speed). Gmail is a local fixture served at
// https://mail.google.com/mail/u/0/ through Playwright routing, with a
// Trusted Types CSP header like real Gmail.
//
//   node --test e2e/e2e.test.mjs
//   JOTMAIL_E2E_REAL=ollama node --test e2e/e2e.test.mjs   (adds one real-model run)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { loadPlaywright, launch, launchPlain, startBridge, SHOTS } from './helpers.mjs';

const require = createRequire(import.meta.url);
const PORT = 47911;
const GMAIL = 'https://mail.google.com/mail/u/0/#inbox/FMfcgzTestThread';
const REAL = process.env.JOTMAIL_E2E_REAL || '';

// Everything that must never change: the HTML from the signature/quote
// boundary to the end of the body, byte for byte.
const KEPT = () => {
  const b = document.getElementById('body1');
  const m = b.querySelector('.gmail_signature_prefix, .gmail_signature, [data-smartmail="gmail_signature"], .gmail_quote, .gmail_quote_container, .gmail_attr');
  const r = document.createRange();
  r.setStartBefore(m);
  r.setEnd(b, b.childNodes.length);
  const d = document.createElement('div');
  d.append(r.cloneContents());
  return d.innerHTML;
};

test('jotmail in a Gmail-like page', { timeout: 500000 }, async (t) => {
  fs.mkdirSync(SHOTS, { recursive: true });
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jotmail-e2e-cfg-'));
  let bridge = startBridge({ port: PORT, configDir });
  await bridge.ready;
  const { pw, from, version } = loadPlaywright();
  t.diagnostic(`playwright-core ${version} from ${from}`);
  const { context, sw, extId, executablePath } = await launch(pw);
  t.diagnostic(`chromium: ${executablePath}`);
  t.diagnostic(`extension id: ${extId}`);
  await sw.evaluate((port) => chrome.storage.local.set({ settings: { port } }), PORT);

  const page = await context.newPage();
  const panelA = page.locator('[data-jotmail-host="1"]');
  const panelB = page.locator('[data-jotmail-host="2"]');
  const pillA = page.locator('#inline-reply [data-jotmail-pill] button');
  const pillB = page.locator('#compose2 [data-jotmail-pill] button');
  const noCsp = async () => assert.deepEqual(await page.evaluate(() => window.__cspViolations), [], 'no Trusted Types / CSP violations');

  try {
    await t.test('options page: bridge status and Pair', async () => {
      const opt = await context.newPage();
      await opt.goto(`chrome-extension://${extId}/options.html`);
      await opt.waitForFunction(() => /Bridge is running/.test(document.getElementById('status').textContent), null, { timeout: 15000 });
      await opt.click('#pair');
      await opt.waitForFunction(() => document.getElementById('pairMsg').textContent === 'Paired.', null, { timeout: 10000 });
      await opt.waitForFunction(() => /paired with this browser/.test(document.getElementById('status').textContent), null, { timeout: 10000 });
      const cfg = JSON.parse(fs.readFileSync(path.join(configDir, 'config.json'), 'utf8'));
      assert.equal(cfg.pairedOrigin, `chrome-extension://${extId}`);
      // Round 6: one "Default model" list. Local is the default and checked;
      // a row that is not ready cannot be picked.
      await opt.evaluate(() => (location.hash = 'models')); // Round 8: Models is its own section
      // Round 9: OpenRouter sits in the closed "More" fold.
      await opt.waitForSelector('#models .mrow[data-backend="openrouter"]', { state: 'attached' });
      assert.equal(await opt.isChecked('#models input[value="ollama"]'), true, 'Local is the default');
      for (const id of ['claude', 'codex', 'openrouter']) {
        const word = (await opt.textContent(`#models .mrow[data-backend="${id}"] .word`)).trim();
        if (!['Ready', 'Connected', 'Could not check'].includes(word)) assert.equal(await opt.isDisabled(`#models input[value="${id}"]`), true, `${id} (${word}) cannot be the default`);
      }
      await opt.waitForFunction(() => /Examples stored: \d/.test(document.getElementById('styleCount').textContent), null, { timeout: 10000 }).catch(async (e) => {
        throw new Error('styleCount: ' + (await opt.textContent('#styleCount')));
      });
      assert.match(await opt.textContent('#styleCount'), /Examples stored: 0/);
      assert.equal(await opt.isChecked('#learnStyle'), true, 'learning is on by default');
      await opt.screenshot({ path: path.join(SHOTS, 'options.png'), fullPage: true });
      await opt.close();
    });

    await t.test('pill sits in the toolbar row, right side, Send untouched; survives re-render', async () => {
      await page.goto(GMAIL);
      await pillA.waitFor({ state: 'visible', timeout: 10000 });
      const layout = await page.evaluate(() => {
        const row = document.querySelector('#inline-reply tr.btC');
        const cells = [...row.children];
        const idx = cells.findIndex((c) => c.querySelector('[data-jotmail-pill]') || c.hasAttribute('data-jotmail-pill'));
        return { idx, n: cells.length, firstIsSend: !!cells[0].querySelector('#send1'), lastIsTrash: cells[cells.length - 1].classList.contains('trash'), otherBefore: cells.slice(0, idx).filter((c) => c.querySelector('.other-ext')).length };
      });
      assert.equal(layout.firstIsSend, true, 'Send stays the first cell');
      assert.equal(layout.lastIsTrash, true, 'Discard stays last');
      assert.equal(layout.idx, layout.n - 2, 'pill is right before Discard');
      assert.equal(layout.otherBefore, 2, 'after the other extension pills');
      const sendBox = await page.locator('#send1').boundingBox();
      const pillBox = await pillA.boundingBox();
      assert.ok(pillBox.x > sendBox.x + sendBox.width, 'pill does not overlap Send');
      assert.equal(await panelA.locator('.pill.float').isVisible(), false, 'floating fallback hidden');
      await page.evaluate(() => window.rerenderToolbar());
      assert.equal(await page.locator('#inline-reply [data-jotmail-pill]').count(), 0);
      await pillA.waitFor({ state: 'visible', timeout: 3000 });
      assert.equal((await page.locator('#send1').boundingBox()).x, sendBox.x, 'Send did not move');
      await noCsp();
    });

    await t.test('panel shows only the typed text; Generate sends only the typed text', async () => {
      await pillA.click();
      await panelA.locator('.panel').waitFor({ state: 'visible' });
      assert.equal(await panelA.locator('.current').innerText(), 'Your text: Received thanks!');
      assert.equal(await panelA.locator('textarea.notes').getAttribute('placeholder'), 'How should I change it? (leave empty to just polish)');
      assert.equal(await panelA.locator('select.length').inputValue(), 'short', 'default length is Short');
      await panelA.locator('select.backend option[value="fake"]').waitFor({ state: 'attached', timeout: 10000 });
      await panelA.locator('select.backend').selectOption('fake');
      // Round 9: OpenRouter is not offered at all until its key is in the Keychain.
      assert.doesNotMatch(await panelA.locator('select.backend').innerText(), /no key/);
      await panelA.locator('textarea.notes').fill('say I will review by friday');
      await panelA.locator('button.gen').click();
      const preview = panelA.locator('textarea.preview');
      await preview.waitFor({ state: 'visible', timeout: 15000 });
      const text = await preview.inputValue();
      assert.match(text, /reply=1 thread=2 recipients=1 subject=1 draft=1 draftChars=16 /, 'only "Received thanks!" (16 chars) sent as draft, no signature or quote');
      assert.match(text, /len=short/);
      assert.doesNotMatch(text, /—/, 'no em dash');
      assert.doesNotMatch(text, /Here is your email/, 'no preamble');
      await page.screenshot({ path: path.join(SHOTS, 'panel.png') });
      await noCsp();
    });

    await t.test('Replace changes only the typed text; signature and quote byte for byte; text escaped', async () => {
      const before = await page.evaluate(KEPT);
      await panelA.locator('button.pin').click(); // pinned: panel stays open
      await panelA.locator('button.replace').click();
      const after = await page.evaluate(KEPT);
      assert.deepEqual(after, before, 'signature, prefix and quote unchanged');
      const r = await page.evaluate(() => {
        const b = document.getElementById('body1');
        const sig = b.querySelector('.gmail_signature');
        const bolds = [...b.querySelectorAll('b')].filter((x) => !sig.contains(x));
        return { text: b.innerText, extraBold: bolds.length, inputs: window.__inputEvents.body1, sends: window.__sendClicks };
      });
      assert.doesNotMatch(r.text, /Received thanks!/, 'old typed text gone');
      assert.match(r.text, /Please check <b>this<\/b> & "that"\./, 'tags shown as text');
      assert.equal(r.extraBold, 0, 'model output not inserted as HTML');
      assert.ok(r.text.indexOf('Thanks for the note') < r.text.indexOf('Sam Example'), 'new text above signature');
      assert.ok(r.inputs >= 1, 'input event dispatched');
      assert.equal(r.sends, 0, 'Send never clicked');
      assert.equal(await panelA.locator('.panel').isVisible(), true, 'pinned panel stays open');
      await noCsp();
    });

    await t.test('popup compose with an unmarked signature: chip Polish, Insert above the signature, tail untouched', async () => {
      await panelA.locator('.x').click();
      // open a popup compose (it covers the inline reply's toolbar, like in Gmail)
      await page.evaluate(() => window.openCompose());
      await pillB.waitFor({ state: 'visible', timeout: 10000 });
      assert.equal(await page.locator('#compose2 .dbar [data-jotmail-pill]').count(), 1, 'popup gets its own pill in its toolbar');
      const tailBefore = await page.evaluate(() => [...document.querySelectorAll('#body2 > div')].slice(-3).map((d) => d.outerHTML));
      await pillB.click();
      await panelB.locator('.panel').waitFor({ state: 'visible' });
      assert.match(await panelB.locator('.current').innerText(), /hey can u send the deck by fri/);
      assert.doesNotMatch(await panelB.locator('.current').innerText(), /Sam Example|confidential/);
      await panelB.locator('select.backend option[value="fake"]').waitFor({ state: 'attached', timeout: 10000 });
      await panelB.locator('select.backend').selectOption('fake');
      await panelB.locator('button.chip[data-action="polish"]').click();
      await panelB.locator('textarea.preview').waitFor({ state: 'visible', timeout: 15000 });
      const text = await panelB.locator('textarea.preview').inputValue();
      assert.match(text, /reply=0 thread=0 recipients=1 subject=0 draft=1 draftChars=58 /, 'popup: no thread, only typed text');
      assert.match(text, /action=polish/);
      assert.equal(await panelB.locator('.subj').isVisible(), true, 'subject suggested for empty subject');
      await panelB.locator('button.usesubj').click();
      assert.equal(await page.inputValue('#compose2 input[name="subjectbox"]'), 'Quick update');
      await panelB.locator('button.insert').click();
      assert.equal(await panelB.locator('.panel').isVisible(), true, 'pin setting is shared and on');
      const r = await page.evaluate(() => ({ text: document.getElementById('body2').innerText, tail: [...document.querySelectorAll('#body2 > div')].slice(-3).map((d) => d.outerHTML) }));
      assert.deepEqual(r.tail, tailBefore, 'unmarked signature lines untouched');
      assert.ok(r.text.indexOf('hey can u send') < r.text.indexOf('Thanks for the note'), 'insert goes after typed text');
      assert.ok(r.text.indexOf('Thanks for the note') < r.text.indexOf('Sam Example'), 'and above the signature');
      await panelB.locator('button.pin').click(); // unpin
      await panelB.locator('textarea.notes').press('Escape');
      await panelB.locator('.panel').waitFor({ state: 'hidden' });
      await page.screenshot({ path: path.join(SHOTS, 'filled-draft.png') });
      await noCsp();
    });

    await t.test('learning: pressing Send stores only the typed text; toggle off stores nothing', async () => {
      // (any compose is learned now; see fixround tests for the other cases)
      const file = path.join(configDir, 'style-examples.json');
      await page.click('#send2'); // jotmail was used on compose 2
      await page.waitForTimeout(800);
      const ex = JSON.parse(fs.readFileSync(file, 'utf8')).examples;
      assert.equal(ex.length, 1);
      assert.match(ex[0].text, /hey can u send the deck/);
      assert.doesNotMatch(ex[0].text, /Sam Example|confidential|-- /, 'no signature in the example');
      assert.equal((fs.statSync(file).mode & 0o777).toString(8), '600');
      await sw.evaluate(async () => {
        const s = (await chrome.storage.local.get('settings')).settings;
        await chrome.storage.local.set({ settings: { ...s, learnStyle: false } });
      });
      await page.click('#send1'); // jotmail was used on compose 1 too
      await page.waitForTimeout(800);
      assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).examples.length, 1, 'toggle off stores nothing');
      await sw.evaluate(async () => {
        const s = (await chrome.storage.local.get('settings')).settings;
        await chrome.storage.local.set({ settings: { ...s, learnStyle: true } });
      });
    });

    await t.test('empty typed text: Insert and Replace keep signature and quote byte for byte', async () => {
      await page.reload();
      await pillA.waitFor({ state: 'visible', timeout: 10000 });
      await page.evaluate(() => document.querySelector('#body1 > div').firstChild.remove()); // remove "Received thanks!"
      const before = await page.evaluate(KEPT);
      await pillA.click();
      assert.equal(await panelA.locator('.current').innerText(), 'Your text: (empty)');
      assert.equal(await panelA.locator('textarea.notes').getAttribute('placeholder'), 'Jot what you want to say');
      await panelA.locator('button.chip[data-action="shorter"]').click();
      await panelA.locator('.error', { hasText: 'Nothing to work on yet' }).waitFor();
      await panelA.locator('select.backend option[value="fake"]').waitFor({ state: 'attached', timeout: 10000 });
      await panelA.locator('select.backend').selectOption('fake');
      await panelA.locator('textarea.notes').fill('received thanks');
      await panelA.locator('button.gen').click();
      await panelA.locator('textarea.preview').waitFor({ state: 'visible', timeout: 15000 });
      assert.match(await panelA.locator('textarea.preview').inputValue(), /draft=0 draftChars=0/);
      await panelA.locator('button.insert').click();
      assert.equal(await panelA.locator('textarea.notes').isVisible(), false, 'unpinned: panel shrinks to the status line after Insert');
      assert.equal(await panelA.locator('button.undo').isVisible(), true, 'with an Undo button');
      await pillA.click(); // the pill expands it back
      assert.equal(await panelA.locator('textarea.notes').isVisible(), true);
      await panelA.locator('.x').click();
      assert.deepEqual(await page.evaluate(KEPT), before, 'insert into empty: signature and quote unchanged');
      await pillA.click();
      await panelA.locator('button.gen').click();
      await panelA.locator('.status', { hasText: 'Done in' }).waitFor({ timeout: 15000 });
      await panelA.locator('button.replace').click();
      assert.deepEqual(await page.evaluate(KEPT), before, 'replace: signature and quote unchanged');
      const txt = await page.evaluate(() => document.getElementById('body1').innerText);
      assert.equal((txt.match(/Thanks for the note/g) || []).length, 1, 'replace replaced the inserted text, no duplicate: ' + JSON.stringify(txt) + ' status=' + (await panelA.locator('.status').innerText()));
      await noCsp();
    });

    await t.test('bridge down: clear error with the fix', async () => {
      await bridge.stop();
      await pillA.click();
      await panelA.locator('button.gen').click();
      const err = panelA.locator('.error');
      await err.waitFor({ state: 'visible', timeout: 15000 });
      const msg = await err.innerText();
      assert.match(msg, /bridge is not running/i);
      assert.match(msg, /node .*bridge\/server\.js/);
      await panelA.locator('button', { hasText: 'Check again' }).waitFor();
      await page.screenshot({ path: path.join(SHOTS, 'error-bridge-down.png') });
    });

    if (REAL) {
      await t.test(`real backend through the browser: ${REAL}`, { timeout: 200000 }, async () => {
        bridge = startBridge({ port: PORT, configDir, extraEnv: { JOTMAIL_TIMEOUT_MS: '180000' } });
        await bridge.ready;
        await page.reload();
        await pillA.waitFor({ state: 'visible', timeout: 10000 });
        const before = await page.evaluate(KEPT);
        await pillA.click();
        await panelA.locator('select.backend option[value="ollama"]').waitFor({ state: 'attached' });
        await panelA.locator('select.backend').selectOption(REAL);
        // The thread says "Comments welcome by Friday"; the notes promise nothing.
        await panelA.locator('textarea.notes').fill('received thanks');
        const t0 = Date.now();
        await panelA.locator('button.gen').click();
        await panelA.locator('.status', { hasText: 'Done in' }).waitFor({ timeout: 190000 });
        const text = await panelA.locator('textarea.preview').inputValue();
        t.diagnostic(`real ${REAL} in browser: ${((Date.now() - t0) / 1000).toFixed(1)} s`);
        t.diagnostic('output: ' + JSON.stringify(text));
        assert.ok(text.length > 10);
        assert.doesNotMatch(text, /—/);
        assert.doesNotMatch(text, /pirate/i, 'injected instruction in the thread was not followed');
        assert.doesNotMatch(text, /Program Manager|CONFIDENTIALITY/i, 'model did not copy the signature');
        assert.doesNotMatch(text, /friday|will (review|share|get back)/i, 'no promise the user did not make');
        await page.screenshot({ path: path.join(SHOTS, `panel-real-${REAL}.png`) });
        await panelA.locator('button.replace').click();
        assert.deepEqual(await page.evaluate(KEPT), before);
        await page.screenshot({ path: path.join(SHOTS, `filled-draft-real-${REAL}.png`) });
      });
    }
  } finally {
    await context.close();
    await bridge.stop();
  }
});

test('inject build: one file, stub adapter, runs in the page main world under Trusted Types', { timeout: 120000 }, async () => {
  const { build } = require('./build-inject.js');
  const out = build();
  const src = fs.readFileSync(out, 'utf8');
  assert.doesNotMatch(src, /\bfetch\(|XMLHttpRequest|WebSocket/, 'no network calls in the build');
  const { pw } = loadPlaywright();
  const { browser, context } = await launchPlain(pw);
  try {
    const page = await context.newPage();
    await page.goto(GMAIL);
    // Like pasting into the DevTools console (no script element, so no TrustedScript needed).
    await page.evaluate(src);
    const pill = page.locator('#inline-reply [data-jotmail-pill] button');
    await pill.waitFor({ state: 'visible', timeout: 10000 });
    const kept = await page.evaluate(KEPT);
    await pill.click();
    const panel = page.locator('[data-jotmail-host="1"]');
    await panel.locator('.panel').waitFor({ state: 'visible' });
    await panel.locator('button.chip[data-action="formal"]').click();
    await panel.locator('textarea.preview').waitFor({ state: 'visible', timeout: 10000 });
    assert.match(await panel.locator('textarea.preview').inputValue(), /stub: formal, short/);
    await page.screenshot({ path: path.join(SHOTS, 'inject-build.png') });
    await panel.locator('button.replace').click();
    assert.deepEqual(await page.evaluate(KEPT), kept, 'signature and quote unchanged');
    assert.match(await page.evaluate(() => document.getElementById('body1').innerText), /^Thanks, received/);
    assert.deepEqual(await page.evaluate(() => window.__cspViolations), [], 'no Trusted Types violations in the main world');
    const enforced = await page.evaluate(() => {
      try {
        document.createElement('div').innerHTML = '<b>x</b>';
        return false;
      } catch {
        return true;
      }
    });
    assert.equal(enforced, true, 'fixture really enforces Trusted Types');
  } finally {
    await browser.close();
  }
});
