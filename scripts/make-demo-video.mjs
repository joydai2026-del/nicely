#!/usr/bin/env node
// Makes a short demo video (MP4) and GIF of the panel: notes in, draft out,
// draft lands in the email. 1280x800.
// Made-up data only: Alex Rivera writing to Sam Lee, a stand-in Ollama server
// with a fixed reply, stand-in claude/codex commands, a temp bridge on port
// 47971 and a temp config folder. Nothing from this machine is shown.
//
//   node scripts/make-demo-video.mjs [--out <folder>]
//
// Default out folder: docs/store/assets/demo/. Needs ffmpeg (FFMPEG, else
// /opt/homebrew/bin/ffmpeg, else ffmpeg on PATH). Frames come from Chromium's
// own screencast (DevTools Page.startScreencast) with their real timestamps,
// so the pacing in the video is the pacing of the run.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadPlaywright, launch, startBridge, CSP } from '../e2e/helpers.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outArg = process.argv.indexOf('--out');
const OUT = outArg > 0 ? path.resolve(process.argv[outArg + 1]) : path.join(ROOT, 'docs', 'store', 'assets', 'demo');
const FIXTURE = fs.readFileSync(path.join(ROOT, 'docs', 'store', 'assets', 'fixture', 'webmail.html'), 'utf8');
const PORT = 47971;
const GMAIL = 'https://mail.google.com/mail/u/0/#inbox';
const W = 1280;
const H = 800;
const FFMPEG = process.env.FFMPEG || (fs.existsSync('/opt/homebrew/bin/ffmpeg') ? '/opt/homebrew/bin/ffmpeg' : 'ffmpeg');
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));

const SUBJECT = 'Thursday meeting';
const NOTES = 'cant make thursday, kid is sick. move to next tues 2pm? will send the deck before';
const REPLY = "Hi Sam,\n\nI'm sorry, but I can't make Thursday. My kid is sick and I need to stay home. Could we move our meeting to next Tuesday at 2 PM?\n\nI'll send you the deck before then.\n\nBest,\nAlex";
const SIG = '<span class="gmail_signature_prefix">-- </span><br><div dir="ltr" class="gmail_signature" data-smartmail="gmail_signature"><div dir="ltr"><b>Alex Rivera</b><br>Program Manager</div></div>';
const REPLY_DELAY_MS = 1500;

// ---- stand-ins ----
const bin = tmp('nicely-demo-bin-');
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
      ] }));
    }
    if (req.url.startsWith('/api/chat')) return setTimeout(() => res.end(JSON.stringify({ message: { role: 'assistant', content: REPLY }, done: true })), REPLY_DELAY_MS);
    res.end('{}');
  });
});

// A visible pointer for the video (headless Chromium draws none). Page-side
// only, on the stand-in mail page; it does not touch the extension.
const POINTER = () => {
  const add = () => {
    const d = document.createElement('div');
    d.id = '__demo_pointer';
    d.style.cssText = 'position:fixed;left:-50px;top:-50px;width:22px;height:22px;margin:-11px 0 0 -11px;border-radius:50%;background:rgba(32,33,36,.28);border:2px solid rgba(32,33,36,.75);z-index:2147483647;pointer-events:none;transition:transform .12s;';
    document.documentElement.appendChild(d);
    addEventListener('mousemove', (e) => { d.style.left = e.clientX + 'px'; d.style.top = e.clientY + 'px'; }, true);
    addEventListener('mousedown', () => { d.style.transform = 'scale(.7)'; }, true);
    addEventListener('mouseup', () => { d.style.transform = ''; }, true);
  };
  if (document.documentElement) add(); else addEventListener('DOMContentLoaded', add);
};

function ff(args) {
  const r = spawnSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', ...args], { stdio: 'inherit' });
  if (r.status !== 0) throw new Error(`ffmpeg failed: ${args.join(' ')}`);
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const frameDir = tmp('nicely-demo-frames-');
  await new Promise((r) => ollama.listen(0, '127.0.0.1', r));
  const configDir = tmp('nicely-demo-cfg-');
  fs.writeFileSync(path.join(configDir, 'config.json'), JSON.stringify({ paths: { claude: fakeClaude, codex: fakeCodex } }), { mode: 0o600 });
  const env = { JOTMAIL_FAKE_CONNECT: '1', JOTMAIL_OLLAMA_URL: `http://127.0.0.1:${ollama.address().port}`, JOTMAIL_OLLAMA_APPS: '', PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`, HOME: tmp('nicely-demo-home-') };
  const bridge = startBridge({ port: PORT, configDir, fake: false, extraEnv: env });
  await bridge.ready;
  const { pw } = loadPlaywright();
  const one = await launch(pw);
  const frames = []; // { file, t }
  let markers = {};
  let badSize = null;
  try {
    await one.context.route('https://mail.google.com/**', (route) =>
      route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', headers: { 'Content-Security-Policy': CSP }, body: FIXTURE }));
    await one.sw.evaluate((port) => chrome.storage.local.set({ settings: { port } }), PORT);
    // Pair through Options, like a person would.
    const opt = await one.context.newPage();
    await opt.goto(`chrome-extension://${one.extId}/options.html`);
    await opt.waitForFunction(() => /Bridge is running/.test(document.getElementById('status').textContent), null, { timeout: 15000 });
    await opt.click('#pair');
    await opt.waitForFunction(() => document.getElementById('pairMsg').textContent === 'Paired.');
    await opt.close();
    await one.sw.evaluate(async (pinned) => {
      const s = (await chrome.storage.local.get('settings')).settings || {};
      await chrome.storage.local.set({ settings: { ...s, backend: 'ollama', models: { ...(s.models || {}), ollama: 'llama3.2:latest' }, signoff: 'Best,\nAlex', signoffOn: true, signoffDismissed: true, tone: 'professional', length: 'short', learnStyle: false, pinned } });
    }, process.env.DEMO_PINNED === '1');

    const page = await one.context.newPage();
    await page.setViewportSize({ width: W, height: H });
    await page.addInitScript(POINTER);
    await page.goto(GMAIL);
    await page.evaluate((h) => window.setBody(h), `<div dir="ltr"><br clear="all"><div><br></div>${SIG}</div>`);
    await page.fill('input[name="subjectbox"]', SUBJECT);
    await page.evaluate(() => document.activeElement && document.activeElement.blur());
    const pill = page.locator('#compose1 [data-jotmail-pill] button');
    await pill.waitFor({ state: 'visible', timeout: 15000 });
    await page.mouse.move(640, 300);
    await page.waitForTimeout(500);

    // ---- record ----
    const cdp = await one.context.newCDPSession(page);
    // The screencast films the browser window, not the emulated viewport, so
    // size the (headless) window to match or the bottom gets cut off.
    // Headless Chromium sometimes ignores the first resize, so check a test
    // frame and try again until it comes out W x H.
    const { windowId } = await cdp.send('Browser.getWindowForTarget');
    const testFrameSize = () => new Promise((resolve) => {
      const on = (f) => {
        cdp.off('Page.screencastFrame', on);
        cdp.send('Page.screencastFrameAck', { sessionId: f.sessionId }).catch(() => {});
        const buf = Buffer.from(f.data, 'base64');
        resolve([buf.readUInt32BE(16), buf.readUInt32BE(20)]);
      };
      cdp.on('Page.screencastFrame', on);
      cdp.send('Page.startScreencast', { format: 'png', maxWidth: W, maxHeight: H });
    });
    // The window height includes (invisible) browser UI, so grow it by
    // whatever the frame came up short.
    let sized = false;
    let winH = H;
    for (let i = 0; i < 8 && !sized; i++) {
      await cdp.send('Browser.setWindowBounds', { windowId, bounds: { width: W, height: winH } });
      await page.setViewportSize({ width: W, height: H });
      await page.waitForTimeout(400);
      await page.mouse.move(640, 300 + i); // nudge a repaint so a frame comes
      const [fw, fh] = await testFrameSize();
      await cdp.send('Page.stopScreencast');
      sized = fw === W && fh === H;
      if (!sized) {
        console.log(`window try ${i + 1}: frames ${fw}x${fh}, trying again`);
        if (fw === W) winH += H - fh;
      }
    }
    if (!sized) throw new Error(`could not get ${W}x${H} screencast frames`);
    await page.waitForTimeout(300);
    let t0 = null;
    let n = 0;
    cdp.on('Page.screencastFrame', async (f) => {
      const t = f.metadata.timestamp;
      if (t0 === null) t0 = t;
      const file = path.join(frameDir, `f${String(n++).padStart(5, '0')}.png`);
      const buf = Buffer.from(f.data, 'base64');
      const fw = buf.readUInt32BE(16), fh = buf.readUInt32BE(20);
      if (fw !== W || fh !== H) badSize = `${fw}x${fh}`;
      fs.writeFileSync(file, buf);
      frames.push({ file, t: t - t0 });
      cdp.send('Page.screencastFrameAck', { sessionId: f.sessionId }).catch(() => {});
    });
    await cdp.send('Page.startScreencast', { format: 'png', maxWidth: W, maxHeight: H, everyNthFrame: 1 });
    const start = Date.now();
    const mark = (k) => (markers[k] = (Date.now() - start) / 1000);
    const wait = (ms) => page.waitForTimeout(ms);
    const glide = async (loc, { dx = 0.5, dy = 0.5 } = {}) => {
      const b = await loc.boundingBox();
      await page.mouse.move(b.x + b.width * dx, b.y + b.height * dy, { steps: 18 });
      await wait(250);
    };
    const click = async (loc) => { await glide(loc); await page.mouse.down(); await wait(90); await page.mouse.up(); };

    // 1. compose open, To: Sam Lee, subject set
    mark('compose');
    await wait(2000);
    // 2. open the panel
    await click(pill);
    const panel = page.locator('[data-jotmail-host="1"]');
    await panel.locator('.panel').waitFor({ state: 'visible' });
    mark('panel');
    await wait(900);
    // 3. type the notes at a human pace
    const notes = panel.locator('textarea.notes');
    await click(notes);
    mark('typing');
    for (const [i, ch] of [...NOTES].entries()) {
      await page.keyboard.type(ch);
      await wait(ch === ' ' ? 75 : ch === ',' || ch === '.' || ch === '?' ? 180 : 55 + ((i * 37) % 35));
    }
    mark('typed');
    await wait(900);
    // 4. Generate; the stand-in model answers after 1.5 s
    await click(panel.locator('button.gen'));
    mark('generate');
    // For the report: is the "Writing with ..." line on screen while it works?
    await wait(700);
    const working = await panel.locator('.panel').evaluate((el) => {
      const st = el.querySelector('.status');
      const r = el.getBoundingClientRect();
      const sr = st ? st.getBoundingClientRect() : null;
      return { status: st && st.textContent, statusHidden: st ? st.hidden : null, statusTop: sr && Math.round(sr.top), panelTop: Math.round(r.top), panelBottom: Math.round(r.bottom), scrollTop: el.scrollTop, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight };
    });
    await panel.locator('.status', { hasText: 'Done in' }).waitFor({ timeout: 20000 });
    mark('draft');
    await page.mouse.move(700, 200, { steps: 12 });
    await wait(2200);
    // 5. put it in the email (the default button)
    const primary = panel.locator('.row.writes button.act.primary');
    const label = (await primary.textContent()).trim();
    await click(primary);
    mark('inserted');
    await page.mouse.move(640, 150, { steps: 14 });
    await wait(3200);
    // 6. held frame on the privacy line under Generate (reopen the panel if it shrank)
    const priv = panel.locator('.privacy');
    if (!(await priv.isVisible())) {
      await click(pill);
      await priv.waitFor({ state: 'visible' });
      await page.mouse.move(640, 150, { steps: 10 });
    }
    // Rest the pointer just left of the line so it does not cover the words.
    const pb = await priv.boundingBox();
    await page.mouse.move(pb.x - 22, pb.y + pb.height / 2, { steps: 18 });
    mark('privacy');
    await wait(4500);
    mark('end');
    await cdp.send('Page.stopScreencast');
    await wait(200);
    // Facts for the report: what the body and the privacy line said.
    const bodyText = await page.evaluate(() => document.getElementById('body1').innerText);
    const privText = (await priv.textContent()).trim();
    fs.writeFileSync(path.join(OUT, 'run-facts.json'), JSON.stringify({ label, privacy: privText, working, body: bodyText, markers, frames: frames.length }, null, 2));
    console.log(JSON.stringify({ label, privacy: privText, working, body: bodyText, markers, frames: frames.length }, null, 2));
  } finally {
    await one.context.close().catch(() => {});
    await bridge.stop();
    await new Promise((r) => ollama.close(r));
  }

  // ---- assemble: each frame lasts until the next one ----
  if (badSize) throw new Error(`screencast frames are ${badSize}, not ${W}x${H}`);
  if (frames.length < 2) throw new Error('screencast gave too few frames');
  const end = markers.end - (markers.compose || 0);
  const list = [];
  for (let i = 0; i < frames.length; i++) {
    const next = i + 1 < frames.length ? frames[i + 1].t : Math.max(frames[i].t + 0.1, end);
    list.push(`file '${frames[i].file}'`, `duration ${Math.max(0.001, next - frames[i].t).toFixed(4)}`);
  }
  list.push(`file '${frames[frames.length - 1].file}'`);
  const listFile = path.join(frameDir, 'list.txt');
  fs.writeFileSync(listFile, list.join('\n') + '\n');
  const mp4 = path.join(OUT, 'nicely-demo.mp4');
  ff(['-f', 'concat', '-safe', '0', '-i', listFile, '-vf', `scale=${W}:${H}:flags=lanczos,fps=30,format=yuv420p`,
    '-c:v', 'libx264', '-preset', 'slow', '-crf', '20', '-tune', 'stillimage', '-movflags', '+faststart', mp4]);

  // GIF: the core notes-to-draft part, 800 px wide, 12 fps.
  const gs = Math.max(0, (markers.panel || 0) - 0.3);
  const ge = (markers.inserted || markers.end) + 2.4;
  const gif = path.join(OUT, 'nicely-demo.gif');
  const pal = path.join(frameDir, 'palette.png');
  const gf = 'fps=12,scale=800:-1:flags=lanczos';
  ff(['-ss', gs.toFixed(2), '-to', ge.toFixed(2), '-i', mp4, '-vf', `${gf},palettegen=stats_mode=diff`, pal]);
  ff(['-ss', gs.toFixed(2), '-to', ge.toFixed(2), '-i', mp4, '-i', pal, '-lavfi', `${gf}[x];[x][1:v]paletteuse=dither=bayer:bayer_scale=5:diff_mode=rectangle`, gif]);

  // Four stills from the final MP4 for a check by eye.
  const stills = [
    ['still-1-panel-open.png', (markers.panel || 0) + 0.7],
    ['still-2-notes-typed.png', (markers.typed || 0) + 0.6],
    ['still-3-draft-in-panel.png', (markers.draft || 0) + 1.2],
    ['still-4-draft-in-email.png', (markers.inserted || 0) + 1.8],
    ['still-5-privacy-line.png', (markers.privacy || 0) + 1.5],
  ];
  for (const [name, at] of stills) ff(['-ss', at.toFixed(2), '-i', mp4, '-frames:v', '1', path.join(OUT, name)]);
  console.log('wrote', OUT);
}

main().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
