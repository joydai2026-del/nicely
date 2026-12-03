#!/usr/bin/env node
// Makes the five Chrome Web Store screenshots (1280x800 PNG) in docs/store/assets/.
// Made-up data only: Alex Rivera writing to Sam Lee, a stand-in Ollama server
// with a fixed reply, stand-in claude/codex commands, a temp bridge on port
// 47971 and a temp config folder. Nothing from this machine is shown.
//
//   node scripts/make-store-screenshots.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { loadPlaywright, launch, startBridge, CSP } from '../e2e/helpers.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'docs', 'store', 'assets');
const FIXTURE = fs.readFileSync(path.join(OUT, 'fixture', 'webmail.html'), 'utf8');
const PORT = 47971;
const GMAIL = 'https://mail.google.com/mail/u/0/#inbox';
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));

const REPLY = 'Hi Sam,\n\nCould the report draft come by Wednesday? Thank you again for the fast turnaround last time. It made a real difference.\n\nBest,\nAlex';
const NOTES = 'ask sam if the report draft can come by wednesday, thank him for the fast turnaround';
const ROUGH = 'hey sam, can u send the report<br>draft by wed? thx for being so<br>quick last time';
const SIG = '<span class="gmail_signature_prefix">-- </span><br><div dir="ltr" class="gmail_signature" data-smartmail="gmail_signature"><div dir="ltr"><b>Alex Rivera</b><br>Program Manager</div></div>';

// ---- stand-ins ----
const bin = tmp('nicely-shots-bin-');
const flags = tmp('nicely-shots-flags-');
const fakeClaude = path.join(bin, 'claude');
fs.writeFileSync(fakeClaude, `#!/bin/sh\nif [ "$1" = auth ] && [ "$2" = status ]; then echo '{"loggedIn": true}'; exit 0; fi\nexit 1\n`, { mode: 0o755 });
const fakeCodex = path.join(bin, 'codex');
fs.writeFileSync(fakeCodex, `#!/bin/sh\nif [ "$1" = login ] && [ "$2" = status ]; then echo 'Not logged in'; exit 1; fi\nexit 1\n`, { mode: 0o755 });

const ollama = http.createServer((req, res) => {
  let b = '';
  req.on('data', (d) => (b += d));
  req.on('end', () => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.url.startsWith('/api/tags')) {
      return res.end(JSON.stringify({ models: [
        { name: 'llama3.2:latest', size: 2019393189, details: { family: 'llama', parameter_size: '3.2B' } },
        { name: 'gemma2:9b', size: 5443143000, details: { family: 'gemma2', parameter_size: '9.2B' } },
      ] }));
    }
    if (req.url.startsWith('/api/chat')) return setTimeout(() => res.end(JSON.stringify({ message: { role: 'assistant', content: REPLY }, done: true })), 1800);
    res.end('{}');
  });
});

async function main() {
  await new Promise((r) => ollama.listen(0, '127.0.0.1', r));
  const configDir = tmp('nicely-shots-cfg-');
  fs.writeFileSync(path.join(configDir, 'config.json'), JSON.stringify({ paths: { claude: fakeClaude, codex: fakeCodex } }), { mode: 0o600 });
  const env = { JOTMAIL_FAKE_CONNECT: '1', JOTMAIL_OLLAMA_URL: `http://127.0.0.1:${ollama.address().port}`, JOTMAIL_OLLAMA_APPS: '', PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`, HOME: tmp('nicely-shots-home-') };
  const bridge = startBridge({ port: PORT, configDir, fake: false, extraEnv: env });
  await bridge.ready;
  const { pw } = loadPlaywright();
  const one = await launch(pw);
  try {
    // Our own mail page for every Gmail URL (later route wins over the helper's).
    await one.context.route('https://mail.google.com/**', (route) =>
      route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', headers: { 'Content-Security-Policy': CSP }, body: FIXTURE }));
    await one.sw.evaluate((port) => chrome.storage.local.set({ settings: { port } }), PORT);
    const opt = await one.context.newPage();
    await opt.setViewportSize({ width: 1280, height: 800 });
    await opt.goto(`chrome-extension://${one.extId}/options.html`);
    await opt.waitForFunction(() => /Bridge is running/.test(document.getElementById('status').textContent), null, { timeout: 15000 });
    await opt.click('#pair');
    await opt.waitForFunction(() => document.getElementById('pairMsg').textContent === 'Paired.');
    const patch = (p) => one.sw.evaluate(async (p) => {
      const s = (await chrome.storage.local.get('settings')).settings || {};
      await chrome.storage.local.set({ settings: { ...s, ...p, models: { ...(s.models || {}), ...(p.models || {}) } } });
    }, p);
    await patch({ backend: 'ollama', models: { ollama: 'llama3.2:latest' }, signoff: 'Best,\nAlex', signoffOn: true, signoffDismissed: true, tone: 'professional', length: 'short', learnStyle: true, pinned: true });

    // ---- shot 4: Options > Get started > Connect a model ----
    await opt.reload();
    await opt.waitForFunction(() => /Bridge is running/.test(document.getElementById('status').textContent), null, { timeout: 15000 });
    const word = (id) => opt.locator(`#models .mrow[data-backend="${id}"] .word`);
    await word('ollama').filter({ hasText: /Ready|Pick a model/ }).waitFor({ timeout: 15000 });
    await word('claude').filter({ hasText: 'Connected' }).waitFor({ timeout: 15000 });
    await opt.locator('#wizard').scrollIntoViewIfNeeded();
    await opt.evaluate(() => { const w = document.getElementById('wizard'); window.scrollTo(0, w.getBoundingClientRect().top + window.scrollY - 150); document.getElementById('saved').classList.remove('show'); });
    await opt.waitForTimeout(500);
    await opt.screenshot({ path: path.join(OUT, 'store-4-connect-a-model.png') });
    await opt.close();

    // ---- panel shots ----
    const openPanel = async (body) => {
      const page = await one.context.newPage();
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.goto(GMAIL);
      await page.evaluate((h) => window.setBody(h), body);
      const pill = page.locator('#compose1 [data-jotmail-pill] button');
      await pill.waitFor({ state: 'visible', timeout: 15000 });
      await pill.click();
      const panel = page.locator('[data-jotmail-host="1"]');
      await panel.locator('.panel').waitFor({ state: 'visible' });
      await panel.locator('select.backend').selectOption('ollama');
      return { page, panel };
    };
    const settle = (page) => page.waitForTimeout(600);

    // 1: button + panel, notes typed
    {
      const { page, panel } = await openPanel('<br>');
      await panel.locator('textarea.notes').fill(NOTES);
      await page.mouse.move(5, 5);
      await settle(page);
      await page.screenshot({ path: path.join(OUT, 'store-1-button-and-panel.png') });
      // 2: after Generate
      await panel.locator('button.gen').click();
      await panel.locator('.status', { hasText: 'Done in' }).waitFor({ timeout: 20000 });
      await page.mouse.move(5, 5);
      await settle(page);
      await page.screenshot({ path: path.join(OUT, 'store-2-notes-to-draft.png') });
      await page.close();
    }
    // 3: rough text + signature, Replace my text
    {
      const { page, panel } = await openPanel(`<div dir="ltr">${ROUGH}<br clear="all"><div><br></div>${SIG}</div>`);
      await panel.locator('button.gen').click();
      await panel.locator('.status', { hasText: 'Done in' }).waitFor({ timeout: 20000 });
      await panel.locator('button.act.replace').waitFor({ state: 'visible' });
      await page.mouse.move(5, 5);
      await settle(page);
      await page.screenshot({ path: path.join(OUT, 'store-3-replace-keeps-signature.png') });
      await page.close();
    }
    // 5: privacy line, zoomed 1.5x through the browser (sharp, not a stretched image)
    {
      const { page, panel } = await openPanel('<br>');
      await panel.locator('textarea.notes').fill(NOTES);
      const cdp = await one.context.newCDPSession(page);
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: 853, height: 533, deviceScaleFactor: 1.5, mobile: false });
      await page.waitForTimeout(900);
      const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(path.join(OUT, 'store-5-privacy-line.png'), Buffer.from(shot.data, 'base64'));
      await page.close();
    }
  } finally {
    await one.context.close().catch(() => {});
    await bridge.stop();
    await new Promise((r) => ollama.close(r));
  }
}

main().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
