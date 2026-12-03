'use strict';
// Sign-off ("Best,\nAlex"). Pure functions, no I/O.
//
// The sign-off is added by code, never by the model: the model is told not to
// write a closing line or a name, then applySignoff() adds a blank line and
// the user's sign-off to the end of the result. suggestSignoff() looks at the
// user's stored sent emails and finds the closing she uses most.

const MAX_CHARS = 200;
const MAX_LINES = 4;

// Closing words, alone on a line, with optional punctuation.
const CLOSING_WORDS = [
  'best', 'best regards', 'best wishes', 'all the best', 'all best', 'kind regards', 'warm regards', 'warmest regards',
  'regards', 'many thanks', 'thanks', 'thank you', 'thanks so much', 'thanks again', 'thank you so much', 'cheers',
  'sincerely', 'yours', 'yours sincerely', 'warmly', 'talk soon', 'take care', 'with thanks', 'with gratitude',
  '谢谢', '多谢', '感谢', '此致', '此致敬礼', '祝好', '顺祝商祺', '祝顺利', '敬上',
];
const CLOSING_RE = new RegExp(`^(${CLOSING_WORDS.map((w) => w.replace(/ /g, '\\s+')).join('|')})\\s*[,，.!！。]?$`, 'i');

function isClosingLine(line) {
  return CLOSING_RE.test(String(line || '').trim());
}

// Clean what the user typed in Options: trimmed lines, no blank lines at the
// ends, at most 4 lines and 200 characters. Empty string if nothing usable.
function normalizeSignoff(s) {
  if (typeof s !== 'string') return '';
  const lines = s
    .replace(/\r\n?/g, '\n')
    .replace(/\u0000/g, '')
    .split('\n')
    .map((l) => l.replace(/\s+/g, ' ').trim());
  while (lines.length && !lines[0]) lines.shift();
  while (lines.length && !lines[lines.length - 1]) lines.pop();
  const out = lines.slice(0, MAX_LINES).join('\n');
  return out.length > MAX_CHARS ? '' : out;
}

// Case and whitespace insensitive form, for "already ends with it".
const squash = (s) => String(s || '').replace(/\s+/g, ' ').trim().toLowerCase();

// Does the text already end with the sign-off, as whole words?
// ("Say thanks to Sal" does not end with the sign-off "Al".)
function endsWithSignoff(text, so) {
  const a = squash(text);
  const b = squash(so);
  if (!b || !a.endsWith(b)) return false;
  if (a.length === b.length) return true;
  return /[\s,.!?;:，。！？；：]/.test(a[a.length - b.length - 1]);
}

// The name in her sign-off: its last line, unless that line is only a
// closing word ("Thanks!"). Lower case, or '' if none.
function signoffName(so) {
  const lines = so.split('\n');
  const last = lines[lines.length - 1].trim();
  return isClosingLine(last) ? '' : last.toLowerCase();
}

// Add the sign-off to the end of a model result. Leaves the text alone when it
// already ends with the same sign-off. A closing the model wrote anyway is
// dropped first, so the email does not close twice, but only when it is
// clearly a closing: a closing word alone on the last line ("Best,"), or a
// closing plus HER name ("Best regards,\nAlex", "Thanks, Alex"). Any other last
// line is kept ("Thanks!\nSee you then" stays), because losing a real line of
// her email is worse than a doubled closing.
function applySignoff(text, signoff) {
  const so = normalizeSignoff(signoff);
  const body = String(text || '').replace(/\s+$/, '');
  if (!so) return body;
  if (endsWithSignoff(body, so)) return body;
  const lines = body.split('\n');
  const name = signoffName(so);
  const idx = [];
  for (let i = lines.length - 1; i >= 0 && idx.length < 2; i--) if (lines[i].trim()) idx.push(i);
  let cut = -1;
  if (idx.length === 2) {
    const last = lines[idx[0]].trim();
    const prev = lines[idx[1]].trim();
    const one = last.match(/^(.{2,25}?)[,，]\s*(\S.{0,24})$/);
    if (isClosingLine(last)) cut = idx[0];
    else if (name && last.toLowerCase() === name && isClosingLine(prev)) cut = idx[1];
    else if (name && one && isClosingLine(one[1] + ',') && one[2].trim().toLowerCase() === name) cut = idx[0];
  }
  const kept = cut >= 0 ? lines.slice(0, cut).join('\n').replace(/\s+$/, '') : body;
  return kept ? `${kept}\n\n${so}` : so;
}

// A name line under a closing: short, no digits, no @, at most 4 words.
function nameLike(line) {
  const l = String(line || '').trim();
  return l.length > 0 && l.length <= 30 && !/[\d@:/]/.test(l) && l.split(/\s+/).length <= 4 && !isClosingLine(l);
}

// The closing at the end of one sent email, or '' if none.
//   "Best,\nAlex"  (closing line, then a name line)
//   "Best, Alex"   (one short line that starts with a closing word)
//   "Thanks!"     (a closing line alone)
function closingOf(text) {
  const lines = String(text || '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  if (lines.length < 2) return '';
  const last = lines[lines.length - 1];
  const prev = lines[lines.length - 2];
  if (isClosingLine(prev) && nameLike(last)) return `${prev}\n${last}`;
  if (isClosingLine(last)) return last;
  const m = last.match(/^(.{2,25}?)[,，]\s*(\S.{0,24})$/);
  if (m && isClosingLine(m[1] + ',') && nameLike(m[2])) return last;
  return '';
}

// The closing used most often across the examples (at least twice). Ties go
// to the most recent one. Returns '' when there is no clear habit.
function suggestSignoff(examples) {
  if (!Array.isArray(examples)) return '';
  const counts = new Map();
  examples.forEach((e, i) => {
    const text = e && typeof e === 'object' ? e.text : e;
    const c = closingOf(text);
    if (!c) return;
    const key = squash(c);
    const cur = counts.get(key) || { n: 0, last: -1, form: c };
    cur.n++;
    cur.last = i;
    cur.form = c; // newest spelling wins
    counts.set(key, cur);
  });
  let best = null;
  for (const v of counts.values()) {
    if (v.n < 2) continue;
    if (!best || v.n > best.n || (v.n === best.n && v.last > best.last)) best = v;
  }
  return best ? best.form : '';
}

module.exports = { applySignoff, endsWithSignoff, normalizeSignoff, suggestSignoff, closingOf, isClosingLine, MAX_CHARS, MAX_LINES };
