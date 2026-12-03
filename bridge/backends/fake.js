'use strict';
// Test-only backend. Enabled only when JOTMAIL_FAKE_BACKEND=1.
// Output contains HTML characters and an em dash on purpose, so tests can
// check escaping and cleanup. Never reads the thread back out.

const { RunError } = require('../lib/run');

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    if (signal)
      signal.addEventListener('abort', () => {
        clearTimeout(t);
        reject(new RunError('ABORTED', 'Request was cancelled.'));
      });
  });
}

module.exports = {
  id: 'fake',
  label: 'Fake (tests only)',
  local: true,
  defaultModel: 'fake-1',

  async check() {
    return { ok: true, detail: 'Fake backend for tests.' };
  },

  async generate({ prompt, signal, timeoutMs = 120000 }, ctx = {}) {
    const n = prompt.normalized || {};
    const notes = n.notes || '';
    if (/FAKE_FAIL/.test(notes)) throw new RunError('BACKEND_FAILED', 'Fake backend failed on purpose.');
    const delay = /FAKE_SLOW/.test(notes) ? 60000 : Number((ctx.env || process.env).JOTMAIL_FAKE_DELAY_MS || 50);
    if (delay > timeoutMs) {
      await sleep(timeoutMs, signal);
      throw new RunError('TIMEOUT', `Timed out after ${Math.round(timeoutMs / 1000)} s.`);
    }
    await sleep(delay, signal);
    const subj = prompt.wantSubject ? 'SUBJECT: Quick update\n\n' : '';
    const topic = notes ? notes.split('\n')[0].slice(0, 80) : n.body ? 'your draft' : 'this';
    // Context summary: counts only, never the content itself.
    const meta = `(fake context: reply=${n.isReply ? 1 : 0} thread=${(n.thread || []).length} recipients=${(n.recipients || []).length} subject=${n.subject ? 1 : 0} draft=${n.body ? 1 : 0} draftChars=${(n.body || '').length} tone=${n.tone} lang=${n.language} len=${n.length} action=${n.action || '-'} examples=${(n.examples || []).length})`;
    return `${subj}Here is your email:\n\nHi there,\n\nThanks for the note about ${topic} — I will follow up.\nPlease check <b>this</b> & "that".\n${meta}\n\nBest,\n[Your Name]`;
  },
};
