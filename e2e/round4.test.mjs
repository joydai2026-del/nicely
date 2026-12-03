// Browser tests for the second review's fix round. Runs the real keyshield.js
// and content.js in the main world of the Gmail-like fixture (Trusted Types
// CSP on), with a test adapter instead of the extension (no network).
//
//   node --test e2e/round4.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { loadPlaywright, launchPlain, ROOT } from './helpers.mjs';

const GMAIL = 'https://mail.google.com/mail/u/0/#inbox/FMfcgzRound4';
const KS = fs.readFileSync(path.join(ROOT, 'extension', 'keyshield.js'), 'utf8');
// Like the manifest: the sign-off picker lib first, then the content script.
const CS = fs.readFileSync(path.join(ROOT, 'extension', 'lib', 'signoff-pick.js'), 'utf8') + '\n' + fs.readFileSync(path.join(ROOT, 'extension', 'content.js'), 'utf8');
const MARK = '.gmail_signature_prefix, .gmail_signature, [data-smartmail="gmail_signature"], .gmail_quote, .gmail_quote_container, .gmail_attr';
const DRAFT = 'Thanks Dana.\n\nI will send the deck tomorrow.';

// Test adapter: canned draft, in-memory settings and "session" memory.
function adapterSrc(settings = {}, draftText = DRAFT) {
  const s = JSON.stringify({ backend: 'fake', tone: 'professional', language: 'auto', length: 'short', pinned: false, learnStyle: true, examplesCloud: false, models: {}, ...settings });
  return `(() => {
    window.__sent = []; window.__session = window.__session || [];
    const settings = ${s};
    window.__jotmailAdapter = { stats: { scans: 0, positions: 0 }, async send(m) {
      window.__sent.push(m);
      if (m.type === 'getSettings') return { ok: true, settings: JSON.parse(JSON.stringify(settings)) };
      if (m.type === 'saveSettings') { Object.assign(settings, m.patch || {}); return { ok: true, settings }; }
      if (m.type === 'health') return { ok: true, data: { backends: { fake: { ok: true }, ollama: { ok: true }, claude: { ok: true }, codex: { ok: true } } } };
      if (m.type === 'draft') return { ok: true, data: { text: ${JSON.stringify(draftText)}, subject: '', warnings: [], ms: 5 } };
      if (m.type === 'rememberOutput') { window.__session.push(m.text); window.__session = window.__session.slice(-20); return { ok: true }; }
      if (m.type === 'recentOutputs') return { ok: true, outputs: window.__session.slice() };
      return { ok: true };
    } };
  })();`;
}

async function setup(page, { settings, draftText, body, viewport } = {}) {
  if (viewport) await page.setViewportSize(viewport);
  await page.goto('about:blank'); // a real reload (same URL + hash would not reload)
  await page.goto(GMAIL);
  if (body !== undefined) await page.evaluate((h) => window.setBody1(h), body);
  await page.evaluate(adapterSrc(settings, draftText));
  await page.evaluate(KS);
  await page.evaluate(CS);
  await page.locator('#inline-reply [data-jotmail-pill] button').waitFor({ state: 'visible', timeout: 10000 });
  return page.locator('[data-jotmail-host="1"]');
}
const pill = (page, sel = '#inline-reply') => page.locator(`${sel} [data-jotmail-pill] button`).click();
async function gen(panel) {
  await panel.locator('button.gen').click();
  await panel.locator('.status', { hasText: 'Done in' }).waitFor({ timeout: 10000 });
}
async function caretAtEndOf(page, text) {
  await page.locator('#body1').getByText(text, { exact: false }).first().click();
  await page.keyboard.press('End');
}
const activeId = (page) => page.evaluate(() => document.activeElement && (document.activeElement.id || document.activeElement.tagName));
// Records keydown targets on the page, like Gmail's shortcut handlers.
const recordKeys = (page) =>
  page.evaluate(() => {
    window.__kd = [];
    document.addEventListener('keydown', (e) => window.__kd.push(e.target.tagName + '#' + (e.target.id || '')), true);
  });

const SIG = '<span class="gmail_signature_prefix">-- </span><br><div dir="ltr" class="gmail_signature" data-smartmail="gmail_signature">Sam Example<br>Program Manager<br><img id="logo" alt="logo" src="data:image/gif;base64,R0lGODlhAQABAAAAACw="></div>';
const BODY_SIG = `<div dir="ltr"><div>Hi Dana,</div><div>Body line.</div><div><br></div>${SIG}</div><br><div class="gmail_quote gmail_quote_container"><div class="gmail_attr">On Mon, Dana wrote:</div><blockquote class="gmail_quote">Question?</blockquote></div>`;

test('round 4 fixes', { timeout: 300000 }, async (t) => {
  const { pw } = loadPlaywright();
  const { browser, context } = await launchPlain(pw);
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  try {
    // 1. focus never falls to document.body
    for (const action of ['undo', 'x', 'cancel', 'insert', 'replace']) {
      await t.test(`1: after ${action}, focus is in the email and "e#" types into it`, async () => {
        const panel = await setup(page, { body: BODY_SIG });
        await caretAtEndOf(page, 'Body line.');
        await pill(page);
        await gen(panel);
        if (action === 'undo') {
          await panel.locator('button.insert').click();
          await panel.locator('button.undo').click();
        } else if (action === 'x') {
          await panel.locator('button.x').click();
        } else if (action === 'cancel') {
          await page.evaluate(() => (document.querySelector('#body1 div div').textContent = 'Hi Dana, changed.'));
          await panel.locator('button.replace').click();
          await panel.locator('button', { hasText: 'Cancel' }).click();
        } else {
          await panel.locator(`button.${action}`).click();
        }
        assert.equal(await activeId(page), 'body1');
        await recordKeys(page);
        await page.keyboard.type('e#');
        const kd = await page.evaluate(() => window.__kd);
        assert.ok(!kd.some((k) => k.startsWith('BODY')), JSON.stringify(kd));
        assert.match(await page.evaluate(() => document.getElementById('body1').innerText), /e#/);
      });
    }

    await t.test('2: Insert, Undo, Insert gives the same result as the first Insert', async () => {
      const panel = await setup(page, { body: BODY_SIG, settings: { pinned: true } });
      await caretAtEndOf(page, 'Body line.');
      await pill(page);
      await gen(panel);
      await panel.locator('button.insert').click();
      const t1 = await page.evaluate(() => document.getElementById('body1').innerHTML);
      await panel.locator('button.undo').click();
      await page.waitForTimeout(100);
      await panel.locator('button.insert').click();
      const t2 = await page.evaluate(() => document.getElementById('body1').innerHTML);
      assert.equal(t2, t1);
    });

    await t.test('3: plain signature with no marker: honest status, visible note, expandable preview, no learning', async () => {
      const plain = '<div dir="ltr"><div>Hi Dana, the report is attached.</div><div><br></div><div>Sam Example</div><div>Program Manager, Dept of Examples</div><div>+1 555 0100</div><div>sam@example.com</div><div>CONFIDENTIALITY NOTICE: This email is for the intended recipient only.</div></div>';
      const panel = await setup(page, { body: plain, settings: { pinned: true } });
      await pill(page);
      await gen(panel);
      const note = panel.locator('.signote');
      assert.equal(await note.isVisible(), true);
      assert.equal(await note.innerText(), "No signature marker found. Check what 'Your text' includes.");
      assert.match(await note.getAttribute('class'), /warning/);
      await panel.locator('.current').click();
      assert.doesNotMatch(await panel.locator('.current').getAttribute('class'), /collapsed/);
      assert.match(await panel.locator('.current').innerText(), /CONFIDENTIALITY NOTICE/);
      await panel.locator('button.replace').click();
      assert.match(await panel.locator('.status').innerText(), /^Replaced your text\.\s*Undo$/);
      await page.evaluate(() => window.setBody1('<div>Hi Dana, the report is attached.</div><div><br></div><div>Sam Example</div><div>+1 555 0100</div>'));
      await page.click('#send1');
      await page.waitForTimeout(200);
      assert.equal((await page.evaluate(() => window.__sent)).filter((m) => m.type === 'styleExample').length, 0);
      // with a Gmail marker the note stays hidden
      const p2 = await setup(page, { body: BODY_SIG, settings: { pinned: true } });
      await pill(page);
      await gen(p2);
      assert.equal(await p2.locator('.signote').isVisible(), false);
    });

    await t.test('4: "-- see below" inside her text is not a signature line; a bare "--" line is', async () => {
      const panel = await setup(page, { body: '<div dir="ltr"><div>Hi Dana,</div><div>-- see below for numbers</div><div>Revenue up 5%.</div></div>' });
      await pill(page);
      const cur = await panel.locator('.current').innerText();
      assert.match(cur, /see below for numbers/);
      assert.match(cur, /Revenue up 5%/);
      const p2 = await setup(page, { body: '<div>Hi Dana<div>more text</div><div>--</div><div>Sam</div></div>' });
      await pill(page);
      assert.doesNotMatch(await p2.locator('.current').innerText(), /Sam/);
    });

    for (const mode of ['replace', 'insert']) {
      await t.test(`5: after ${mode} the caret is at the end of the last inserted line`, async () => {
        const panel = await setup(page, { body: BODY_SIG, settings: { pinned: true } });
        await pill(page);
        await gen(panel);
        await panel.locator(`button.${mode}`).click();
        await page.keyboard.type('Z');
        const txt = await page.evaluate(() => document.getElementById('body1').innerText);
        assert.match(txt, /tomorrow\.Z/, txt);
        assert.match(txt, /Sam Example/);
        // Z sits on the last draft line, not in a blank line or the signature.
        assert.equal(txt.split('\n').filter((l) => l.includes('Z')).join('|'), 'I will send the deck tomorrow.Z');
      });
    }

    const lineRects = () => {
      const b = document.getElementById(window.__bid || 'body1');
      const out = [];
      const w = document.createTreeWalker(b, NodeFilter.SHOW_TEXT);
      for (let n = w.nextNode(); n; n = w.nextNode()) {
        if (!n.nodeValue.trim()) continue;
        const r = document.createRange();
        r.selectNodeContents(n);
        for (const x of r.getClientRects()) out.push({ l: x.left, t: x.top, r: x.right, b: x.bottom });
      }
      return out;
    };
    const rectOf = (sel) => {
      const e = document.querySelector(sel);
      const x = e.getBoundingClientRect();
      return { l: x.left, t: x.top, r: x.right, b: x.bottom };
    };
    const panelRect = (id) => {
      const x = document.querySelector(`[data-jotmail-host="${id}"]`).shadowRoot.querySelector('.panel').getBoundingClientRect();
      return { l: x.left, t: x.top, r: x.right, b: x.bottom, h: x.height };
    };
    const hit = (a, b) => a.l < b.r && b.l < a.r && a.t < b.b && b.t < a.b;

    for (const [name, vp, popup] of [
      ['inline reply, normal window', { width: 1280, height: 860 }, false],
      ['popup compose', { width: 1280, height: 860 }, true],
      ['inline reply, short window', { width: 1280, height: 560 }, false],
    ]) {
      await t.test(`6: panel placement (${name}): never over Send, the toolbar row, the pill; compact never over body text`, async () => {
        const panel0 = await setup(page, { viewport: vp, settings: { pinned: false } });
        let panel = panel0;
        let sel = '#inline-reply';
        let rowSel = '#inline-reply tr.btC';
        let sendSel = '#send1';
        let id = 1;
        if (popup) {
          await page.evaluate(() => window.openCompose());
          await page.locator('#compose2 [data-jotmail-pill] button').waitFor({ state: 'visible' });
          panel = page.locator('[data-jotmail-host="2"]');
          sel = '#compose2';
          rowSel = '#compose2 .dbar';
          sendSel = '#send2';
          id = 2;
          await page.evaluate(() => (window.__bid = 'body2'));
        } else {
          await page.evaluate(() => (window.__bid = 'body1'));
          await page.locator('#send1').scrollIntoViewIfNeeded();
        }
        await pill(page, sel);
        await gen(panel);
        await page.waitForTimeout(100);
        const full = await page.evaluate(panelRect, id);
        const send = await page.evaluate(rectOf, sendSel);
        const row = await page.evaluate(rectOf, rowSel);
        const pr = await page.evaluate((s) => {
          const x = document.querySelector(`${s} [data-jotmail-pill]`).getBoundingClientRect();
          return { l: x.left, t: x.top, r: x.right, b: x.bottom };
        }, sel);
        assert.ok(!hit(full, send), 'full panel not over Send');
        assert.ok(!hit(full, row), 'full panel not over the toolbar row ' + JSON.stringify({ full, row }));
        assert.ok(!hit(full, pr), 'full panel not over the pill');
        assert.ok(full.t >= 0 && full.b <= vp.height, 'full panel inside the window');
        await panel.locator('button.insert').click();
        await page.waitForTimeout(100);
        const compact = await page.evaluate(panelRect, id);
        assert.ok(compact.h <= 44, 'compact is one line: ' + compact.h);
        assert.ok(!hit(compact, send), 'compact not over Send');
        assert.ok(!hit(compact, pr), 'compact not over the pill');
        for (const lr of await page.evaluate(lineRects)) assert.ok(!hit(compact, lr), 'compact not over body text ' + JSON.stringify({ compact, lr }));
      });
    }
    await page.setViewportSize({ width: 1280, height: 860 });

    await t.test('7: unedited model text is not learned, even in a fresh body and with a greeting around it; edited resend is', async () => {
      const panel = await setup(page, { body: '<br>', draftText: 'Thanks for sending the Q3 report, I received it and everything looks complete on my side.' });
      await pill(page);
      await gen(panel);
      await panel.locator('button.insert').click();
      await page.waitForTimeout(100);
      // like Undo send: a NEW body element with the same text
      await page.evaluate(() => {
        const old = document.getElementById('body1');
        const fresh = old.cloneNode(true);
        old.replaceWith(fresh);
      });
      await page.waitForTimeout(400);
      await page.click('#send1');
      await page.waitForTimeout(200);
      const n1 = (await page.evaluate(() => window.__sent)).filter((m) => m.type === 'styleExample').length;
      assert.equal(n1, 0, 'unedited model output in a fresh body: skipped');
      await page.evaluate(() => window.setBody1('<div>Hi Dana,</div><div>Thanks for sending the Q3 report, I received it and everything looks complete on my side.</div>'));
      await page.click('#send1');
      await page.waitForTimeout(200);
      assert.equal((await page.evaluate(() => window.__sent)).filter((m) => m.type === 'styleExample').length, 0, 'greeting + model text: skipped');
      await page.evaluate(() => {
        const old = document.getElementById('body1');
        const fresh = old.cloneNode(false);
        fresh.textContent = 'Hi Dana, I read it twice and I have two questions about the forecast table.';
        old.replaceWith(fresh);
      });
      await page.waitForTimeout(400);
      await page.click('#send1');
      await page.waitForTimeout(200);
      const ex = (await page.evaluate(() => window.__sent)).filter((m) => m.type === 'styleExample');
      assert.equal(ex.length, 1, 'her own words in a fresh body: learned');
    });

    await t.test('8: examples and drafts carry a one-way account tag, never the address', async () => {
      const panel = await setup(page, { body: '<div>Hi Riley, thanks a lot, I will read it this week.</div>' });
      const title = await page.title();
      const addr = title.match(/[\w.+-]+@[\w.-]+/)[0];
      const tag = crypto.createHash('sha256').update(addr.toLowerCase()).digest('hex').slice(0, 10);
      await pill(page);
      await gen(panel);
      await page.click('#send1');
      await page.waitForTimeout(300);
      const sent = await page.evaluate(() => window.__sent);
      const d = sent.find((m) => m.type === 'draft');
      const s = sent.find((m) => m.type === 'styleExample');
      assert.equal(d.payload.account, tag);
      assert.equal(s.account, tag);
      assert.ok(!JSON.stringify(sent.filter((m) => m.type !== 'draft')).includes(addr), 'address never sent');
    });

    await t.test('10: Esc while composing (IME) does not close; the Esc keyup after a close never reaches the page', async () => {
      const panel = await setup(page);
      await pill(page);
      await panel.locator('textarea.notes').click();
      await page.evaluate(() => {
        const ta = document.querySelector('[data-jotmail-host="1"]').shadowRoot.querySelector('textarea.notes');
        ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true, composed: true }));
        ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', keyCode: 229, bubbles: true, composed: true }));
      });
      assert.equal(await panel.locator('.panel').isVisible(), true, 'still open while composing');
      await page.evaluate(() => (window.__keysSeen = []));
      await page.keyboard.press('Escape');
      await panel.locator('.panel').waitFor({ state: 'hidden' });
      assert.deepEqual(await page.evaluate(() => window.__keysSeen), [], 'no Esc keydown or keyup reached the page');
    });

    await t.test('11: Undo restores only the typed part; the signature image is the same node', async () => {
      const panel = await setup(page, { body: BODY_SIG, settings: { pinned: true } });
      await pill(page);
      await gen(panel);
      await page.evaluate(() => (window.__logo = document.getElementById('logo')));
      const before = await page.evaluate(() => document.getElementById('body1').innerHTML);
      await panel.locator('button.replace').click();
      await panel.locator('button.undo').click();
      const r = await page.evaluate(() => ({ same: window.__logo === document.getElementById('logo'), html: document.getElementById('body1').innerHTML }));
      assert.equal(r.same, true);
      assert.equal(r.html, before);
    });

    await t.test('12: an Ollama ":cloud" model is not local in the privacy line', async () => {
      const panel = await setup(page, { settings: { backend: 'ollama', models: { ollama: 'gpt-oss:120b-cloud' } } });
      await pill(page);
      await panel.locator('select.backend option[value="ollama"]').waitFor({ state: 'attached' });
      await panel.locator('select.backend').selectOption('ollama');
      const line = await panel.locator('.privacy').innerText();
      assert.match(line, /Sends .* to Ollama's cloud service/);
      assert.doesNotMatch(line, /Stays on this Mac|past sent emails/);
    });
  } finally {
    await browser.close();
  }
});
