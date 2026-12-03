// Round 12 (speed): the local model is asked to load as soon as a compose
// window shows, before the Nicely panel is opened. Real unpacked extension,
// real bridge, temp config folder, port 47982. Ollama is a tiny local stand-in
// that only records what it is asked. Made-up data only.
//
//   node --test e2e/round12.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { loadPlaywright, launch, startBridge, ROOT, CSP } from './helpers.mjs';

const PORT = 47982;
const GMAIL = 'https://mail.google.com/mail/u/0/#inbox';
const FIXTURE = fs.readFileSync(path.join(ROOT, 'docs', 'store', 'assets', 'fixture', 'webmail.html'), 'utf8');

function fakeOllama() {
  const loads = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      if (req.url === '/api/generate') loads.push(JSON.parse(body || '{}'));
      res.setHeader('Content-Type', 'application/json');
      res.end(req.url === '/api/tags' ? JSON.stringify({ models: [{ name: 'tiny:latest', size: 1e9, details: { parameter_size: '1B' } }] }) : '{}');
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ loads, url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) })));
}

test('round 12: a compose window alone asks the bridge to load the local model', { timeout: 120000 }, async () => {
  const ollama = await fakeOllama();
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nicely-e2e-r12-'));
  const bridge = startBridge({ port: PORT, configDir, extraEnv: { JOTMAIL_OLLAMA_URL: ollama.url } });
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
    const setBackend = (backend) => one.sw.evaluate(async (b) => {
      const s = (await chrome.storage.local.get('settings')).settings || {};
      await chrome.storage.local.set({ settings: { ...s, backend: b, models: { ...(s.models || {}), ollama: 'tiny' }, learnStyle: false } });
    }, backend);

    // A cloud model is the saved choice: a compose window loads nothing.
    await setBackend('fake');
    ollama.loads.length = 0;
    let page = await one.context.newPage();
    await page.goto(GMAIL);
    await page.locator('#compose1 [data-jotmail-pill] button').waitFor({ state: 'visible', timeout: 15000 });
    await page.waitForTimeout(1500);
    assert.equal(ollama.loads.length, 0, 'no load when Local is not the saved model');
    await page.close();

    // Local is the saved choice: the load is asked for with the panel still closed.
    await setBackend('ollama');
    page = await one.context.newPage();
    await page.goto(GMAIL);
    await page.locator('#compose1 [data-jotmail-pill] button').waitFor({ state: 'visible', timeout: 15000 });
    const t0 = Date.now();
    while (!ollama.loads.length && Date.now() - t0 < 8000) await page.waitForTimeout(100);
    assert.equal(ollama.loads.length, 1, 'one load request');
    assert.equal(ollama.loads[0].model, 'tiny');
    assert.equal(ollama.loads[0].keep_alive, '30m');
    assert.equal('prompt' in ollama.loads[0], false, 'a load only: nothing to write');
    assert.equal(await page.locator('[data-jotmail-host="1"] .panel').isVisible().catch(() => false), false, 'the panel was never opened');
    assert.match(bridge.log(), /"event":"warm".*"reason":"compose"/);
    await page.close();
  } finally {
    await one.context.close().catch(() => {});
    await bridge.stop();
    await ollama.close();
  }
});
