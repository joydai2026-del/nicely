// Shared e2e helpers: find Playwright and a Chromium build, start the real
// bridge as a child process, launch Chromium with the unpacked extension.
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const EXT_DIR = path.join(ROOT, 'extension');
export const SHOTS = path.join(ROOT, 'docs', 'screenshots');
export const FIXTURE = fs.readFileSync(path.join(ROOT, 'e2e', 'fixture', 'gmail.html'), 'utf8');

function versionOf(dir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).version || '0';
  } catch {
    return null;
  }
}

// Playwright: JOTMAIL_PLAYWRIGHT, then e2e/node_modules, then any existing
// install under ~/Projects/*/node_modules (newest version wins).
export function loadPlaywright() {
  const cands = [];
  if (process.env.JOTMAIL_PLAYWRIGHT) cands.push(process.env.JOTMAIL_PLAYWRIGHT);
  for (const name of ['playwright', 'playwright-core']) cands.push(path.join(ROOT, 'e2e', 'node_modules', name));
  const projects = path.join(os.homedir(), 'Projects');
  const found = [];
  try {
    for (const p of fs.readdirSync(projects)) {
      const d = path.join(projects, p, 'node_modules', 'playwright-core');
      const v = versionOf(d);
      if (v) found.push({ d, v });
    }
  } catch {}
  found.sort((a, b) => b.v.localeCompare(a.v, undefined, { numeric: true }));
  cands.push(...found.map((f) => f.d));
  for (const c of cands) {
    if (!versionOf(c)) continue;
    const req = createRequire(path.join(c, 'package.json'));
    const pw = req(c);
    if (pw && pw.chromium) return { pw, from: c, version: versionOf(c) };
  }
  throw new Error('No Playwright found. Set JOTMAIL_PLAYWRIGHT to a playwright-core folder, or install playwright-core in e2e/node_modules');
}

// Chromium: JOTMAIL_CHROMIUM, else the newest cached Chrome for Testing build.
export function findChromium() {
  if (process.env.JOTMAIL_CHROMIUM) return process.env.JOTMAIL_CHROMIUM;
  const cache = path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright');
  const dirs = fs.existsSync(cache) ? fs.readdirSync(cache).filter((d) => /^chromium-\d+$/.test(d)).sort((a, b) => Number(b.split('-')[1]) - Number(a.split('-')[1])) : [];
  for (const d of dirs) {
    for (const arch of ['chrome-mac-arm64', 'chrome-mac', 'chrome-mac-x64']) {
      const exe = path.join(cache, d, arch, 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing');
      if (fs.existsSync(exe)) return exe;
    }
  }
  return undefined; // let Playwright pick its own
}

export function startBridge({ port, configDir, fake = true, extraEnv = {} }) {
  const env = { ...process.env, JOTMAIL_PORT: String(port), JOTMAIL_CONFIG_DIR: configDir, ...extraEnv };
  if (fake) env.JOTMAIL_FAKE_BACKEND = '1';
  else delete env.JOTMAIL_FAKE_BACKEND;
  const child = spawn(process.execPath, [path.join(ROOT, 'bridge', 'server.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  child.stdout.on('data', (d) => (log += d));
  child.stderr.on('data', (d) => (log += d));
  const ready = new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('bridge did not start: ' + log)), 10000);
    const check = () => {
      if (/listening on/.test(log)) {
        clearTimeout(t);
        resolve();
      } else setTimeout(check, 50);
    };
    check();
    child.on('exit', (c) => reject(new Error(`bridge exited ${c}: ${log}`)));
  });
  return {
    child,
    ready,
    log: () => log,
    stop: () =>
      new Promise((resolve) => {
        if (child.exitCode !== null) return resolve();
        child.once('exit', () => resolve());
        child.kill('SIGTERM');
      }),
  };
}

export const CSP = "require-trusted-types-for 'script'";

export function routeFixture(context) {
  return context.route('https://mail.google.com/**', (route) =>
    route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', headers: { 'Content-Security-Policy': CSP }, body: FIXTURE })
  );
}

// A plain browser with no extension, for the inject build.
export async function launchPlain(pw, { headless = true } = {}) {
  const browser = await pw.chromium.launch({ headless, executablePath: findChromium() });
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
  await routeFixture(context);
  return { browser, context };
}

// testHooks: written to the extension's own storage before any page loads
// (see TEST in extension/content.js). Default: open shadow roots so
// locators can look inside, and script-made clicks allowed. Pass null to
// test the real (production) behavior.
export async function launch(pw, { headless = true, testHooks = { openShadow: true, allowUntrusted: true } } = {}) {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jotmail-e2e-profile-'));
  const executablePath = findChromium();
  const context = await pw.chromium.launchPersistentContext(userDataDir, {
    headless,
    executablePath,
    viewport: { width: 1280, height: 860 },
    args: [`--disable-extensions-except=${EXT_DIR}`, `--load-extension=${EXT_DIR}`, '--no-first-run'],
  });
  let [sw] = context.serviceWorkers();
  if (!sw) sw = await context.waitForEvent('serviceworker', { timeout: 15000 });
  const extId = new URL(sw.url()).host;
  if (testHooks) await sw.evaluate((h) => chrome.storage.local.set({ testHooks: h }), testHooks);
  // Serve the fixture for every Gmail URL so the content script really runs.
  await routeFixture(context);
  return { context, sw, extId, executablePath };
}
