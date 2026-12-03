// Browser tests for the reviewer fix round. Real Chromium + real extension +
// real bridge (fake backend) on the Gmail-like fixture with a Trusted Types CSP.
//
//   node --test e2e/fixround.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { loadPlaywright, launch, launchPlain, startBridge } from './helpers.mjs';

const require = createRequire(import.meta.url);
const PORT = 47913;
const GMAIL = 'https://mail.google.com/mail/u/0/#inbox/FMfcgzFixRound';
const MARK = '.gmail_signature_prefix, .gmail_signature, [data-smartmail="gmail_signature"], .gmail_quote, .gmail_quote_container, .gmail_attr';

// Everything from the signature/quote boundary to the end of the body, as HTML.
const TAIL = ([id, mark]) => {
  const b = document.getElementById(id);
  const m = b.querySelector(mark);
  if (!m) return null;
  const r = document.createRange();
  r.setStartBefore(m);
  r.setEnd(b, b.childNodes.length);
  const d = document.createElement('div');
  d.append(r.cloneContents());
  return d.innerHTML;
};
// The typed part (body start to boundary) as text, read the same way
// jotmail reads it (one line per block, <br> is a line break).
const TYPED = ([id, mark]) => {
  const b = document.getElementById(id);
  const m = b.querySelector(mark);
  const r = document.createRange();
  r.setStart(b, 0);
  if (m) r.setEndBefore(m);
  else r.setEnd(b, b.childNodes.length);
  let out = '';
  const walk = (n) => {
    if (n.nodeType === 3) return void (out += n.nodeValue.replace(/\s+/g, ' '));
    if (n.nodeType !== 1 && n.nodeType !== 11) return;
    if (n.tagName === 'BR') return void (out += '\n');
    const block = /^(DIV|P|LI|UL|OL|TR|BLOCKQUOTE|TABLE)$/.test(n.tagName || '');
    if (block && out && !out.endsWith('\n')) out += '\n';
    for (const c of n.childNodes) walk(c);
    if (block && !out.endsWith('\n')) out += '\n';
  };
  walk(r.cloneContents());
  return out.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
};

const SIG = '<span class="gmail_signature_prefix">-- </span><br><div dir="ltr" class="gmail_signature" data-smartmail="gmail_signature"><div dir="ltr"><b>Sam Example</b><br>Program Manager<br><span style="font-size:10px">CONFIDENTIALITY NOTICE: for the intended recipient only.</span></div></div>';
const QUOTE = '<div class="gmail_quote gmail_quote_container"><div dir="ltr" class="gmail_attr">On Mon, Dana Lee wrote:<br></div><blockquote class="gmail_quote">Sam, could you confirm?</blockquote></div>';

test('fix round in a Gmail-like page', { timeout: 400000 }, async (t) => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jotmail-fix-cfg-'));
  const bridge = startBridge({ port: PORT, configDir });
  await bridge.ready;
  const { pw } = loadPlaywright();
  const { context, sw, extId } = await launch(pw);
  await sw.evaluate((port) => chrome.storage.local.set({ settings: { port } }), PORT);
  // pair through the options page
  const opt = await context.newPage();
  await opt.goto(`chrome-extension://${extId}/options.html`);
  await opt.waitForFunction(() => /Bridge is running/.test(document.getElementById('status').textContent), null, { timeout: 15000 });
  await opt.click('#pair');
  await opt.waitForFunction(() => document.getElementById('pairMsg').textContent === 'Paired.', null, { timeout: 10000 });
  await opt.close();

  const page = await context.newPage();
  const panelOf = (n) => page.locator(`[data-jotmail-host="${n}"]`);
  const pillIn = (sel) => page.locator(`${sel} [data-jotmail-pill] button`);
  const examplesFile = path.join(configDir, 'style-examples.json');
  const examples = () => (fs.existsSync(examplesFile) ? JSON.parse(fs.readFileSync(examplesFile, 'utf8')).examples : []);

  async function openFresh() {
    await page.goto('about:blank');
    await page.goto(GMAIL);
    await pillIn('#inline-reply').waitFor({ state: 'visible', timeout: 10000 });
  }
  async function useFake(panel) {
    await panel.locator('select.backend option[value="fake"]').waitFor({ state: 'attached', timeout: 10000 });
    await panel.locator('select.backend').selectOption('fake');
  }
  async function generate(panel, notes) {
    if (notes !== undefined) await panel.locator('textarea.notes').fill(notes);
    await panel.locator('button.gen').click();
    await panel.locator('.status', { hasText: 'Done in' }).waitFor({ timeout: 15000 });
    return panel.locator('textarea.preview').inputValue();
  }

  try {
    await t.test('A: empty new compose (lone <br>): Insert leaves no blank line above', async () => {
      await openFresh();
      await page.evaluate(() => window.openEmptyCompose());
      const pill = pillIn('#compose3');
      await pill.waitFor({ state: 'visible', timeout: 10000 });
      await pill.click();
      const panel = page.locator('[data-jotmail-host]').filter({ has: page.locator('.panel:not([hidden])') });
      await panel.locator('.current', { hasText: '(empty)' }).waitFor();
      await useFake(panel);
      const text = await generate(panel, 'lunch');
      await panel.locator('button.insert').click();
      const r = await page.evaluate(() => {
        const b = document.getElementById('body3');
        return { first: b.firstChild && b.firstChild.nodeName, firstText: b.firstChild && b.firstChild.textContent, directBr: [...b.childNodes].filter((n) => n.nodeName === 'BR').length, text: b.innerText };
      });
      assert.equal(r.first, 'DIV');
      assert.equal(r.firstText, 'Hi there,', 'draft starts on the first line');
      assert.equal(r.directBr, 0, 'placeholder <br> replaced');
      assert.equal(await page.evaluate(TYPED, ['body3', MARK]), text.trim(), 'body is exactly the draft');
    });

    const cases = [
      ['B1: Gmail Indent blockquote inside her text', `<div dir="ltr"><div>First paragraph here.</div><blockquote style="margin:0 0 0 40px;border:none;padding:0px"><div>An indented point.</div></blockquote><div>Last line of mine.</div><br clear="all"><div><br></div>${SIG}</div><br>${QUOTE}`, 'First paragraph here.\nAn indented point.\nLast line of mine.', /First paragraph|indented point|Last line of mine/],
      ['B1: no signature, the word "confidential" in her text', '<div>Hi Dana,</div><div>This is confidential, please keep it between us.</div><div>Thanks a lot.</div>', 'Hi Dana,\nThis is confidential, please keep it between us.\nThanks a lot.', /Hi Dana|confidential|Thanks a lot/],
      ['B1: inline image in her text', '<div>Hi Dana,</div><div>See the chart <img alt="chart" src="data:image/gif;base64,R0lGODlhAQABAAAAACw="> below.</div><div>Thanks a lot.</div>', 'Hi Dana,\nSee the chart below.\nThanks a lot.', /Hi Dana|See the chart|Thanks a lot/],
    ];
    for (const [name, html, expected, oldRe] of cases) {
      await t.test(`${name}: "Your text" is all of it; Replace leaves nothing old`, async () => {
        await openFresh();
        await page.evaluate((h) => window.setBody1(h), html);
        const tailBefore = await page.evaluate(TAIL, ['body1', MARK]);
        await pillIn('#inline-reply').click();
        const panel = panelOf(1);
        const cur = (await panel.locator('.current').innerText()).replace(/^Your text: /, '');
        assert.equal(cur.replace(/\s+/g, ' ').trim(), expected.replace(/\s+/g, ' ').trim());
        await useFake(panel);
        const text = await generate(panel, 'make it shorter');
        assert.equal(await panel.locator('button.replace').isDisabled(), false);
        await panel.locator('button.replace').click();
        const typed = await page.evaluate(TYPED, ['body1', MARK]);
        assert.doesNotMatch(typed, oldRe, 'no old text left');
        assert.equal(typed.trim(), text.trim(), 'typed part is exactly the new text');
        assert.equal(await page.evaluate(TAIL, ['body1', MARK]), tailBefore, 'signature and quote byte for byte');
      });
    }

    await t.test('B1: unmarked block that might be a signature (table, no "--"): Replace is disabled with a reason', async () => {
      await openFresh();
      await page.evaluate(() => window.setBody1('<div>Thanks, see you then.</div><div><br></div><table><tbody><tr><td>Sam Example</td><td>+1 555 0100</td></tr></tbody></table>'));
      await pillIn('#inline-reply').click();
      const panel = panelOf(1);
      await useFake(panel);
      await generate(panel, 'ok');
      assert.equal(await panel.locator('button.replace').isDisabled(), true);
      assert.match(await panel.locator('.result').innerText(), /Can't tell where your signature starts\. Use Add below\./);
    });

    await t.test('B2: Insert with a selected sentence keeps the sentence', async () => {
      await openFresh();
      await page.evaluate(() => window.setBody1('<div>Keep this sentence please.</div><div><br></div>'));
      await page.evaluate(() => {
        const t = document.querySelector('#body1 div').firstChild;
        const r = document.createRange();
        r.setStart(t, 0);
        r.setEnd(t, t.length);
        document.getElementById('body1').focus();
        const s = window.getSelection();
        s.removeAllRanges();
        s.addRange(r);
      });
      await pillIn('#inline-reply').click();
      const panel = panelOf(1);
      await useFake(panel);
      await generate(panel, 'add a line');
      await panel.locator('button.insert').click();
      const txt = await page.evaluate(() => document.getElementById('body1').innerText);
      assert.match(txt, /Keep this sentence please\./);
      assert.ok(txt.indexOf('Keep this sentence') < txt.indexOf('Hi there,'), 'inserted after the selection');
    });

    await t.test('B4: new commitments get a yellow Check line', async () => {
      await openFresh();
      await pillIn('#inline-reply').click();
      const panel = panelOf(1);
      await useFake(panel);
      await generate(panel, 'received thanks');
      const warn = panel.locator('.warn');
      await warn.waitFor({ state: 'visible' });
      assert.match(await warn.innerText(), /^Check: this adds "I will follow"/);
    });

    await t.test('B5: keys typed in the panel never reach the page; no Cmd+Enter generate', async () => {
      await openFresh();
      await pillIn('#inline-reply').click();
      const panel = panelOf(1);
      await panel.locator('textarea.notes').click();
      await page.evaluate(() => (window.__keysSeen = []));
      await page.keyboard.type('#e!');
      await page.keyboard.press('Meta+Enter');
      assert.deepEqual(await page.evaluate(() => window.__keysSeen), [], 'no key reached document or window listeners');
      assert.equal(await panel.locator('textarea.notes').inputValue(), '#e!', 'typing still works');
      assert.equal(await panel.locator('.status').isVisible(), false, 'Cmd+Enter did not generate');
      assert.doesNotMatch(await panel.locator('.panel').innerText(), /Enter to generate/);
      await page.keyboard.press('Escape');
      await panel.locator('.panel').waitFor({ state: 'hidden' });
      // Esc closes the panel and puts focus back in the email; its keydown never reaches the page.
      assert.deepEqual((await page.evaluate(() => window.__keysSeen)).filter((k) => !k.startsWith('doc-keyup')), [], 'Esc keydown did not reach the page');
    });

    await t.test('B6: privacy line says exactly what is sent; examples local-only by default', async () => {
      await openFresh();
      await pillIn('#inline-reply').click();
      const panel = panelOf(1);
      await panel.locator('select.backend option[value="codex"]').waitFor({ state: 'attached', timeout: 10000 });
      await panel.locator('select.backend').selectOption('ollama');
      assert.match(await panel.locator('.privacy').innerText(), /Stays on this Mac.*plus up to 4 of your past sent emails/);
      await panel.locator('select.backend').selectOption('codex');
      const cloud = await panel.locator('.privacy').innerText();
      assert.match(cloud, /Sends .* to OpenAI/);
      assert.doesNotMatch(cloud, /past sent emails/);
      await sw.evaluate(async () => {
        const s = (await chrome.storage.local.get('settings')).settings;
        await chrome.storage.local.set({ settings: { ...s, examplesCloud: true } });
      });
      await panel.locator('.x').click();
      await pillIn('#inline-reply').click();
      await panel.locator('select.backend option[value="codex"]').waitFor({ state: 'attached', timeout: 10000 });
      await panel.locator('select.backend').selectOption('codex');
      await page.waitForTimeout(300);
      assert.match(await panel.locator('.privacy').innerText(), /OpenAI.*plus up to 4 of your past sent emails/);
      await sw.evaluate(async () => {
        const s = (await chrome.storage.local.get('settings')).settings;
        await chrome.storage.local.set({ settings: { ...s, examplesCloud: false, backend: 'ollama' } });
      });
    });

    await t.test('C7: changed text asks before Replace; Undo restores exactly after Replace and after Insert', async () => {
      await openFresh();
      await pillIn('#inline-reply').click();
      const panel = panelOf(1);
      await useFake(panel);
      await generate(panel, 'say thanks');
      // she edits the email after Generate
      await page.evaluate(() => {
        const w = document.querySelector('#body1 > div');
        w.firstChild.nodeValue = 'Received thanks! Also one more thing.';
      });
      const before = await page.evaluate(() => document.getElementById('body1').innerHTML);
      await panel.locator('button.replace').click();
      await panel.locator('text=Your text changed since Generate. Replace anyway?').waitFor();
      assert.equal(await page.evaluate(() => document.getElementById('body1').innerHTML), before, 'nothing replaced yet');
      await panel.locator('button.confirm-replace').click();
      assert.notEqual(await page.evaluate(() => document.getElementById('body1').innerHTML), before);
      await panel.locator('button.undo').click();
      assert.equal(await page.evaluate(() => document.getElementById('body1').innerHTML), before, 'Undo after Replace restores exactly');
      await panel.locator('button.insert').click();
      assert.notEqual(await page.evaluate(() => document.getElementById('body1').innerHTML), before);
      await panel.locator('button.undo').click();
      assert.equal(await page.evaluate(() => document.getElementById('body1').innerHTML), before, 'Undo after Insert restores exactly');
    });

    await t.test('C8: Send from any compose is learned; unedited model output is not; edited resend is', async () => {
      await openFresh();
      const n0 = examples().length;
      // 1. compose where jotmail was never used
      await page.evaluate(() => window.setBody1('<div>Thanks Riley, I will read it tonight and reply.</div><div><br></div>'));
      await page.click('#send1');
      await page.waitForTimeout(600);
      assert.equal(examples().length, n0 + 1, 'learned without using jotmail');
      assert.match(examples().at(-1).text, /I will read it tonight/);
      // 2. unedited model output
      await openFresh();
      await page.evaluate(() => window.setBody1('<div><br></div>'));
      await pillIn('#inline-reply').click();
      const panel = panelOf(1);
      await useFake(panel);
      await generate(panel, 'thanks');
      // Round 6: an empty email shows only Insert (no Replace).
      assert.equal(await panel.locator('button.replace').isHidden(), true);
      await panel.locator('button.insert').click();
      await page.click('#send1');
      await page.waitForTimeout(600);
      assert.equal(examples().length, n0 + 1, 'unedited model output not learned');
      // 3. undo send, edit, send again
      await page.evaluate(() => {
        const d = document.querySelector('#body1 div');
        d.textContent = 'Hi there, quick edit before sending again.';
      });
      await page.click('#send1');
      await page.waitForTimeout(600);
      assert.equal(examples().length, n0 + 2, 'edited resend learned');
      assert.match(examples().at(-1).text, /quick edit before sending again/);
    });
  } finally {
    await context.close();
    await bridge.stop();
  }
});

test('C11: no work on scroll without a compose; no fast polling', { timeout: 60000 }, async () => {
  const { build } = require('./build-inject.js');
  const src = fs.readFileSync(build(), 'utf8');
  const { pw } = loadPlaywright();
  const { browser, context } = await launchPlain(pw);
  try {
    const page = await context.newPage();
    await page.goto(GMAIL);
    await page.evaluate(() => document.getElementById('inline-reply').remove());
    await page.evaluate(src);
    await page.waitForTimeout(300);
    const s0 = await page.evaluate(() => ({ ...window.__jotmailStub.stats }));
    for (let i = 0; i < 50; i++) await page.evaluate(() => window.dispatchEvent(new Event('scroll')));
    await page.waitForTimeout(2200);
    const s1 = await page.evaluate(() => ({ ...window.__jotmailStub.stats }));
    assert.equal(s1.positions - s0.positions, 0, 'scroll does no layout work when no compose is tracked');
    assert.ok(s1.scans - s0.scans <= 1, `scans in 2.2 s: ${s1.scans - s0.scans}`);
  } finally {
    await browser.close();
  }
});
