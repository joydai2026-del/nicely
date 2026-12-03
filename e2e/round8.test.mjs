// Round 8 browser tests.
//   A. Gmail's own "Press / for Help me write" hint inside an empty body is
//      not her text (real content script, fixture with Trusted Types CSP).
//   B. Sign-off setup row in the panel.
//   C. Real extension + real bridge: Options page (sidebar, Get started,
//      sign-off click-through, auto-save) and the "bridge is not running" help.
//
//   node --test e2e/round8.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { loadPlaywright, launch, launchPlain, startBridge, ROOT, SHOTS } from './helpers.mjs';

const GMAIL = 'https://mail.google.com/mail/u/0/#inbox/FMfcgzRound8';
const KS = fs.readFileSync(path.join(ROOT, 'extension', 'keyshield.js'), 'utf8');
// Like the manifest: the sign-off picker lib first, then the content script.
const CS = fs.readFileSync(path.join(ROOT, 'extension', 'lib', 'signoff-pick.js'), 'utf8') + '\n' + fs.readFileSync(path.join(ROOT, 'extension', 'content.js'), 'utf8');
const HINT_SPAN = '<span class="jKzJCd" contenteditable="false"><span><wbr></span><span class="nLqLGe"><span class="bxX nO" aria-hidden="true"><span class="k1rxSb">Press <span class="LbtP4e">/</span> for Help me write</span></span></span></span>';
const DRAFT = 'Hi Dana,\n\nCould you send me the deck by tomorrow?';

function adapterSrc(settings = {}, draftText = DRAFT, extra = {}) {
  const s = JSON.stringify({ backend: 'ollama', tone: 'professional', language: 'auto', length: 'short', pinned: true, learnStyle: true, examplesCloud: false, models: { ollama: 'arete' }, signoff: '', signoffOn: false, ...settings });
  return `(() => {
    window.__sent = [];
    const settings = ${s};
    const extra = ${JSON.stringify(extra)};
    window.__jotmailAdapter = { async send(m) {
      window.__sent.push(JSON.parse(JSON.stringify(m)));
      if (m.type === 'getSettings') return { ok: true, settings: JSON.parse(JSON.stringify(settings)), nameHint: extra.nameHint || '' };
      if (m.type === 'saveSettings') { Object.assign(settings, m.patch || {}); return { ok: true, settings: JSON.parse(JSON.stringify(settings)) }; }
      if (m.type === 'health') return extra.down ? { ok: false, error: extra.down } : { ok: true, data: { backends: { ollama: { ok: true } } } };
      if (m.type === 'draft') return extra.down ? { ok: false, error: extra.down } : { ok: true, data: { text: ${JSON.stringify(draftText)} + (settings.signoffOn && settings.signoff ? '\\n\\n' + settings.signoff : ''), subject: '', warnings: [], ms: 900 } };
      if (m.type === 'suggestedSignoff') return { ok: true, suggestion: extra.suggestion || '' };
      if (m.type === 'recentOutputs') return { ok: true, outputs: [] };
      return { ok: true };
    } };
  })();`;
}

async function inject(page, { settings, draftText, extra } = {}) {
  await page.evaluate(adapterSrc(settings, draftText, extra));
  await page.evaluate(KS);
  await page.evaluate(CS);
}

async function setupHint(page, opts = {}) {
  await page.goto('about:blank');
  await page.goto(GMAIL);
  await page.evaluate((o) => window.openHintCompose(o), { html: opts.html, dropsHint: !!opts.dropsHint });
  await inject(page, opts);
  const pill = page.locator('#compose4 [data-jotmail-pill]');
  await pill.locator('button').waitFor({ state: 'visible', timeout: 10000 });
  const id = await pill.getAttribute('data-jotmail-pill');
  return { panel: page.locator(`[data-jotmail-host="${id}"]`), pill: pill.locator('button') };
}

const body4 = (page) => page.evaluate(() => document.getElementById('body4').innerHTML);
const writeRow = (panel) => panel.locator('.row.writes button:not([hidden])').evaluateAll((bs) => bs.map((b) => `${b.textContent}${b.classList.contains('primary') ? '*' : ''}`));
async function gen(panel) {
  await panel.locator('button.gen').click();
  await panel.locator('.status', { hasText: 'Done in' }).waitFor({ timeout: 10000 });
}
const draftPayloads = (page) => page.evaluate(() => window.__sent.filter((m) => m.type === 'draft').map((m) => m.payload));

test('round 8 A: Gmail\'s "Help me write" hint is not her text', { timeout: 300000 }, async (t) => {
  const { pw } = loadPlaywright();
  const { browser, context } = await launchPlain(pw);
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const noCsp = async () => assert.deepEqual(await page.evaluate(() => window.__cspViolations), [], 'no Trusted Types / CSP violations');
  try {
    await t.test('1: an empty body with only the hint reads as empty: "(empty)", only Insert, nothing sent as her text', async () => {
      const { panel, pill } = await setupHint(page);
      assert.equal(await body4(page), HINT_SPAN + '<br>', 'fixture holds the exact Gmail markup');
      await pill.click();
      assert.equal(await panel.locator('.current').innerText(), 'Your text: (empty)');
      assert.equal((await pill.innerText()).trim(), 'Nicely', 'the compose button says the product name');
      assert.match(await panel.locator('.title').innerText(), /^\s*Nicely$/);
      assert.equal(await panel.locator('textarea.notes').getAttribute('placeholder'), 'Jot what you want to say');
      await panel.locator('textarea.notes').fill('ask dana for the deck');
      await gen(panel);
      assert.deepEqual(await writeRow(panel), ['Insert*', 'Try again', 'Copy']);
      const [p] = await draftPayloads(page);
      assert.equal(p.body, '', 'the hint is not sent as her draft');
      assert.doesNotMatch(JSON.stringify(p), /Help me write/);
      await noCsp();
    });

    await t.test('2: Insert keeps Gmail\'s hint node as is, replaces only the lone <br>, no blank line above; Undo restores exactly', async () => {
      const { panel, pill } = await setupHint(page);
      const before = await body4(page);
      await page.evaluate(() => (window.__hintNode = document.querySelector('#body4 .jKzJCd')));
      await pill.click();
      await panel.locator('textarea.notes').fill('ask dana for the deck');
      await gen(panel);
      await panel.locator('button.insert').click();
      const after = await page.evaluate(() => {
        const b = document.getElementById('body4');
        const kids = [...b.childNodes].map((n) => (n.nodeType === 1 ? n.tagName + (n.classList.contains('jKzJCd') ? '.hint' : '') + ':' + n.textContent : '#text'));
        const sel = getSelection();
        return { kids, same: b.querySelector('.jKzJCd') === window.__hintNode, hints: b.querySelectorAll('.jKzJCd').length, caretInHint: !!(sel.anchorNode && sel.anchorNode.parentElement && sel.anchorNode.parentElement.closest('.jKzJCd')) };
      });
      assert.equal(after.same, true, 'the very same hint node');
      assert.equal(after.hints, 1, 'not duplicated');
      assert.deepEqual(after.kids, ['SPAN.hint:Press / for Help me write', 'DIV:Hi Dana,', 'DIV:', 'DIV:Could you send me the deck by tomorrow?'], 'draft right after the hint, the lone <br> is gone, no blank line above');
      assert.equal(after.caretInHint, false, 'caret is never put inside the hint');
      await panel.locator('button.undo').click();
      assert.equal(await body4(page), before, 'Undo restores the body exactly');
      assert.equal(await page.evaluate(() => document.querySelector('#body4 .jKzJCd') === window.__hintNode), true);
      await noCsp();
    });

    await t.test('3: when Gmail drops its hint on input (as it does when she types), Undo still works and never brings back a copy of it', async () => {
      const { panel, pill } = await setupHint(page, { dropsHint: true });
      await pill.click();
      await panel.locator('textarea.notes').fill('ask dana for the deck');
      await gen(panel);
      await panel.locator('button.insert').click();
      assert.equal(await page.locator('#body4 .jKzJCd').count(), 0, 'the fixture removed its hint like Gmail');
      assert.match(await page.locator('#body4').innerText(), /^Hi Dana,/);
      await panel.locator('button.undo').click();
      assert.match(await panel.locator('.status').innerText(), /Undone/);
      assert.equal(await body4(page), '<br>', 'back to an empty body, no copied hint');
    });

    await t.test('4: hint plus her text: preview, request body, style capture on Send and edit check all ignore the hint', async () => {
      const typed = '<div>Please send me the deck by Friday for the board meeting.</div>';
      const { panel, pill } = await setupHint(page, { html: HINT_SPAN + typed });
      await pill.click();
      assert.equal(await panel.locator('.current').innerText(), 'Your text: Please send me the deck by Friday for the board meeting.');
      await gen(panel);
      const [p] = await draftPayloads(page);
      assert.equal(p.body, 'Please send me the deck by Friday for the board meeting.');
      // Gmail removes its hint between Generate and Replace: not an edit by her.
      await page.evaluate(() => document.querySelector('#body4 .jKzJCd').remove());
      await panel.locator('button.replace').click();
      assert.equal(await panel.locator('button.confirm-replace').count(), 0, 'no "Your text changed" question');
      assert.match(await page.locator('#body4').innerText(), /^Hi Dana,/);
      // Learning: what she sends never includes the hint.
      await page.evaluate((h) => (document.getElementById('body4').innerHTML = window.trustedTypes.createPolicy('t' + Math.random(), { createHTML: (s) => s }).createHTML(h)), HINT_SPAN + '<div>Thanks Dana, Thursday works for the board review.</div>');
      await page.click('#send4');
      await page.waitForTimeout(200);
      const learned = await page.evaluate(() => window.__sent.filter((m) => m.type === 'styleExample').map((m) => m.text));
      assert.deepEqual(learned, ['Thanks Dana, Thursday works for the board review.']);
      await noCsp();
    });

    await t.test('5: hint plus her text plus a Gmail signature: the three-way split skips the hint, Replace keeps the hint and signature', async () => {
      const sig = '<div><br></div><span class="gmail_signature_prefix">-- </span><br><div class="gmail_signature" data-smartmail="gmail_signature">Sam Example</div>';
      const { panel, pill } = await setupHint(page, { html: HINT_SPAN + '<div>rough note here</div>' + sig });
      await pill.click();
      assert.equal(await panel.locator('.current').innerText(), 'Your text: rough note here');
      await gen(panel);
      await panel.locator('button.replace').click();
      const out = await page.evaluate(() => {
        const b = document.getElementById('body4');
        return { hint: b.querySelectorAll('.jKzJCd').length, first: b.firstChild.className, sig: b.querySelector('.gmail_signature').textContent, text: b.innerText };
      });
      assert.equal(out.hint, 1);
      assert.equal(out.first, 'jKzJCd');
      assert.equal(out.sig, 'Sam Example');
      assert.doesNotMatch(out.text, /rough note here/);
    });

    await t.test('7 (review): hint before a wrapper with a "-- " signature line: still split there, Replace keeps the signature', async () => {
      const html = HINT_SPAN + '<div dir="ltr"><div>Hi there</div><div>-- </div><div>Jo Sig</div></div>';
      const { panel, pill } = await setupHint(page, { html });
      await pill.click();
      assert.equal(await panel.locator('.current').innerText(), 'Your text: Hi there');
      await gen(panel);
      await panel.locator('button.replace').click();
      const text = await page.locator('#body4').innerText();
      assert.match(text, /Could you send me the deck by tomorrow\?[\s\S]*--\s*\nJo Sig/);
    });

    await t.test('8 (review): hint nested in a wrapper: Undo never brings back a copy after Gmail drops it', async () => {
      const { panel, pill } = await setupHint(page, { html: '<div dir="ltr">' + HINT_SPAN + '<br></div>', dropsHint: true });
      await pill.click();
      await panel.locator('textarea.notes').fill('ask dana for the deck');
      await gen(panel);
      await panel.locator('button.insert').click();
      assert.equal(await page.locator('#body4 .jKzJCd').count(), 0);
      await panel.locator('button.undo').click();
      assert.match(await panel.locator('.status').innerText(), /Undone/);
      assert.equal(await page.locator('#body4 .jKzJCd').count(), 0, 'no copied hint');
      assert.doesNotMatch(await page.locator('#body4').innerText(), /Help me write/);
    });

    await t.test('6: a real non-editable chip with visible text (for example a person chip) is still her text', async () => {
      const chip = '<div>Ask <span contenteditable="false" data-hovercard-id="dana@example.com">Dana Lee</span> for the deck</div>';
      const { panel, pill } = await setupHint(page, { html: chip });
      await pill.click();
      assert.equal(await panel.locator('.current').innerText(), 'Your text: Ask Dana Lee for the deck');
    });
  } finally {
    await browser.close();
  }
});

// ---------- B: sign-off setup row in the panel ----------
const BODY_SIG = '<div dir="ltr"><div>can u send the deck</div><div><br></div><span class="gmail_signature_prefix">-- </span><br><div class="gmail_signature" data-smartmail="gmail_signature">Sam Example</div></div>';
async function setupInline(page, opts = {}) {
  await page.goto('about:blank');
  await page.goto(GMAIL);
  await page.evaluate((h) => window.setBody1(h), opts.body || BODY_SIG);
  await inject(page, opts);
  await page.locator('#inline-reply [data-jotmail-pill] button').waitFor({ state: 'visible', timeout: 10000 });
  return page.locator('[data-jotmail-host="1"]');
}

test('round 8 B: sign-off setup row', { timeout: 300000 }, async (t) => {
  const { pw } = loadPlaywright();
  const { browser, context } = await launchPlain(pw);
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const saved = () => page.evaluate(() => window.__sent.filter((m) => m.type === 'saveSettings').map((m) => m.patch));
  try {
    await t.test('1: chips, name prefilled from Gmail\'s account button (first name only), live preview; Save stores it and adds it to the draft on screen', async () => {
      const panel = await setupInline(page);
      await page.locator('#inline-reply [data-jotmail-pill] button').click();
      await gen(panel);
      const row = panel.locator('.sosetup');
      assert.equal(await row.isVisible(), true);
      const chips = await row.locator('.sochip').allInnerTexts();
      assert.deepEqual(chips, ['Best,', 'Thanks,', 'Best regards,', 'Kind regards,', 'Warm regards,', 'Cheers,', 'None', 'Other']);
      assert.equal(await row.locator('.sochip[aria-pressed="true"]').innerText(), 'Best,');
      assert.equal(await row.locator('input.soname').inputValue(), 'Sam', 'first name from "Google Account: Sam Example"');
      assert.match(await row.locator('.sopreview').textContent(), /Preview:\s*Best,\nSam/);
      assert.equal((await saved()).length, 0, 'nothing is saved before Save');
      // Name hint goes to the service worker (kept in this profile only).
      assert.deepEqual(await page.evaluate(() => window.__sent.filter((m) => m.type === 'setNameHint').map((m) => m.name)), ['Sam']);
      await row.locator('.sochip', { hasText: 'Kind regards,' }).click();
      assert.match(await row.locator('.sopreview').textContent(), /Kind regards,\nSam/);
      await row.locator('.sochip', { hasText: 'Other' }).click();
      await row.locator('input.soclose').fill('Talk soon,');
      assert.match(await row.locator('.sopreview').textContent(), /Talk soon,\nSam/);
      await row.locator('.sochip', { hasText: 'Thanks,' }).click();
      await row.locator('input.soname').fill('Alex');
      fs.mkdirSync(SHOTS, { recursive: true });
      const box = await panel.locator('.panel').boundingBox();
      await page.screenshot({ path: path.join(SHOTS, 'panel-signoff-setup.png'), clip: { x: box.x - 6, y: box.y - 6, width: box.width + 12, height: box.height + 12 } });
      await page.waitForTimeout(900); // a click right as the result lands is ignored on purpose
      await row.locator('button.sosave').click();
      assert.deepEqual((await saved()).at(-1), { signoff: 'Thanks,\nAlex', signoffOn: true, signoffDismissed: false });
      assert.ok((await panel.locator('textarea.preview').inputValue()).endsWith('\n\nThanks,\nAlex'), 'added to the draft on screen');
      assert.equal(await row.isVisible(), false, 'row goes away');
      assert.match(await panel.locator('.status').innerText(), /Sign-off saved/);
      // Later drafts get it too (the bridge adds it; the stub mimics that).
      await panel.locator('button.again').click();
      await panel.locator('.status', { hasText: 'Done in' }).waitFor();
      assert.ok((await panel.locator('textarea.preview').inputValue()).endsWith('\n\nThanks,\nAlex'));
      assert.equal(await row.isVisible(), false);
    });

    await t.test('2: "No sign-off" dismisses it for good', async () => {
      let panel = await setupInline(page);
      await page.locator('#inline-reply [data-jotmail-pill] button').click();
      await gen(panel);
      await panel.locator('.sosetup button.sonone').click();
      assert.deepEqual((await saved()).at(-1), { signoffDismissed: true, signoffOn: false });
      assert.equal(await panel.locator('.sosetup').isVisible(), false);
      panel = await setupInline(page, { settings: { signoffDismissed: true } });
      await page.locator('#inline-reply [data-jotmail-pill] button').click();
      await gen(panel);
      assert.equal(await panel.locator('.sosetup').isVisible(), false, 'not shown again');
    });

    await t.test('3: "None" with a name gives just the name; "None" with no name cannot be saved; the suggestion is one more chip', async () => {
      const panel = await setupInline(page, { extra: { suggestion: 'Cheers,\nSam' } });
      await page.evaluate(() => document.getElementById('acct').remove()); // no account name on the page
      await page.locator('#inline-reply [data-jotmail-pill] button').click();
      await gen(panel);
      const row = panel.locator('.sosetup');
      await row.locator('.sochip[data-kind="suggest"]').waitFor();
      assert.equal(await row.locator('.sochip[data-kind="suggest"]').innerText(), 'Suggested: Cheers, Sam');
      await row.locator('.sochip', { hasText: 'None' }).click();
      await row.locator('input.soname').fill('');
      assert.equal(await row.locator('button.sosave').isDisabled(), true);
      await row.locator('input.soname').fill('Alex');
      assert.match(await row.locator('.sopreview').textContent(), /Preview:\s*Alex$/);
      await row.locator('.sochip[data-kind="suggest"]').click();
      assert.match(await row.locator('.sopreview').textContent(), /Cheers,\nSam/);
      assert.equal(await row.locator('.sochip[aria-pressed="true"]').innerText(), 'Cheers,');
    });

    await t.test('4: the bridge is not running: one line, the install command with Copy, and Check again', async () => {
      const down = { code: 'BRIDGE_DOWN', message: 'The Nicely bridge is not running.', fix: 'Paste this in Terminal once. It starts the bridge now and every time you log in:', command: 'node /Applications/jotmail/bridge/server.js --install' };
      const panel = await setupInline(page, { extra: { down } });
      await page.locator('#inline-reply [data-jotmail-pill] button').click();
      await panel.locator('textarea.notes').fill('say thanks');
      await panel.locator('button.gen').click();
      const err = panel.locator('.error');
      await err.waitFor({ state: 'visible' });
      assert.match(await err.locator('b').innerText(), /bridge is not running/);
      assert.equal(await err.locator('.cmdrow code').innerText(), down.command);
      assert.equal(await err.locator('button.copycmd').count(), 1);
      assert.equal(await err.getByRole('button', { name: 'Check again' }).count(), 1);
      assert.doesNotMatch(await err.innerText(), /run:/, 'no command repeated in the words');
      await err.evaluate((e) => e.scrollIntoView({ block: 'end' }));
      const box = await panel.locator('.panel').boundingBox();
      await page.screenshot({ path: path.join(SHOTS, 'error-bridge-down.png'), clip: { x: box.x - 6, y: box.y - 6, width: box.width + 12, height: box.height + 12 } });
      await err.getByRole('button', { name: 'Check again' }).click();
      await panel.locator('.status', { hasText: 'Still not running' }).waitFor();
    });
  } finally {
    await browser.close();
  }
});

// ---------- C: Options page with the real extension and bridge ----------
test('round 8 C: Options page', { timeout: 400000 }, async (t) => {
  const PORT = 47936;
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jotmail-r8-cfg-'));
  const ollama = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ models: [{ name: 'arete:latest' }] }));
  });
  await new Promise((r) => ollama.listen(0, '127.0.0.1', r));
  // No claude/codex on PATH for this bridge: those rows say "Not installed".
  const env = { JOTMAIL_OLLAMA_URL: `http://127.0.0.1:${ollama.address().port}`, PATH: path.dirname(process.execPath) + ':/usr/bin:/bin', HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'jotmail-r8-home-')) };
  const { pw } = loadPlaywright();
  const one = await launch(pw);
  await one.sw.evaluate((port) => chrome.storage.local.set({ settings: { port } }), PORT);
  const opt = await one.context.newPage();
  opt.setDefaultTimeout(10000);
  let bridge = null;
  try {
    await t.test('1: bridge down: Get started step 1 shows one line, the command with Copy, Check again; steps not done', async () => {
      // First pair with the bridge once (Round 10: the extension learns the
      // install path only from a proven, paired bridge), then stop it.
      bridge = startBridge({ port: PORT, configDir, extraEnv: env });
      await bridge.ready;
      await opt.goto(`chrome-extension://${one.extId}/options.html`);
      await opt.waitForFunction(() => /Bridge is running/.test(document.getElementById('status').textContent), null, { timeout: 15000 });
      await opt.click('#pair');
      await opt.waitForFunction(() => /paired with this browser/.test(document.getElementById('status').textContent));
      await bridge.stop();
      await opt.click('#recheck');
      await opt.waitForFunction(() => /not running/.test(document.getElementById('status').textContent));
      assert.equal(await opt.isVisible('#installBox'), true);
      assert.match(await opt.textContent('#installCmd'), /bridge\/server\.js'? --port 47936 --install$/); // Round 10: a non-default port is in the command
      assert.match(await opt.textContent('#installWhy'), /Paste this in Terminal once/);
      assert.equal(await opt.isVisible('#copyInstall'), true);
      assert.equal(await opt.locator('#stepBridge.done').count(), 0);
      assert.equal(await opt.textContent('#stepBridge .step-state'), 'Not running');
      assert.equal(await opt.isDisabled('#pair'), true, 'Pair waits for step 1');
      await opt.screenshot({ path: path.join(SHOTS, 'options-bridge-down.png') });
    });

    await t.test('2: Get started checklist: bridge, pair, model, sign-off get done marks one by one', async () => {
      bridge = startBridge({ port: PORT, configDir, extraEnv: env });
      await bridge.ready;
      await opt.click('#recheck');
      await opt.locator('#stepBridge.done').waitFor();
      assert.equal(await opt.isVisible('#installBox'), false);
      // Paired in step 1: still paired after the restart; Pair says so.
      await opt.locator('#stepPair.done').waitFor();
      await opt.click('#pair');
      await opt.waitForFunction(() => document.getElementById('pairMsg').textContent === 'This browser is already paired. Nothing to do.');
      // Round 9: no built-in model name. Step 3 lists the models Ollama has; one click picks one.
      assert.equal(await opt.locator('#stepModel.done').count(), 0);
      await opt.click('#stepModel input[name="olmodel"][value="arete:latest"]');
      await opt.locator('#stepModel.done').waitFor();
      assert.match(await opt.textContent('#modelNow'), /Now: Local \(arete:latest\) \(Ready\)/);
      assert.equal(await opt.textContent('#stepSignoff .step-state'), 'Not set');
      assert.equal(await opt.textContent('#navCount'), '3/4');
      // Step 4 is one click away: it opens Writing.
      await opt.click('#stepSignoff button[data-go="writing"]');
      await opt.locator('section[data-section="writing"]').waitFor({ state: 'visible' });
      assert.equal(new URL(opt.url()).hash, '#writing');
      await opt.click('#signoffChips label.chip:has(input[value="Best regards,"])');
      await opt.fill('#signoffName', 'Alex');
      assert.equal(await opt.textContent('#signoffPreview'), 'Best regards,\nAlex');
      await opt.click('#signoffSave');
      await opt.waitForFunction(() => /Sign-off saved/.test(document.getElementById('saved').textContent));
      const st = await one.sw.evaluate(async () => (await chrome.storage.local.get('settings')).settings);
      assert.equal(st.signoff, 'Best regards,\nAlex');
      assert.equal(st.signoffOn, true);
      await opt.evaluate(() => (location.hash = 'start'));
      await opt.locator('#stepSignoff.done').waitFor();
      assert.equal(await opt.textContent('#navCount'), '✓');
      await opt.waitForTimeout(400);
      await opt.screenshot({ path: path.join(SHOTS, 'options-get-started.png') });
    });

    await t.test('3: sidebar: one section at a time, deep link by hash, keyboard reachable', async () => {
      await opt.goto(`chrome-extension://${one.extId}/options.html#models`);
      await opt.locator('#models .mrow[data-backend="claude"]').waitFor();
      const visible = await opt.evaluate(() => [...document.querySelectorAll('main section')].filter((s) => !s.hidden).map((s) => s.dataset.section));
      assert.deepEqual(visible, ['models']);
      assert.equal(await opt.title(), 'Nicely settings');
      assert.equal(await opt.getAttribute('nav .brand img', 'alt'), 'Nicely');
      assert.equal(await opt.getAttribute('nav a[data-nav="models"]', 'aria-current'), 'page');
      await opt.locator('#models .mrow[data-backend="ollama"] .word', { hasText: 'Ready' }).waitFor();
      await opt.setViewportSize({ width: 900, height: 860 });
      await opt.waitForTimeout(500);
      await opt.evaluate(() => document.getElementById('saved').classList.remove('show'));
      await opt.waitForTimeout(300);
      await opt.screenshot({ path: path.join(SHOTS, 'options-models.png') });
      const scroll = await opt.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
      assert.equal(scroll, true, 'no sideways scrolling at 900 px');
      await opt.setViewportSize({ width: 1280, height: 860 });
      // Keyboard: Tab to the Advanced link and press Enter.
      await opt.focus('nav a[data-nav="privacy"]');
      await opt.keyboard.press('Tab');
      await opt.keyboard.press('Enter');
      await opt.locator('section[data-section="advanced"]').waitFor({ state: 'visible' });
    });

    await t.test('4: settings save on change with a "Saved" note (no page-wide Save button)', async () => {
      await opt.goto(`chrome-extension://${one.extId}/options.html#writing`);
      assert.equal(await opt.locator('#save').count(), 0, 'no global Save button');
      await opt.click('#toneChips label.chip:has(input[value="warm"])');
      await opt.waitForFunction(() => /Default tone: Warm/.test(document.getElementById('saved').textContent));
      await opt.click('#lengthChips label.chip:has(input[value="medium"])');
      await opt.waitForFunction(() => /Default length: Medium/.test(document.getElementById('saved').textContent));
      await opt.click('#styleDetails summary');
      await opt.fill('#style', 'No exclamation marks.');
      await opt.locator('#style').blur();
      await opt.waitForFunction(() => /Writing preferences saved/.test(document.getElementById('saved').textContent));
      await opt.evaluate(() => (location.hash = 'advanced'));
      await opt.fill('#m_openrouter', 'some/model');
      await opt.locator('#m_openrouter').blur();
      await opt.waitForFunction(() => /Model name saved/.test(document.getElementById('saved').textContent));
      await opt.evaluate(() => (location.hash = 'privacy'));
      await opt.click('label.toggle:has(#examplesCloud)');
      await opt.waitForFunction(() => /Examples will also go to cloud models/.test(document.getElementById('saved').textContent));
      const st = await one.sw.evaluate(async () => (await chrome.storage.local.get('settings')).settings);
      assert.equal(st.tone, 'warm');
      assert.equal(st.length, 'medium');
      assert.equal(st.style, 'No exclamation marks.');
      assert.equal(st.models.openrouter, 'some/model');
      assert.equal(st.examplesCloud, true);
      // Advanced shows the background bridge commands with Copy.
      await opt.evaluate(() => (location.hash = 'advanced'));
      assert.match(await opt.textContent('#bgCmds'), /--status[\s\S]*--pair-window[\s\S]*--uninstall/);
      // No personal names anywhere on the page.
      assert.doesNotMatch(await opt.content(), /\bJoy\b/);
    });
  } finally {
    await one.context.close();
    if (bridge) await bridge.stop();
    await new Promise((r) => ollama.close(r));
  }
});
