// Browser test for "Sign in to Claude". Real Chromium + real extension + real
// bridge. Claude is a fake CLI script (signed out); Local is a tiny stub
// Ollama server. JOTMAIL_FAKE_CONNECT=1 makes the bridge record the launch
// instead of opening Terminal.
//
//   node --test e2e/signin.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { loadPlaywright, launch, startBridge, SHOTS } from './helpers.mjs';

const PORT = 47914;
const GMAIL = 'https://mail.google.com/mail/u/0/#inbox/FMfcgzSignin';

test('sign-in button for a signed-out Claude', { timeout: 200000 }, async (t) => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jotmail-signin-cfg-'));
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jotmail-signin-bin-'));
  // Fake claude: signed out, and -p fails like the real expired login.
  const fakeClaude = path.join(binDir, 'claude');
  fs.writeFileSync(
    fakeClaude,
    [
      '#!/bin/sh',
      'if [ "$1" = auth ] && [ "$2" = status ]; then echo \'{"loggedIn": false, "authMethod": "claude.ai"}\'; exit 0; fi',
      'cat >/dev/null',
      'echo "Failed to authenticate: OAuth session expired. Please run /login" >&2',
      'exit 1',
      '',
    ].join('\n'),
    { mode: 0o755 }
  );
  fs.writeFileSync(path.join(configDir, 'config.json'), JSON.stringify({ paths: { claude: fakeClaude, codex: path.join(binDir, 'no-codex') } }), { mode: 0o600 });
  // Stub Ollama so Local counts as ready.
  const ollama = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ models: [{ name: 'arete:latest' }] }));
  });
  await new Promise((r) => ollama.listen(0, '127.0.0.1', r));
  const launches = () => {
    const f = path.join(configDir, 'fake-connect.jsonl');
    return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
  };

  const bridge = startBridge({ port: PORT, configDir, extraEnv: { JOTMAIL_FAKE_CONNECT: '1', JOTMAIL_OLLAMA_URL: `http://127.0.0.1:${ollama.address().port}` } });
  await bridge.ready;
  const { pw } = loadPlaywright();
  const { context, sw, extId } = await launch(pw);
  // Round 9: no built-in local model name; she has picked "arete" (the stub has it).
  await sw.evaluate((port) => chrome.storage.local.set({ settings: { port, backend: 'ollama', models: { ollama: 'arete' } } }), PORT);
  const opt = await context.newPage();
  await opt.goto(`chrome-extension://${extId}/options.html`);
  await opt.waitForFunction(() => /Bridge is running/.test(document.getElementById('status').textContent), null, { timeout: 15000 });
  await opt.click('#pair');
  await opt.waitForFunction(() => document.getElementById('pairMsg').textContent === 'Paired.', null, { timeout: 10000 });

  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  try {
    await t.test('options: the Default model list shows each model with a status word', async () => {
      const word = (id) => opt.locator(`#models .mrow[data-backend="${id}"] .word`).textContent();
      await opt.evaluate(() => (location.hash = 'models')); // Round 8: Models is its own section
      await opt.locator('#models .mrow[data-backend="claude"] .word', { hasText: 'Sign in needed' }).waitFor();
      assert.equal(await word('ollama'), 'Ready');
      assert.equal(await word('claude'), 'Sign in needed');
      assert.equal(await word('codex'), 'Not installed');
      assert.match(await word('openrouter'), /^(Ready|No key|Pick a model)$/);
      assert.equal(await opt.locator('#models button[data-connect="claude"]').textContent(), 'Sign in to Claude');
      assert.equal(await opt.locator('#models button[data-connect="codex"]').count(), 0, 'no button when not installed');
      fs.mkdirSync(SHOTS, { recursive: true });
      await opt.locator('#models').screenshot({ path: path.join(SHOTS, 'connections.png') });
    });

    await t.test('Gmail panel: "sign in needed" label, Sign in button calls /connect, Use Local instead', async () => {
      await page.goto(GMAIL);
      await page.locator('#inline-reply [data-jotmail-pill] button').click();
      const panel = page.locator('[data-jotmail-host]').filter({ has: page.locator('.panel:not([hidden])') });
      const claudeOpt = panel.locator('select.backend option[value="claude"]');
      await page.waitForFunction(() => {
        for (const h of document.querySelectorAll('[data-jotmail-host]')) {
          const o = h.shadowRoot.querySelector('select.backend option[value="claude"]');
          if (o && /sign in needed/.test(o.textContent)) return true;
        }
        return false;
      });
      assert.equal(await claudeOpt.textContent(), 'Claude (sign in needed)');

      // Picking it shows the notice before Generate.
      await panel.locator('select.backend').selectOption('claude');
      await panel.locator('.error', { hasText: 'Claude is not signed in.' }).waitFor();
      assert.equal(await panel.locator('.error button', { hasText: 'Sign in to Claude' }).count(), 1);

      // Generate fails the way a real expired login does; the button is there.
      await panel.locator('textarea.notes').fill('lunch on thursday');
      await panel.locator('button.gen').click();
      const err = panel.locator('.error', { hasText: 'Claude is not signed in, or the sign-in expired.' });
      await err.waitFor({ timeout: 15000 });
      assert.match(await err.textContent(), /Sign in to Claude/);
      await page.screenshot({ path: path.join(SHOTS, 'error-signed-out.png') });
      assert.equal(launches().length, 0);
      await err.locator('button', { hasText: 'Sign in to Claude' }).click();
      await panel.locator('.status', { hasText: 'A Terminal window opened. Finish sign-in there, then press Generate again.' }).waitFor();
      assert.equal(await panel.locator('.error').isHidden(), true);

      const l = launches();
      assert.equal(l.length, 1, 'bridge launched once');
      assert.equal(l[0].script, path.join(configDir, 'signin-claude.command'));
      const script = fs.readFileSync(l[0].script, 'utf8');
      assert.ok(script.includes(`'${fakeClaude}' 'auth' 'login'`), script);
      assert.ok(!script.includes('lunch'), 'no note text in the script');
      assert.equal(fs.statSync(l[0].script).mode & 0o777, 0o700);

      // Still signed out: Generate again, then switch to Local in one click.
      await panel.locator('button.gen').click();
      await err.waitFor({ timeout: 15000 });
      await panel.locator('.error button', { hasText: 'Use Local instead' }).click();
      assert.equal(await panel.locator('select.backend').inputValue(), 'ollama');
      await panel.locator('.status', { hasText: 'Switched to Local' }).waitFor();
      const saved = await sw.evaluate(() => chrome.storage.local.get('settings'));
      assert.equal(saved.settings.backend, 'ollama');
    });

    await t.test('options: a second sign-in within 10 s is refused (rate limit)', async () => {
      await opt.evaluate(() => (location.hash = 'models')); // Round 8: Models is its own section
      await opt.locator('#models button[data-connect="claude"]').click();
      await opt.waitForFunction(() => /opened a few seconds ago/.test(document.getElementById('connMsg').textContent));
      assert.equal(launches().length, 1);
    });
  } finally {
    await context.close();
    await bridge.stop();
    await new Promise((r) => ollama.close(r));
  }
});
