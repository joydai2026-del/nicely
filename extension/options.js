'use strict';

const PRODUCT = 'Nicely'; // product name on this page; rename here
const SO = globalThis.jotmailSignoff; // lib/signoff-pick.js
const $ = (id) => document.getElementById(id);
const SECTIONS = ['start', 'models', 'writing', 'privacy', 'advanced'];
const NOTES = {
  ollama: 'Local: stays on this Mac. Slower on first use while the model loads.',
  claude: 'Claude: sends the notes and thread to Anthropic. Uses your Claude Code login.',
  codex: 'Codex: sends the notes and thread to OpenAI. Uses your Codex login.',
  openrouter: 'OpenRouter: sends the notes and thread to OpenRouter. Pay per use.',
};

function send(type, extra = {}) {
  return chrome.runtime.sendMessage({ type, ...extra });
}

function el(tag, props = {}, ...kids) {
  const e = Object.assign(document.createElement(tag), props);
  for (const k of kids) if (k != null) e.append(k);
  return e;
}

let current = null; // settings
let lastBackends = null; // the bridge's /health "backends", or null if unknown
let lastHealth = null; // the whole /health answer, or null when down
let nameHint = '';
let bridgeInfo = {}; // facts from the last proven /health (auto-start on, bundled)
let savedCommands = null; // commands the service worker built from checked paths, or null
const TRUST = globalThis.nicelyTrust; // lib/bridge-trust.js (fixed fallback command)

// ---------- product name (one place) ----------
document.title = `${PRODUCT} settings`;
for (const e of document.querySelectorAll('.pn')) e.textContent = PRODUCT;

// ---------- "Saved" note ----------
let savedTimer = null;
function saved(text) {
  const n = $('saved');
  n.textContent = text;
  n.classList.add('show');
  clearTimeout(savedTimer);
  savedTimer = setTimeout(() => n.classList.remove('show'), 3500);
}
async function save(patch, note = 'Saved.') {
  const r = await send('saveSettings', { patch });
  current = r.settings;
  if (note) saved(note);
  renderSteps();
  return current;
}

// ---------- sidebar: one section at a time, deep-linkable by hash ----------
function showSection() {
  const want = location.hash.slice(1);
  const id = SECTIONS.includes(want) ? want : 'start';
  for (const s of document.querySelectorAll('main section')) s.hidden = s.dataset.section !== id;
  // The connect cards are one set of nodes: in Get started (step 3) or in Models.
  const home = id === 'models' ? $('wizHomeModels') : $('wizHomeStart');
  if ($('wizard').parentNode !== home) home.append($('wizard'));
  for (const a of document.querySelectorAll('nav a[data-nav]')) {
    if (a.dataset.nav === id) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  }
  window.scrollTo(0, 0);
}
window.addEventListener('hashchange', showSection);
for (const b of document.querySelectorAll('[data-go]')) b.addEventListener('click', () => (location.hash = b.dataset.go));

// A command shown with each word unbroken (a line never splits inside "--install").
function setCommand(code, cmd) {
  code.replaceChildren();
  String(cmd || '').split(' ').forEach((w, i) => {
    if (i) code.append(' ');
    code.append(el('span', { textContent: w, style: 'white-space:nowrap' }));
  });
  return code;
}

function copyButton(btn, text) {
  btn.addEventListener('click', async () => {
    const t = typeof text === 'function' ? text() : text;
    try {
      await navigator.clipboard.writeText(t);
      btn.textContent = 'Copied';
    } catch {
      btn.textContent = 'Select the line and copy it';
    }
    setTimeout(() => (btn.textContent = 'Copy'), 2500);
  });
}
copyButton($('copyInstall'), () => $('installCmd').textContent);
copyButton($('copyDev'), () => $('devCmd').textContent);
copyButton($('copyPair'), () => $('pairCmd').textContent);

// ---------- chips (radio inputs) ----------
function chipGroup(box, name, options, value, onPick) {
  for (const old of box.querySelectorAll('.chip')) old.remove();
  for (const [v, label] of options) {
    const input = el('input', { type: 'radio', name, value: v, checked: v === value });
    input.addEventListener('change', () => input.checked && onPick(v, label));
    box.append(el('label', { className: 'chip' }, input, el('span', { textContent: label })));
  }
}
const chipValue = (name) => {
  const c = document.querySelector(`input[name="${name}"]:checked`);
  return c ? c.value : '';
};

// ---------- load ----------
async function load() {
  const r = await send('getSettings');
  current = r.settings;
  nameHint = r.nameHint || '';
  bridgeInfo = r.bridgeInfo || {};
  savedCommands = r.commands || null;
  showBackend(current.backend);
  chipGroup($('toneChips'), 'tone', [['professional', 'Professional'], ['warm', 'Warm'], ['brief', 'Brief'], ['direct', 'Direct']], current.tone, (v, l) => save({ tone: v }, `Default tone: ${l}.`));
  chipGroup($('lengthChips'), 'length', [['short', 'Short'], ['medium', 'Medium'], ['long', 'Long']], current.length || 'short', (v, l) => save({ length: v }, `Default length: ${l}.`));
  chipGroup($('languageChips'), 'language', [['auto', 'Auto (match the notes or thread)'], ['en', 'English'], ['zh', '中文']], current.language, (v, l) => save({ language: v }, `Draft language: ${l}.`));
  $('learnStyle').checked = current.learnStyle !== false;
  $('examplesCloud').checked = current.examplesCloud === true;
  $('m_openrouter').value = current.models.openrouter || '';
  $('m_ollama').value = current.models.ollama || '';
  $('m_claude').value = current.models.claude || '';
  $('m_codex').value = current.models.codex || '';
  $('style').value = current.style || '';
  $('port').value = current.port;
  loadSignoff();
  showSection();
  await check();
}

// ---------- step 1 and 2: bridge and pairing ----------
function setStatus(text, cls) {
  const e = $('status');
  e.className = cls || '';
  e.textContent = text;
}

// Commands come only from the service worker, which builds them from
// checked paths. Without a proven bridge: the installer's fixed place.
function cmds() {
  return (lastHealth && lastHealth.commands) || savedCommands || null;
}
function pairCommand() {
  const c = cmds();
  return c ? c.pairWindow : TRUST.installerCommand('--pair-window', current && current.port);
}

// Show one Terminal command under the Pair row (open pairing, or reset).
function showPairCommand(text, cmd = pairCommand(), alt) {
  $('pairMsg').textContent = text;
  $('pairBox').hidden = !cmd;
  setCommand($('pairCmd'), cmd || '');
  const altText = alt !== undefined ? alt : cmds() ? '' : 'Set up from a source folder instead? There, run: node bridge/server.js --pair-window';
  $('pairAlt').textContent = altText;
  $('pairAlt').hidden = !altText;
}
function showCode(on) {
  $('codeRow').hidden = !on;
  if (!on) $('pairCode').value = '';
}

const NEED_CODE = 'To pair this browser, paste this in Terminal. It shows a 6-digit code: type it here and click Pair.';

async function check() {
  setStatus('Checking the bridge...');
  const h = await send('health');
  if (!h.ok) {
    lastHealth = null;
    lastBackends = null;
    const e = h.error || {};
    setStatus(e.message || 'The bridge is not answering.', 'bad');
    // Never saw a bridge: the installer link, with the Terminal way folded away.
    // Saw one: the one command that starts it again (plus the installer when
    // it came from the installer). Commands are built by the service worker.
    const download = typeof e.download === 'string' && /^https:\/\//.test(e.download) ? e.download : '';
    $('installBox').hidden = !e.command && !download && !e.fix;
    $('installWhy').textContent = e.fix || '';
    $('dlRow').hidden = !download;
    if (download) $('dlLink').href = download;
    $('cmdBox').hidden = !e.command;
    setCommand($('installCmd'), e.command || '');
    $('devBox').hidden = !(e.devCommand && !e.command);
    setCommand($('devCmd'), e.devCommand || '');
    showCode(false);
    showModels(null);
    renderSteps();
    renderBackground();
    return;
  }
  const d = (lastHealth = h.data);
  $('installBox').hidden = true;
  const bg = d.autoStart ? ' It starts by itself when you log in.' : '';
  if (d.pairedToCaller && d.havePairing) {
    setStatus(`Bridge is running and paired with this browser.${bg}`, 'ok');
    $('pairBox').hidden = true;
    showCode(false);
  } else if (d.paired || d.havePairing) {
    // Paired with other profiles, or this profile holds a pairing the bridge
    // no longer knows: a new pair needs --pair-window and its code.
    setStatus(`Bridge is running.${bg}`, 'ok');
    const why = d.havePairing ? "This browser's pairing no longer matches." : `${PRODUCT} is paired in another Chrome profile, not this one yet.`;
    if ($('codeRow').hidden || !$('pairMsg').textContent) showPairCommand(`${why} ${NEED_CODE}`);
    showCode(true);
  } else if (d.firstPairOpen) {
    setStatus(`Bridge is running.${bg}`, 'ok');
    $('pairBox').hidden = true;
    showCode(false);
    if (!$('pairMsg').textContent) $('pairMsg').textContent = 'Click Pair to connect this browser.';
  } else {
    setStatus(`Bridge is running.${bg}`, 'ok');
    if ($('codeRow').hidden || !$('pairMsg').textContent) showPairCommand(`Pairing is closed right now. ${NEED_CODE}`);
    showCode(true);
  }
  if (d.pairedToCaller) refreshStyleCount();
  lastBackends = d.backends || {};
  await loadOllamaList();
  showModels(lastBackends);
  renderSteps();
  renderBackground();
}

$('pair').addEventListener('click', async () => {
  const code = $('codeRow').hidden ? '' : $('pairCode').value;
  $('pairMsg').textContent = 'Pairing...';
  $('pairBox').hidden = true;
  const r = await send('pair', { code });
  if (r.ok) {
    showCode(false);
    $('pairMsg').textContent = r.alreadyPaired ? 'This browser is already paired. Nothing to do.' : 'Paired.';
  } else {
    const e = r.error || {};
    const words = `${e.message || 'Pairing did not work.'} ${e.fix || ''}`.trim();
    if (e.needCode) {
      showCode(true);
      showPairCommand(e.code === 'CODE_REQUIRED' ? `${e.message} ${NEED_CODE}` : words);
      $('pairCode').focus();
    } else if (e.command) {
      showCode(['TOO_MANY_TRIES', 'PAIR_WINDOW_CLOSED'].includes(e.code));
      showPairCommand(words, e.command, e.altCommand || '');
    } else $('pairMsg').textContent = words;
  }
  await check();
});
$('pairCode').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') $('pair').click();
});
$('recheck').addEventListener('click', check);

// ---------- the checklist ----------
function setStep(id, done, word) {
  const li = $(id);
  li.classList.toggle('done', done);
  li.querySelector('.mark').textContent = done ? '✓' : String([...li.parentNode.children].indexOf(li) + 1);
  li.querySelector('.step-state').textContent = word;
}
function renderSteps() {
  const up = !!lastHealth;
  const paired = up && lastHealth.pairedToCaller && lastHealth.havePairing;
  setStep('stepBridge', up, up ? 'Done' : 'Not running');
  setStep('stepPair', paired, paired ? 'Done' : up ? 'Not yet' : 'Needs step 1');
  $('pair').disabled = !up;
  const chosen = current ? current.backend : 'ollama';
  const st = modelState(chosen, lastBackends ? lastBackends[chosen] : null);
  const name = (MODELS.find((m) => m[0] === chosen) || [, chosen])[1];
  setStep('stepModel', paired && st.ready, paired && st.ready ? 'Done' : 'Not yet');
  $('modelNow').textContent = paired ? `Now: ${name}${chosen === 'ollama' && current.models.ollama ? ` (${current.models.ollama})` : ''} (${st.word}). Every model is optional; one is enough.` : 'Pair first (step 2). Then connect one model; every one is optional.';
  const set = current && current.signoffOn === true && !!String(current.signoff || '').trim();
  const skipped = current && current.signoffDismissed === true && !set;
  setStep('stepSignoff', set || skipped, set ? 'Done' : skipped ? 'Skipped' : 'Not set');
  $('signoffNowStart').textContent = set ? `Now: ${current.signoff.replace(/\n/g, ' / ')}` : 'Not set. Drafts end without a closing line.';
  const left = ['stepBridge', 'stepPair', 'stepModel', 'stepSignoff'].filter((id) => !$(id).classList.contains('done')).length;
  $('navCount').textContent = left ? `${4 - left}/4` : '✓';
}

// ---------- Connect a model: one card per model ----------
// `-w` last with no value: `security` asks for the key, so it never sits in
// the command line (where other programs could see it).
const OR_CMD = 'security add-generic-password -U -s jotmail-openrouter -a jotmail -w';
const MODELS = [
  ['ollama', 'Local', 'on this Mac, free and private'],
  ['claude', 'Claude', 'your Claude subscription'],
  ['codex', 'Codex', 'your ChatGPT subscription'],
  ['openrouter', 'OpenRouter', 'pay per use'],
];
// Suggested default when several are ready: privacy first.
const SUGGEST_ORDER = ['ollama', 'claude', 'codex', 'openrouter'];
const LINKS = {
  ollama: 'https://ollama.com/download',
  claude: 'https://code.claude.com/docs/en/setup',
  codex: 'https://developers.openai.com/codex/cli',
};
const SMALL_MODEL = 'llama3.2';

let ollamaList = null; // { running, models: [{ name, params, sizeGB, cloud }], suggested } or null
let moreOpen = null; // the "More" fold, kept open or closed across redraws

function showBackend(b) {
  for (const r of document.querySelectorAll('#models input[name="defBackend"]')) {
    r.checked = r.value === b;
    const span = r.nextElementSibling;
    if (span) span.textContent = r.checked ? 'In use' : 'Use this one';
  }
  for (const row of document.querySelectorAll('#models .mrow')) row.classList.toggle('inuse', row.dataset.backend === b && ready(b));
  $('backendNote').textContent = NOTES[b] || '';
}

// { word, cls, ready, why, action } for one card. ready = may be the default.
function modelState(id, b) {
  if (!b) return { word: 'Unknown', cls: 'unknown', ready: false, why: 'Start the bridge first (Get started, step 1).' };
  if (id === 'ollama') {
    if (b.ok) return { word: 'Ready', cls: 'ok', ready: true, action: 'olist' };
    if (b.running === false && b.installed === false) {
      return { word: 'Optional', cls: 'unknown', ready: false, why: 'Free and private: your text never leaves this Mac. Needs the Ollama app and one model to download.', action: 'getollama' };
    }
    if (b.running === false) return { word: 'Not running', cls: 'bad', ready: false, why: 'Ollama is installed but not running. Open the Ollama app, then click Check again.', action: 'recheck' };
    if (b.running === true && b.modelCount === 0) {
      return { word: 'No models yet', cls: 'bad', ready: false, why: `Ollama is running but has no models yet. In the Ollama app, download a small one such as ${SMALL_MODEL} (about 2 GB), then click Check again.`, action: 'pull' };
    }
    if (b.running === true) return { word: 'Pick a model', cls: 'bad', ready: false, why: 'Pick one of your models:', action: 'olist' };
    // An older bridge without these fields.
    return { word: 'Not running', cls: 'bad', ready: false, why: `${b.detail || 'Ollama is not running.'} Then click Check again.`, action: 'recheck' };
  }
  if (id === 'openrouter') {
    if (!b.keyPresent) return { word: 'No key', cls: 'bad', ready: false, why: 'Paste this in Terminal and press Return. When it asks for the password, paste your OpenRouter key and press Return (nothing shows while you paste). It asks twice.', action: 'orkey' };
    const model = current && current.models && current.models.openrouter;
    if (!model) return { word: 'Pick a model', cls: 'bad', ready: false, why: 'Key found. Pick a model below (one click).', action: 'orpick' };
    return { word: 'Ready', cls: 'ok', ready: true };
  }
  const name = id === 'claude' ? 'Claude Code' : 'Codex';
  if (!b.ok) {
    const sub = id === 'claude' ? 'Uses your Claude plan (Pro or Max) through the Claude Code app.' : 'Uses your ChatGPT plan through the Codex command line app.';
    return { word: 'Not installed', cls: 'unknown', ready: false, why: `Optional. ${sub} Install ${name}, then click Check again.`, action: 'install' };
  }
  if (b.signedIn === false) return { word: 'Sign in needed', cls: 'bad', ready: false, why: 'Click Sign in. A Terminal window opens with the sign-in command; approve the page in your browser. Your password is never seen here.', action: 'signin' };
  if (b.signedIn === true) return { word: 'Connected', cls: 'ok', ready: true, action: 'signin-again' };
  return { word: 'Could not check', cls: 'unknown', ready: true, why: 'The sign-in check did not answer. You can still use it; click Check again later.' };
}

const ready = (id) => modelState(id, lastBackends ? lastBackends[id] : null).ready;
const nameOf = (id) => (MODELS.find((m) => m[0] === id) || [, id])[1];

// The model to suggest as default, or '' when none is ready.
function suggestedDefault() {
  return SUGGEST_ORDER.find((id) => ready(id)) || '';
}

function button(text, cls, onClick) {
  const b = el('button', { className: cls || '', textContent: text, type: 'button' });
  if (onClick) b.addEventListener('click', onClick);
  return b;
}
function link(text, href, cls = 'btnlink small') {
  return el('a', { className: cls, textContent: text, href, target: '_blank', rel: 'noopener noreferrer' });
}

// One line at the top: what to do next. Never a dead end.
function renderNext() {
  const box = $('wizNext');
  box.replaceChildren();
  if (!lastBackends) return void box.append('Start the bridge first (step 1). Your models show up here once it runs.');
  const paired = !!(lastHealth && lastHealth.pairedToCaller && lastHealth.havePairing);
  if (!paired) return void box.append('Pair this browser first (step 2), then pick a model here.');
  const chosen = current.backend;
  const sug = suggestedDefault();
  if (ready(chosen)) return void box.append(`Done. Drafts are written with ${nameOf(chosen)}. You can switch any time.`);
  if (!sug && ollamaList && ollamaList.models.length) return void box.append('Pick one of your local models below (one click), or connect another model.');
  if (!sug) return void box.append('Connect at least one model below. Each one is optional; one is enough.');
  box.append(`Suggested: ${nameOf(sug)}. `, button(`Use ${nameOf(sug)}`, '', () => pickDefault(sug, nameOf(sug))));
}

// Local models as radio rows: picking one saves it, no typing.
function ollamaRows(row) {
  const list = el('div', { className: 'olist', role: 'radiogroup', ariaLabel: 'Your local models' });
  const saved = current.models.ollama || '';
  const same = (a, b) => !!a && !!b && (a === b || a === `${b}:latest` || b === `${a}:latest`);
  for (const m of ollamaList.models) {
    const r = el('input', { type: 'radio', name: 'olmodel', value: m.name, checked: same(m.name, saved) });
    r.addEventListener('change', () => r.checked && pickLocal(m.name));
    const size = [m.params, m.sizeGB ? `${m.sizeGB} GB` : ''].filter(Boolean).join(', ');
    const kids = [r, el('span', { textContent: m.name })];
    if (size) kids.push(el('span', { className: 'osz', textContent: size }));
    if (m.cloud) kids.push(el('span', { className: 'osz', textContent: "runs on Ollama's servers, not this Mac" }));
    if (m.name === ollamaList.suggested && !same(m.name, saved)) kids.push(el('span', { className: 'badge', textContent: 'Suggested' }));
    list.append(el('label', {}, ...kids));
  }
  row.append(list);
}

// OpenRouter: pick a model by clicking, from the live list the bridge loads.
let orList = null; // all model ids, or null before the first load
let orLoading = false;
let orError = '';
// Well-known families. Only ids that are in the live list are ever shown.
// Models that always think before they write (from the bridge's list). A
// short email does not need that, and it adds several seconds.
let orThinking = new Set();
const OR_SLOW_TAG = 'thinks first, slower';
// Quick writers first. Only ids that are in the live list are ever shown, and
// none that always think first.
const OR_FAMILIES = [/^anthropic\/claude.*haiku/, /^openai\/gpt-[\d.]+-(mini|terra|luna)$/, /^openai\/gpt-[\d.]+$/, /^google\/gemini.*flash/, /^qwen\/qwen[\d.]*-max$/, /^anthropic\/claude.*sonnet/, /^google\/gemini.*pro/];
function orPicks(ids) {
  const out = [];
  for (const re of OR_FAMILIES) {
    const m = ids.filter((i) => re.test(i) && !/:|preview|beta|exp/.test(i) && !orThinking.has(i)).sort().reverse()[0];
    if (m && !out.includes(m)) out.push(m);
  }
  return out;
}

async function loadOrList() {
  if (orLoading) return;
  orLoading = true;
  orError = '';
  const r = await send('openrouterModels');
  orLoading = false;
  if (r && r.ok && Array.isArray(r.data.models)) {
    orList = r.data.models;
    orThinking = new Set(Array.isArray(r.data.thinking) ? r.data.thinking.filter((x) => typeof x === 'string') : []);
  }
  else orError = (r && r.error && r.error.message) || 'Could not load the model list.';
  if (lastBackends) showModels(lastBackends);
}

async function pickOpenRouter(id) {
  await save({ models: { openrouter: id } }, `OpenRouter model set to ${id}.`);
  $('m_openrouter').value = current.models.openrouter || '';
  await check();
}

function orRows(row) {
  const saved = current.models.openrouter || '';
  const wrap = el('div', { className: 'olist orlist' });
  if (orList === null) {
    if (orError) wrap.append(el('div', { className: 'why', textContent: orError }), button('Try again', 'secondary', loadOrList));
    else {
      wrap.append(el('div', { className: 'muted', textContent: 'Loading the model list...' }));
      if (!orLoading) loadOrList();
    }
    row.append(wrap);
    return;
  }
  const picks = orPicks(orList);
  if (saved && orList.includes(saved) && !picks.includes(saved)) picks.unshift(saved);
  const group = el('div', { role: 'radiogroup', ariaLabel: 'OpenRouter models' });
  for (const id of picks) {
    const r = el('input', { type: 'radio', name: 'ormodel', value: id, checked: id === saved });
    r.addEventListener('change', () => r.checked && pickOpenRouter(id));
    group.append(el('label', {}, r, el('span', { textContent: orThinking.has(id) ? `${id} (${OR_SLOW_TAG})` : id })));
  }
  wrap.append(group);
  if (saved && orThinking.has(saved)) wrap.append(el('div', { className: 'why', textContent: `${saved} always thinks before it writes. For a short email that is most of the wait. The other models here answer in a few seconds.` }));
  const dl = el('datalist', { id: 'orAll' });
  dl.append(...orList.map((id) => el('option', { value: id })));
  const box = el('input', { type: 'text', className: 'orsearch', placeholder: '', ariaLabel: 'Search all OpenRouter models' });
  box.setAttribute('list', 'orAll');
  const use = button('Use', 'secondary', () => {
    const v = box.value.trim();
    if (orList.includes(v)) pickOpenRouter(v);
    else setCommandNote(note, 'Pick a name from the list.');
  });
  const note = el('span', { className: 'muted' });
  wrap.append(el('div', { className: 'muted', style: 'margin-top:6px', textContent: `Or search all ${orList.length} models:` }), el('div', { className: 'cmd' }, box, use, dl), note);
  row.append(wrap);
}
function setCommandNote(node, text) {
  node.textContent = text;
}

async function loadOllamaList() {
  const paired = !!(lastHealth && lastHealth.pairedToCaller && lastHealth.havePairing);
  const b = lastBackends && lastBackends.ollama;
  if (!paired || !b || b.running === false) return (ollamaList = null);
  const r = await send('ollamaModels');
  ollamaList = r && r.ok && Array.isArray(r.data.models) ? r.data : null;
  return ollamaList;
}

async function pickLocal(name) {
  await save({ models: { ollama: name } }, `Local model set to ${name}.`);
  $('m_ollama').value = current.models.ollama || '';
  await check(); // the bridge says Ready for this one now
  if (ready('ollama') && !ready(current.backend)) await pickDefault('ollama', 'Local');
}

function showModels(backends) {
  const box = $('models');
  box.replaceChildren();
  // Bridge not running: one line instead of three cards saying the same.
  if (!backends) return void renderNext();
  const chosen = current ? current.backend : 'ollama';
  const sug = backends ? suggestedDefault() : '';
  const more = el('details', { className: 'more', open: moreOpen === null ? chosen === 'openrouter' : moreOpen });
  more.addEventListener('toggle', () => (moreOpen = more.open));
  more.append(el('summary', { textContent: 'More: OpenRouter (pay per use, needs an API key)' }));
  for (const [id, name, sub] of MODELS) {
    const b = backends ? backends[id] : null;
    const st = modelState(id, b);
    const radio = el('input', { type: 'radio', name: 'defBackend', value: id, checked: chosen === id });
    // Not ready: can be looked at, but not chosen (the current one stays checked).
    radio.disabled = !st.ready && chosen !== id;
    radio.addEventListener('change', () => radio.checked && pickDefault(id, name));
    const pick = el('label', { className: 'pick' }, radio, el('span', { textContent: chosen === id ? 'In use' : 'Use this one' }));
    pick.hidden = !st.ready;
    const head = el('div', { className: 'mhead' }, el('span', { className: 'mname', textContent: name }), el('span', { className: 'msub', textContent: sub }));
    if (id === sug && chosen !== id && !ready(chosen)) head.append(el('span', { className: 'badge', textContent: 'Suggested' }));
    const word = el('span', { className: `word ${st.cls}`, textContent: st.word });
    if (b && b.detail) word.title = b.detail;
    const line = el('div', { className: 'mline' }, head, word, pick);
    const row = el('div', { className: 'mrow' }, line);
    row.dataset.backend = id;
    if (st.action === 'signin-again') {
      const again = button('Sign in again', 'secondary', null);
      again.dataset.connect = id;
      again.addEventListener('click', () => connect(id, name, again));
      line.append(again);
    }
    if (st.why) {
      const why = el('div', { className: 'why', textContent: st.why });
      if (st.action === 'signin') {
        const sb = button(`Sign in to ${name}`, '', null);
        sb.dataset.connect = id;
        sb.addEventListener('click', () => connect(id, name, sb));
        why.append(' ', sb);
      }
      if (st.action === 'install') why.append(' ', link(`How to install ${id === 'claude' ? 'Claude Code' : 'Codex'}`, LINKS[id]), ' ', button('Check again', 'secondary', check));
      if (st.action === 'getollama') {
        why.append(' ', link('Get Ollama', LINKS.ollama), ' ', button('Check again', 'secondary', check));
        why.append(el('div', { className: 'muted', style: 'margin-top:4px', textContent: `Then, in the Ollama app, download a small model such as ${SMALL_MODEL} (about 2 GB). Skip this if you use Claude or Codex.` }));
      }
      if (st.action === 'pull') {
        why.append(' ', button('Check again', 'secondary', check));
        const cmd = `ollama pull ${SMALL_MODEL}`;
        const copy = button('Copy', 'secondary copycmd', null);
        copyButton(copy, cmd);
        why.append(el('div', { className: 'muted', style: 'margin-top:4px', textContent: 'Or in Terminal:' }), el('div', { className: 'cmd' }, setCommand(el('code'), cmd), copy));
      }
      if (st.action === 'orkey') {
        const copy = button('Copy', 'secondary copycmd', null);
        copyButton(copy, OR_CMD);
        why.append(el('div', { className: 'cmd' }, setCommand(el('code'), OR_CMD), copy), el('div', { className: 'muted', style: 'margin-top:4px', textContent: 'Your key goes into the macOS Keychain. It is never shown or asked for on this page. Then click ' }, button('Check again', 'secondary', check), '.'));
      }
      if (st.action === 'recheck') why.append(' ', button('Check again', 'secondary', check));
      if (st.action === 'advanced') why.append(' ', button('Open Advanced', 'secondary', () => (location.hash = 'advanced')));
      row.append(why);
    }
    // Local: the models Ollama has, as radio rows (needs pairing).
    if (id === 'ollama' && st.action === 'olist') {
      if (ollamaList && ollamaList.models.length) ollamaRows(row);
      else if (!(lastHealth && lastHealth.pairedToCaller && lastHealth.havePairing)) row.append(el('div', { className: 'why', textContent: 'Pair first (step 2) to see your models here.' }));
    }
    if (id === 'openrouter' && b && b.keyPresent) orRows(row);
    if (id === 'openrouter') more.append(row);
    else box.append(row);
  }
  box.append(more);
  showBackend(chosen);
  renderNext();
}

async function pickDefault(id, name) {
  await save({ backend: id }, `Default model set to ${name}.`);
  showBackend(current.backend);
  if (lastBackends) showModels(lastBackends);
}

let connPoll = null;
async function connect(id, name, btn) {
  btn.disabled = true;
  const r = await send('connect', { backend: id });
  if (!r.ok) {
    btn.disabled = false;
    $('connMsg').textContent = `${r.error.message} ${r.error.fix || ''}`;
    return;
  }
  $('connMsg').textContent = `A Terminal window opened. Finish signing in to ${name} there. This page checks again every few seconds.`;
  clearInterval(connPoll);
  let tries = 0;
  connPoll = setInterval(async () => {
    tries++;
    const h = await send('health');
    if (h.ok) {
      lastHealth = h.data;
      showModels((lastBackends = h.data.backends || {}));
    }
    const b = h.ok && h.data.backends && h.data.backends[id];
    if ((b && b.signedIn === true) || tries >= 24) {
      clearInterval(connPoll);
      $('connMsg').textContent = b && b.signedIn === true ? `${name} is connected.` : 'Still not signed in. Click Sign in to try again.';
      // First model that works and nothing else is in use: offer it right away.
      if (b && b.signedIn === true && !ready(current.backend)) $('connMsg').textContent += ` Click "Use this one" on its card to write with ${name}.`;
      renderSteps();
    }
  }, 5000);
}

// ---------- Writing: sign-off click-through ----------
let suggestion = '';
function signoffValue() {
  const kind = chipValue('closing');
  const closing = kind === '__none' ? '' : kind === '__other' ? $('signoffClose').value : kind;
  return SO.compose(closing, $('signoffName').value);
}
function updateSignoffPreview() {
  const v = signoffValue();
  $('signoffPreview').textContent = v || '(nothing will be added)';
  $('otherBox').hidden = chipValue('closing') !== '__other';
  const same = current && current.signoffOn === true && v === current.signoff;
  $('signoffSave').disabled = !v || same;
  $('signoffSave').textContent = same ? 'Saved' : 'Save sign-off';
}
function renderSignoffNow() {
  const on = current.signoffOn === true && !!String(current.signoff || '').trim();
  $('signoffNow').textContent = on ? `Now: "${current.signoff.replace(/\n/g, ' / ')}" is added to every draft.` : 'Now: no sign-off. Pick one below and click Save.';
  $('signoffOff').hidden = !on;
}
function setSignoffFields(text) {
  const p = SO.parse(text);
  const pick = p.kind === 'none' ? 'Best,' : p.kind === 'other' ? '__other' : p.closing;
  chipGroup($('signoffChips'), 'closing', [...SO.CLOSINGS.map((c) => [c, c]), ['__none', 'None'], ['__other', 'Other']], pick, updateSignoffPreview);
  if (p.kind === 'other') $('signoffClose').value = p.closing;
  if (p.name || p.kind !== 'none') $('signoffName').value = p.name;
}
function loadSignoff() {
  setSignoffFields(current.signoff || '');
  if (!$('signoffName').value && nameHint) {
    $('signoffName').value = nameHint;
    $('nameNote').textContent = 'From your Gmail account. Change it if you like.';
  }
  renderSignoffNow();
  updateSignoffPreview();
}
for (const id of ['signoffName', 'signoffClose']) $(id).addEventListener('input', updateSignoffPreview);
$('signoffSave').addEventListener('click', async () => {
  const v = signoffValue();
  if (!v) return;
  await save({ signoff: v, signoffOn: true, signoffDismissed: false }, 'Sign-off saved. It is added to every new draft.');
  renderSignoffNow();
  updateSignoffPreview();
  showSuggestion(suggestion);
});
$('signoffOff').addEventListener('click', async () => {
  await save({ signoffOn: false }, 'Sign-off is off.');
  renderSignoffNow();
  updateSignoffPreview();
});

// "Suggested from your sent emails": one more chip; nothing is saved until Save.
function showSuggestion(text) {
  suggestion = text || '';
  const box = $('signoffSuggest');
  const same = (a, b) => String(a || '').replace(/\s+/g, ' ').trim().toLowerCase() === String(b || '').replace(/\s+/g, ' ').trim().toLowerCase();
  if (!suggestion || (current.signoffOn === true && same(suggestion, current.signoff))) {
    box.hidden = true;
    box.replaceChildren();
    return;
  }
  const use = el('button', { className: 'chipbtn', id: 'useSuggest', type: 'button', textContent: `Suggested from your sent emails: ${suggestion.replace(/\n/g, ' ')}` });
  use.addEventListener('click', () => {
    setSignoffFields(suggestion);
    updateSignoffPreview();
    $('signoffSave').focus();
  });
  box.replaceChildren(use);
  box.hidden = false;
}

// ---------- Writing preferences and Advanced text fields: save on change ----------
$('style').addEventListener('change', () => save({ style: $('style').value }, 'Writing preferences saved.'));
for (const k of ['ollama', 'claude', 'codex', 'openrouter']) {
  $(`m_${k}`).addEventListener('change', async () => {
    await save({ models: { [k]: $(`m_${k}`).value } }, 'Model name saved.');
    if (lastBackends) showModels(lastBackends); // an OpenRouter id may make it ready
  });
}
$('port').addEventListener('change', async () => {
  const p = Number($('port').value);
  if (!(Number.isInteger(p) && p > 1024 && p < 65536)) {
    saved('Port must be a number from 1025 to 65535.');
    $('port').value = current.port;
    return;
  }
  await save({ port: p }, `Port set to ${p}.`);
  await check();
});

$('forget').addEventListener('click', async () => {
  await send('forgetPairing');
  saved('This browser forgot its pairing.');
  $('pairMsg').textContent = '';
  await check();
});

// Background bridge commands (Advanced).
function renderBackground() {
  const box = $('bgCmds');
  box.replaceChildren();
  const h = lastHealth;
  const c = cmds();
  if (!c) {
    $('bgNow').textContent = 'Pair this browser with a running bridge once to see these commands.';
    return;
  }
  const auto = h && h.pairedToCaller ? h.autoStart : bridgeInfo.autoStart;
  $('bgNow').textContent = auto ? 'Auto-start is on: the bridge starts by itself when you log in.' : 'Auto-start is off.';
  const rows = [
    ['Start now and at every login', c.install],
    ['Is it running?', c.status],
    ['Open pairing for one more Chrome profile (shows a 6-digit code)', c.pairWindow],
    ['Restart it', c.restart],
    ['Turn auto-start off', c.uninstall],
    ['Forget every paired browser (then pair again)', c.reset],
  ];
  for (const [label, cmd] of rows) {
    const copy = el('button', { className: 'secondary', textContent: 'Copy', type: 'button' });
    copyButton(copy, cmd);
    box.append(el('div', { className: 'muted', style: 'margin-top:8px', textContent: label }), el('div', { className: 'cmd' }, setCommand(el('code'), cmd), copy));
  }
}

// ---------- Privacy and learning ----------
async function refreshStyleCount() {
  const r = await send('styleList');
  $('styleCount').textContent = r.ok ? `Examples stored: ${r.data.count}` : 'Examples stored: unknown (bridge not reachable)';
  showSuggestion(r.ok ? r.data.suggestedSignoff : '');
  return r;
}

$('learnStyle').addEventListener('change', () => save({ learnStyle: $('learnStyle').checked }, $('learnStyle').checked ? 'Learning is on.' : 'Learning is off. Nothing new is stored, and stored examples are not used.'));
$('examplesCloud').addEventListener('change', () => save({ examplesCloud: $('examplesCloud').checked }, $('examplesCloud').checked ? 'Examples will also go to cloud models.' : 'Examples stay with the local model only.'));

// Grouped by account ("Account 1", "Account 2", ...). The tags are one-way
// codes; the addresses are never stored, so they cannot be shown.
async function showAccounts() {
  const r = await refreshStyleCount();
  const box = $('styleAccounts');
  box.hidden = false;
  box.replaceChildren();
  if (!r.ok) {
    box.textContent = r.error ? `${r.error.message} ${r.error.fix || ''}` : 'Could not load.';
    return;
  }
  if (!r.data.examples.length) {
    box.textContent = 'No examples yet.';
    return;
  }
  const order = r.data.accounts.map((a) => a.account);
  const named = order.filter((x) => x !== 'unknown');
  for (const acct of order) {
    const list = r.data.examples.filter((e) => e.acct === acct);
    const name = acct === 'unknown' ? 'Unknown account' : `Account ${named.indexOf(acct) + 1}`;
    const del = el('button', { className: 'secondary', textContent: 'Delete', type: 'button' });
    del.dataset.account = acct;
    del.addEventListener('click', async () => {
      if (!confirm(`Delete the ${list.length} examples of ${name}? This cannot be undone.`)) return;
      await send('styleClear', { account: acct });
      await showAccounts();
    });
    const head = el('div', { className: 'row', style: 'margin-top:8px' }, el('b', { textContent: `${name} (${list.length} example${list.length === 1 ? '' : 's'})` }), del);
    const pre = el('pre', { style: 'white-space:pre-wrap;font-size:12px;max-height:200px;overflow:auto', textContent: list.map((e) => `[${e.t.slice(0, 10)} ${e.lang}]\n${e.text}`).join('\n\n') });
    box.append(head, pre);
  }
}
$('styleView').addEventListener('click', showAccounts);
$('styleClear').addEventListener('click', async () => {
  if (!confirm('Delete all stored style examples, for every account? This cannot be undone.')) return;
  await send('styleClear');
  $('styleAccounts').replaceChildren();
  $('styleAccounts').hidden = true;
  await refreshStyleCount();
});

$('loadModels').addEventListener('click', async () => {
  $('orMsg').textContent = 'Loading...';
  const r = await send('openrouterModels');
  if (!r.ok) {
    $('orMsg').textContent = r.error.message;
    return;
  }
  $('orModels').replaceChildren(...r.data.models.map((id) => el('option', { value: id })));
  $('orMsg').textContent = `${r.data.models.length} models. Start typing in the box to search.`;
});

load();
