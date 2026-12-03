// Round 9 browser tests: the connect wizard.
//   A. Real extension + real bridge: Options > Get started, step 3 "Connect a
//      model", through three states: nothing connected, Ollama with a model
//      list (one click picks one), all connected (Sign in flips to Connected
//      by itself), plus the suggested default.
//   B. Real extension, no bridge ever seen: the installer link first, the
//      Terminal command folded away.
//   C. Gmail panel (content script with a stand-in service worker): no model
//      ready gives one line and "Connect a model"; OpenRouter is not offered
//      without a key; the installer link when no bridge was ever seen.
//
//   node --test e2e/round9.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { loadPlaywright, launch, launchPlain, startBridge, ROOT, SHOTS } from './helpers.mjs';

const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const NODE_DIR = path.dirname(process.execPath);

// ---------- A ----------
test('round 9 A: connect wizard with the real extension and bridge', { timeout: 400000 }, async (t) => {
  const PORT = 47951;
  const configDir = tmp('nicely-r9-cfg-');
  const flags = tmp('nicely-r9-flags-');
  const bin = tmp('nicely-r9-bin-');
  // Stand-ins for the claude and codex commands; signed in when a flag file exists.
  const fakeClaude = path.join(bin, 'claude');
  fs.writeFileSync(fakeClaude, `#!/bin/sh\nif [ "$1" = auth ] && [ "$2" = status ]; then if [ -f '${flags}/claude' ]; then echo '{"loggedIn": true}'; else echo '{"loggedIn": false}'; fi; exit 0; fi\nexit 1\n`, { mode: 0o755 });
  const fakeCodex = path.join(bin, 'codex');
  fs.writeFileSync(fakeCodex, `#!/bin/sh\nif [ "$1" = login ] && [ "$2" = status ]; then if [ -f '${flags}/codex' ]; then echo 'Logged in using ChatGPT'; exit 0; fi; echo 'Not logged in'; exit 1; fi\nexit 1\n`, { mode: 0o755 });
  const setPaths = (claude, codex) => {
    const f = path.join(configDir, 'config.json');
    const cfg = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : {};
    fs.writeFileSync(f, JSON.stringify({ ...cfg, paths: { claude, codex } }), { mode: 0o600 });
  };
  setPaths(path.join(bin, 'no-claude'), path.join(bin, 'no-codex'));
  // Stand-in Ollama: "down" (connection dropped) or a list of models.
  let ollamaModels = null;
  const ollama = http.createServer((req, res) => {
    if (!ollamaModels) return req.socket.destroy();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ models: ollamaModels }));
  });
  await new Promise((r) => ollama.listen(0, '127.0.0.1', r));
  const env = { JOTMAIL_FAKE_CONNECT: '1', JOTMAIL_OLLAMA_URL: `http://127.0.0.1:${ollama.address().port}`, JOTMAIL_OLLAMA_APPS: '', PATH: `${NODE_DIR}:/usr/bin:/bin`, HOME: tmp('nicely-r9-home-') };
  const bridge = startBridge({ port: PORT, configDir, fake: false, extraEnv: env });
  await bridge.ready;
  const { pw } = loadPlaywright();
  const one = await launch(pw);
  await one.sw.evaluate((port) => chrome.storage.local.set({ settings: { port } }), PORT);
  const opt = await one.context.newPage();
  opt.setDefaultTimeout(10000);
  const saved = async () => (await one.sw.evaluate(() => chrome.storage.local.get('settings'))).settings;
  const card = (id) => opt.locator(`#models .mrow[data-backend="${id}"]`);
  const word = (id) => card(id).locator('.word');
  const shot = async (name) => {
    await opt.evaluate(() => document.getElementById('saved').classList.remove('show'));
    await opt.waitForTimeout(300);
    await opt.screenshot({ path: path.join(SHOTS, name), fullPage: true });
  };
  try {
    await opt.goto(`chrome-extension://${one.extId}/options.html`);
    await opt.waitForFunction(() => /Bridge is running/.test(document.getElementById('status').textContent), null, { timeout: 15000 });
    await opt.click('#pair');
    await opt.waitForFunction(() => document.getElementById('pairMsg').textContent === 'Paired.');

    await t.test('1: nothing connected: each card is optional, has one next step, and nothing nags', async () => {
      await word('ollama').filter({ hasText: 'Optional' }).waitFor();
      assert.equal(await opt.locator('#stepModel #wizard').count(), 1, 'the cards sit in Get started, step 3');
      assert.equal(await word('claude').textContent(), 'Not installed');
      assert.equal(await word('codex').textContent(), 'Not installed');
      assert.equal(await card('ollama').locator('a', { hasText: 'Get Ollama' }).getAttribute('href'), 'https://ollama.com/download');
      assert.match(await card('ollama').locator('.why').innerText(), /Free and private.*Skip this if you use Claude or Codex/s);
      assert.equal(await card('claude').locator('a').getAttribute('href'), 'https://code.claude.com/docs/en/setup');
      assert.equal(await card('codex').locator('a').getAttribute('href'), 'https://developers.openai.com/codex/cli');
      assert.match(await card('claude').locator('.why').innerText(), /^Optional\./);
      for (const id of ['ollama', 'claude', 'codex']) {
        assert.equal(await card(id).locator('label.pick').isVisible(), false, `${id}: nothing to "use" yet`);
        assert.ok((await card(id).getByRole('button', { name: 'Check again' }).count()) === 1, `${id}: Check again`);
      }
      assert.match(await opt.textContent('#wizNext'), /Connect at least one model below\. Each one is optional; one is enough\./);
      assert.equal(await opt.locator('#models details.more').getAttribute('open'), null, 'OpenRouter folded under More');
      assert.match(await opt.locator('#models details.more summary').innerText(), /More: OpenRouter/);
      assert.equal(await opt.locator('#stepModel.done').count(), 0);
      await shot('wizard-nothing-connected.png');
    });

    await t.test('2: Ollama running: its models as rows, a suggested pick, one click saves it and step 3 is done', async () => {
      ollamaModels = [
        { name: 'qwen2.5:14b', size: 8988124069, details: { family: 'qwen2', parameter_size: '14.8B' } },
        { name: 'llama3.2:latest', size: 2019393189, details: { family: 'llama', parameter_size: '3.2B' } },
        { name: 'nomic-embed-text:latest', size: 274302450, details: { family: 'nomic-bert', parameter_size: '137M' } },
      ];
      await card('ollama').getByRole('button', { name: 'Check again' }).click();
      await word('ollama').filter({ hasText: 'Pick a model' }).waitFor();
      const rows = card('ollama').locator('.olist label');
      assert.equal(await rows.count(), 2, 'the embedding model is not offered');
      assert.match(await rows.nth(1).innerText(), /llama3\.2:latest\s+3\.2B, 2 GB\s+Suggested/);
      assert.equal(await card('ollama').locator('.badge', { hasText: 'Suggested' }).count(), 1);
      await shot('wizard-ollama-models.png');
      await card('ollama').locator('input[name="olmodel"][value="llama3.2:latest"]').click();
      await word('ollama').filter({ hasText: 'Ready' }).waitFor();
      assert.equal((await saved()).models.ollama, 'llama3.2:latest', 'no typing: the click saved it');
      await opt.locator('#stepModel.done').waitFor();
      assert.match(await opt.textContent('#wizNext'), /Done\. Drafts are written with Local/);
      assert.equal(await card('ollama').locator('label.pick span').textContent(), 'In use');
    });

    await t.test('3: Claude and Codex: Sign in opens the sign-in, the card turns Connected by itself; all connected', async () => {
      setPaths(fakeClaude, fakeCodex);
      fs.writeFileSync(path.join(flags, 'codex'), '');
      await opt.click('#recheck');
      await word('claude').filter({ hasText: 'Sign in needed' }).waitFor();
      assert.equal(await word('codex').textContent(), 'Connected');
      await card('claude').locator('button[data-connect="claude"]', { hasText: 'Sign in to Claude' }).click();
      await opt.waitForFunction(() => /A Terminal window opened/.test(document.getElementById('connMsg').textContent));
      assert.ok(fs.existsSync(path.join(configDir, 'fake-connect.jsonl')), 'the sign-in launcher ran');
      fs.writeFileSync(path.join(flags, 'claude'), ''); // she finished signing in
      await word('claude').filter({ hasText: 'Connected' }).waitFor({ timeout: 20000 });
      await opt.waitForFunction(() => /Claude is connected/.test(document.getElementById('connMsg').textContent));
      for (const id of ['claude', 'codex']) assert.equal(await card(id).locator('label.pick span').textContent(), 'Use this one');
      await shot('wizard-all-connected.png');
      // "Use this one" makes it the default.
      await card('codex').locator('label.pick').click();
      await opt.waitForFunction(() => /Default model set to Codex/.test(document.getElementById('saved').textContent));
      assert.equal((await saved()).backend, 'codex');
      assert.equal(await card('codex').locator('label.pick span').textContent(), 'In use');
    });

    await t.test('4: the default is not ready: privacy-first suggestion (Local, then Claude, then Codex), one click', async () => {
      // Her default is Local, but its model is gone; Claude and Codex are ready.
      await one.sw.evaluate(async () => {
        const s = (await chrome.storage.local.get('settings')).settings;
        await chrome.storage.local.set({ settings: { ...s, backend: 'ollama', models: { ...s.models, ollama: 'gone:latest' } } });
      });
      ollamaModels = [{ name: 'llama3.2:latest', size: 2019393189, details: { parameter_size: '3.2B' } }];
      await opt.reload();
      await word('ollama').filter({ hasText: 'Pick a model' }).waitFor();
      assert.match(await opt.textContent('#wizNext'), /Suggested: Claude\./);
      assert.equal(await card('claude').locator('.badge', { hasText: 'Suggested' }).count(), 1);
      await opt.locator('#wizNext button', { hasText: 'Use Claude' }).click();
      await opt.waitForFunction(() => /Default model set to Claude/.test(document.getElementById('saved').textContent));
      assert.equal((await saved()).backend, 'claude');
      await opt.locator('#stepModel.done').waitFor();
      // The same cards live in the Models section too (one set of nodes).
      await opt.evaluate(() => (location.hash = 'models'));
      await opt.locator('section[data-section="models"] #wizard').waitFor();
      assert.equal(await opt.locator('#wizard').count(), 1);
    });
  } finally {
    await one.context.close();
    await bridge.stop();
    await new Promise((r) => ollama.close(r));
  }
});

// ---------- B ----------
test('round 9 B: no bridge ever seen: Download the installer first, Terminal folded away', { timeout: 120000 }, async () => {
  const { pw } = loadPlaywright();
  const one = await launch(pw);
  await one.sw.evaluate(() => chrome.storage.local.set({ settings: { port: 47959 } })); // nothing listens there
  const opt = await one.context.newPage();
  opt.setDefaultTimeout(10000);
  try {
    await opt.goto(`chrome-extension://${one.extId}/options.html`);
    await opt.waitForFunction(() => /not running/.test(document.getElementById('status').textContent));
    assert.equal(await opt.isVisible('#dlLink'), true);
    assert.equal(await opt.textContent('#dlLink'), 'Download the installer');
    assert.match(await opt.getAttribute('#dlLink', 'href'), /^https:\/\//);
    assert.match(await opt.textContent('#installWhy'), /Download and open the Nicely Bridge installer/);
    assert.equal(await opt.isVisible('#cmdBox'), false, 'no Terminal command up front');
    assert.equal(await opt.isVisible('#devBox'), true);
    assert.equal(await opt.getAttribute('#devBox', 'open'), null, 'folded');
    await opt.click('#devBox summary');
    assert.equal(await opt.textContent('#devCmd'), 'node bridge/server.js --install');
    await opt.waitForTimeout(300);
    await opt.screenshot({ path: path.join(SHOTS, 'options-bridge-never-seen.png') });
  } finally {
    await one.context.close();
  }
});

// ---------- C ----------
const GMAIL = 'https://mail.google.com/mail/u/0/#inbox/FMfcgzRound9';
const KS = fs.readFileSync(path.join(ROOT, 'extension', 'keyshield.js'), 'utf8');
const CS = fs.readFileSync(path.join(ROOT, 'extension', 'lib', 'signoff-pick.js'), 'utf8') + '\n' + fs.readFileSync(path.join(ROOT, 'extension', 'content.js'), 'utf8');
const BODY = '<div dir="ltr"><div>can u send the deck</div></div>';

function adapterSrc(health, draft) {
  const s = { backend: 'ollama', tone: 'professional', language: 'auto', length: 'short', pinned: true, learnStyle: true, examplesCloud: false, models: { ollama: '', openrouter: '' }, signoff: '', signoffOn: false, signoffDismissed: true };
  return `(() => {
    window.__sent = [];
    const settings = ${JSON.stringify(s)};
    window.__jotmailAdapter = { async send(m) {
      window.__sent.push(JSON.parse(JSON.stringify(m)));
      if (m.type === 'getSettings') return { ok: true, settings: JSON.parse(JSON.stringify(settings)) };
      if (m.type === 'health') return ${JSON.stringify(health)};
      if (m.type === 'draft') return ${JSON.stringify(draft)};
      if (m.type === 'recentOutputs') return { ok: true, outputs: [] };
      return { ok: true };
    } };
  })();`;
}

async function setup(page, health, draft) {
  await page.goto('about:blank');
  await page.goto(GMAIL);
  await page.evaluate((h) => window.setBody1(h), BODY);
  await page.evaluate(adapterSrc(health, draft));
  await page.evaluate(KS);
  await page.evaluate(CS);
  const pill = page.locator('#inline-reply [data-jotmail-pill] button');
  await pill.waitFor({ state: 'visible', timeout: 10000 });
  await pill.click();
  const panel = page.locator('[data-jotmail-host="1"]');
  await panel.locator('.panel').waitFor({ state: 'visible' });
  return panel;
}

test('round 9 C: Gmail panel', { timeout: 300000 }, async (t) => {
  const { pw } = loadPlaywright();
  const { browser, context } = await launchPlain(pw);
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const none = { ok: true, data: { backends: { ollama: { ok: false, running: false, installed: false }, claude: { ok: false, signedIn: null }, codex: { ok: false, signedIn: null }, openrouter: { ok: false, keyPresent: false } } } };
  const failed = { ok: false, error: { code: 'BAD_MODEL', message: 'No local model is picked yet.', fix: 'Open Nicely Options > Get started and pick one of your Ollama models.' } };
  try {
    await t.test('1: no model ready: one line and "Connect a model", which opens Get started; OpenRouter not offered without a key', async () => {
      const panel = await setup(page, none, failed);
      const err = panel.locator('.error');
      await err.waitFor({ state: 'visible' });
      assert.equal(await err.locator('b').innerText(), 'No model is connected yet.');
      assert.equal(await err.locator('button').count(), 1);
      assert.equal(await panel.locator('select.backend option[value="openrouter"]').count(), 0, 'no "OpenRouter (no key)"');
      assert.deepEqual(await panel.locator('select.backend option').evaluateAll((o) => o.map((x) => x.textContent)), ['Local', 'Claude', 'Codex']);
      // Generate with nothing connected: the same line, not a model error.
      await panel.locator('button.gen').click();
      await err.locator('b', { hasText: 'No model is connected yet.' }).waitFor();
      await err.evaluate((e) => e.scrollIntoView({ block: 'end' }));
      const box = await panel.locator('.panel').boundingBox();
      await page.screenshot({ path: path.join(SHOTS, 'panel-connect-a-model.png'), clip: { x: box.x - 6, y: box.y - 6, width: box.width + 12, height: box.height + 12 } });
      await err.getByRole('button', { name: 'Connect a model' }).click();
      const opened = await page.evaluate(() => window.__sent.filter((m) => m.type === 'openOptions'));
      assert.deepEqual(opened.at(-1), { type: 'openOptions', section: 'start' });
    });

    await t.test('2: a key in the Keychain: OpenRouter is offered; one ready model: no "Connect a model" line', async () => {
      const some = { ok: true, data: { backends: { ollama: { ok: true }, claude: { ok: true, signedIn: true }, codex: { ok: false }, openrouter: { ok: true, keyPresent: true } } } };
      const panel = await setup(page, some, failed);
      await panel.locator('select.backend option[value="openrouter"]').waitFor({ state: 'attached' });
      assert.equal(await panel.locator('.error').isVisible(), false);
    });

    await t.test('3: no bridge ever seen: Generate shows the installer link and the Terminal way folded', async () => {
      const down = { ok: false, error: { code: 'BRIDGE_DOWN', message: 'The Nicely bridge is not running on this Mac.', fix: 'Download and open the Nicely Bridge installer. It sets everything up, no Terminal needed. Then click Check again.', download: 'https://github.com/joydai2026-del/nicely/releases/latest', devCommand: 'node bridge/server.js --install' } };
      const panel = await setup(page, down, down);
      await panel.locator('textarea.notes').fill('say thanks');
      await panel.locator('button.gen').click();
      const err = panel.locator('.error');
      await err.locator('a.dl').waitFor();
      assert.equal(await err.locator('a.dl').innerText(), 'Download the installer');
      assert.equal(await err.locator('a.dl').getAttribute('href'), 'https://github.com/joydai2026-del/nicely/releases/latest');
      assert.equal(await err.locator('a.dl').getAttribute('rel'), 'noopener noreferrer');
      assert.equal(await err.locator('details.devcmd').getAttribute('open'), null);
      assert.equal(await err.locator('details.devcmd code').textContent(), 'node bridge/server.js --install');
      assert.equal(await err.locator('.cmdrow').count(), 0, 'no Terminal command up front');
      assert.equal(await err.getByRole('button', { name: 'Check again' }).count(), 1);
      assert.deepEqual(await page.evaluate(() => window.__cspViolations), [], 'no Trusted Types / CSP violations');
    });
  } finally {
    await browser.close();
  }
});
