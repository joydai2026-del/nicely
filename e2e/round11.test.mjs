// Round 11: while a draft is being written, the "Writing with ..." status
// line is inside the panel's visible box. Real unpacked extension, real
// bridge (fake backend, slowed down), temp config folder, port 47981.
// Made-up data only (the store fixture: Alex Rivera writing to Sam Lee).
//
//   node --test e2e/round11.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadPlaywright, launch, startBridge, ROOT, CSP } from './helpers.mjs';

const PORT = 47981;
const GMAIL = 'https://mail.google.com/mail/u/0/#inbox';
const FIXTURE = fs.readFileSync(path.join(ROOT, 'docs', 'store', 'assets', 'fixture', 'webmail.html'), 'utf8');
const SIG = '<span class="gmail_signature_prefix">-- </span><br><div dir="ltr" class="gmail_signature" data-smartmail="gmail_signature"><div dir="ltr"><b>Alex Rivera</b><br>Program Manager</div></div>';
const NOTES = 'cant make thursday, kid is sick. move to next tues 2pm? will send the deck before';

// Status line box against the panel's visible box (inside its border), the
// panel's scroll state, and what has focus inside the panel.
function measure(host) {
  const root = host.shadowRoot;
  const panel = root.querySelector('.panel');
  const st = root.querySelector('.status');
  const p = panel.getBoundingClientRect();
  const s = st.getBoundingClientRect();
  const a = root.activeElement;
  return {
    text: st.textContent,
    hidden: st.hidden,
    status: { top: s.top, bottom: s.bottom, height: s.height },
    panel: { top: p.top + panel.clientTop, bottom: p.top + panel.clientTop + panel.clientHeight },
    scrollHeight: panel.scrollHeight,
    clientHeight: panel.clientHeight,
    innerHeight: window.innerHeight,
    focus: a ? a.className : null,
    pageScroll: document.scrollingElement.scrollTop,
  };
}

function assertInside(m, label) {
  assert.equal(m.hidden, false, `${label}: status shown`);
  assert.ok(m.status.height > 0, `${label}: status has a height`);
  assert.ok(m.status.top >= m.panel.top - 0.5 && m.status.bottom <= m.panel.bottom + 0.5, `${label}: status ${JSON.stringify(m.status)} inside panel ${JSON.stringify(m.panel)}`);
  assert.ok(m.status.top >= 0 && m.status.bottom <= m.innerHeight, `${label}: status inside the window`);
}

test('round 11: "Writing with ..." stays visible in the panel while generating', { timeout: 180000 }, async (t) => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nicely-e2e-r11-'));
  const bridge = startBridge({ port: PORT, configDir, extraEnv: { JOTMAIL_FAKE_DELAY_MS: '2500' } });
  await bridge.ready;
  const { pw } = loadPlaywright();
  const one = await launch(pw);
  try {
    await one.context.route('https://mail.google.com/**', (route) =>
      route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', headers: { 'Content-Security-Policy': CSP }, body: FIXTURE }));
    await one.sw.evaluate((port) => chrome.storage.local.set({ settings: { port } }), PORT);
    const opt = await one.context.newPage();
    await opt.goto(`chrome-extension://${one.extId}/options.html`);
    await opt.waitForFunction(() => /Bridge is running/.test(document.getElementById('status').textContent), null, { timeout: 15000 });
    await opt.click('#pair');
    await opt.waitForFunction(() => document.getElementById('pairMsg').textContent === 'Paired.', null, { timeout: 10000 });
    await opt.close();
    await one.sw.evaluate(async () => {
      const s = (await chrome.storage.local.get('settings')).settings || {};
      await chrome.storage.local.set({ settings: { ...s, backend: 'fake', signoff: 'Best,\nAlex', signoffOn: true, signoffDismissed: true, tone: 'professional', length: 'short', learnStyle: false, pinned: false } });
    });

    for (const [w, h] of [[1280, 800], [1280, 1100]]) {
      await t.test(`${w}x${h}: status line inside the panel while writing, and after`, async () => {
        const page = await one.context.newPage();
        try {
          await page.setViewportSize({ width: w, height: h });
          await page.goto(GMAIL);
          await page.evaluate((html) => window.setBody(html), `<div dir="ltr"><br clear="all"><div><br></div>${SIG}</div>`);
          const pill = page.locator('#compose1 [data-jotmail-pill] button');
          await pill.waitFor({ state: 'visible', timeout: 15000 });
          await pill.click();
          const host = page.locator('[data-jotmail-host="1"]');
          const panel = host.locator('.panel');
          await panel.waitFor({ state: 'visible' });
          await panel.locator('textarea.notes').fill(NOTES);
          // The fake model is picked (settings load after the panel opens).
          await panel.locator('select.backend option[value="fake"]').waitFor({ state: 'attached', timeout: 10000 });
          await panel.locator('select.backend').selectOption('fake');
          const pageScroll = await page.evaluate(() => document.scrollingElement.scrollTop);
          await panel.locator('button.gen').click();
          // Measured at once: the status line is set in the click handler, and
          // any later layout pass (page mutation, 3 s fallback) would hide the bug.
          const early = await host.evaluate(measure);
          assert.match(early.text, /^Writing with Fake/);
          assertInside(early, 'right after Generate');
          await panel.locator('.status', { hasText: /Writing with .* 1 s/ }).waitFor({ timeout: 3000 });
          const ticking = await host.evaluate(measure);
          assertInside(ticking, 'while the timer ticks');
          // Generate is disabled while writing, so Chromium may drop focus from it
          // (as before this fix); focus must not go anywhere else.
          for (const m of [early, ticking]) assert.ok(['act primary gen', null].includes(m.focus), `focus did not move elsewhere (got ${m.focus})`);
          assert.equal(ticking.pageScroll, pageScroll, 'the page itself did not scroll');
          await panel.locator('.status', { hasText: 'Done in' }).waitFor({ timeout: 15000 });
          assert.equal(await panel.locator('textarea.preview').isVisible(), true, 'draft shows as before');
          // Insert, then the compact one-line panel is still placed beside the pill.
          await panel.locator('.row.writes button.act.primary').click();
          await panel.locator('.status', { hasText: 'Undo' }).waitFor({ timeout: 5000 });
          assert.equal(await panel.evaluate((el) => el.classList.contains('compact')), true, 'compact after insert');
          const compact = await host.evaluate(measure);
          assertInside(compact, 'compact after insert');
        } finally {
          await page.close();
        }
      });
    }
  } finally {
    await one.context.close();
    await bridge.stop();
  }
});
