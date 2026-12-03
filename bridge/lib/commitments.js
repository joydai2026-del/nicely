'use strict';
// Cheap guard: find commitments (dates, weekdays, times, "I will ...",
// "happy to ...") and links or email addresses that the model added but the
// user's notes and draft do not contain. Returned as warnings for the panel. Never used to change the text.

// Each weekday / relative day, and the ways a user may already have written it.
const DAY_ALIASES = {
  monday: ['monday', 'mon', '周一', '星期一', '礼拜一'],
  tuesday: ['tuesday', 'tue', 'tues', '周二', '星期二', '礼拜二'],
  wednesday: ['wednesday', 'wed', '周三', '星期三', '礼拜三'],
  thursday: ['thursday', 'thu', 'thur', 'thurs', '周四', '星期四', '礼拜四'],
  friday: ['friday', 'fri', '周五', '星期五', '礼拜五'],
  saturday: ['saturday', 'sat', '周六', '星期六', '礼拜六'],
  sunday: ['sunday', 'sun', '周日', '周天', '星期日', '星期天', '礼拜天'],
  tomorrow: ['tomorrow', 'tmrw', 'tmr', 'tmw', 'tomo', '明天'],
  tonight: ['tonight', 'tonite', '今晚'],
};
const MONTHS = {
  january: ['jan', 'january'], february: ['feb', 'february'], march: ['mar', 'march'], april: ['apr', 'april'],
  may: ['may'], june: ['jun', 'june'], july: ['jul', 'july'], august: ['aug', 'august'],
  september: ['sep', 'sept', 'september'], october: ['oct', 'october'], november: ['nov', 'november'], december: ['dec', 'december'],
};
const MONTH_RE = '(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|May|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const DAY_RE = '(monday|tuesday|wednesday|thursday|friday|saturday|sunday|tomorrow|tonight)';

function norm(s) {
  return String(s || '').toLowerCase().replace(/[’']/g, "'");
}
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// Whole-word test (CJK has no word boundaries, so a plain search there).
function hasWord(src, w) {
  if (/[㐀-鿿]/.test(w)) return src.includes(w);
  return new RegExp(`(^|[^a-z0-9])${esc(w)}($|[^a-z0-9])`, 'i').test(src);
}
const hasWill = (src) => /\b(will|shall|going to)\b|'ll\b/.test(src);

function dayKnown(src, day) {
  return (DAY_ALIASES[day] || [day]).some((a) => hasWord(src, a));
}
function monthOf(token) {
  const t = token.toLowerCase().replace(/\.$/, '');
  for (const [m, al] of Object.entries(MONTHS)) if (al.includes(t) || t === m) return m;
  return null;
}

// Returns a list of phrases from `output` that commit to something the
// user's `source` (notes + draft) does not mention.
function findNewCommitments(output, source) {
  const out = String(output || '');
  const src = norm(source);
  const found = [];
  const add = (phrase, known) => {
    const p = phrase.trim();
    if (!p || known || found.some((f) => f.toLowerCase() === p.toLowerCase())) return;
    found.push(p);
  };

  // "by Friday", "on Monday", "next week", "end of day", bare "tomorrow"
  for (const m of out.matchAll(new RegExp(`\\b(?:(?:by|on|before|until|next|this)\\s+)?${DAY_RE}\\b`, 'gi'))) add(m[0], dayKnown(src, m[1].toLowerCase()));
  for (const m of out.matchAll(/\b(?:by|before|until)?\s*(?:next week|this week|end of (?:the )?(?:day|week|month)|eod|eow)\b/gi)) add(m[0], hasWord(src, m[0].trim().toLowerCase().split(/\s+/).pop()));
  // "June 5", "May 12th" (bare "may" is not a month)
  for (const m of out.matchAll(new RegExp(`\\b${MONTH_RE}\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b`, 'g'))) {
    const mon = monthOf(m[1]);
    add(m[0], !!mon && MONTHS[mon].some((a) => hasWord(src, a)) && hasWord(src, m[2]));
  }
  for (const m of out.matchAll(new RegExp(`\\b${MONTH_RE.replace('May', 'may')}\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b`, 'gi'))) {
    if (m[1] === 'may') continue; // lower-case "may 3" is a verb, not a month
    const mon = monthOf(m[1]);
    add(m[0], !!mon && MONTHS[mon].some((a) => hasWord(src, a)) && hasWord(src, m[2]));
  }
  // 5/12 or 5/12/2026, but not 24/7
  for (const m of out.matchAll(/\b(\d{1,2})\/(\d{1,2})(?:\/\d{2,4})?\b/g)) {
    if (m[0] === '24/7') continue;
    const a = +m[1];
    const b = +m[2];
    if (!((a <= 12 && b <= 31) || (b <= 12 && a <= 31))) continue;
    add(m[0], src.includes(m[0]));
  }
  // "at 3pm", "at 10:30 am"
  for (const m of out.matchAll(/\bat\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/gi)) {
    const key = `${m[1]}${m[2] ? ':' + m[2] : ''}`;
    add(m[0], new RegExp(`(^|[^0-9:])${esc(key)}\\s*${m[3].toLowerCase()}`).test(src));
  }
  // "on the 12th"
  for (const m of out.matchAll(/\bon the (\d{1,2})(st|nd|rd|th)\b/gi)) add(m[0], hasWord(src, `${m[1]}${m[2].toLowerCase()}`));
  // "I will <verb>", "I'll <verb>", "we will <verb>", "I will be ..."
  for (const m of out.matchAll(/\b(?:i|we)\s+(?:will|shall)\s+([a-z]+)|\b(?:i|we)(?:'|’)ll\s+([a-z]+)/gi)) {
    const verb = (m[1] || m[2]).toLowerCase();
    add(m[0], hasWill(src) && hasWord(src, verb) && verb !== 'be');
  }
  // "happy to send / share / review / ..."
  for (const m of out.matchAll(/\b(?:happy|glad)\s+to\s+([a-z]+)/gi)) add(m[0], hasWord(src, m[1].toLowerCase()));

  // Chinese
  for (const m of out.matchAll(/我会|我们会|将于|我将/g)) add(m[0], src.includes(m[0]) || /会/.test(src));
  for (const m of out.matchAll(/(?:周|星期|礼拜)[一二三四五六日天]/g)) {
    const day = Object.keys(DAY_ALIASES).find((d) => DAY_ALIASES[d].includes(m[0]));
    add(m[0], day ? dayKnown(src, day) : src.includes(m[0]));
  }
  for (const m of out.matchAll(/\d{1,2}月\d{1,2}[日号]/g)) add(m[0], src.includes(m[0]));
  for (const m of out.matchAll(/明天|下周|本周/g)) add(m[0], src.includes(m[0]) || (m[0] === '明天' && dayKnown(src, 'tomorrow')));

  // Links and email addresses the user did not write (Round 10, M2). A model,
  // or text planted in the thread, can slip one into a polite email.
  const strip = (u) => u.replace(/[.,;:!?]+$/, '');
  // Known only when she wrote the same link or address as a whole item (so
  // "https://acme.co" is not known from "https://acme.co.uk").
  const known = (u) => new RegExp(`(^|[\\s<>"'(\\[{,;])${esc(u.toLowerCase())}($|[\\s<>"')\\]},;!?]|[.,;:!?](\\s|$))`).test(src);
  // With a scheme, with www., or a bare domain followed by a path (bit.ly/x).
  for (const m of out.matchAll(/\b(?:https?:\/\/|www\.)[^\s<>"'()\[\]{}]+|\b(?:[a-z0-9-]+\.)+[a-z]{2,}\/[^\s<>"'()\[\]{}]*/gi)) {
    const u = strip(m[0]);
    add(u, known(u));
  }
  for (const m of out.matchAll(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g)) {
    const e = strip(m[0]);
    add(e, known(e));
  }

  // Drop a short item that is already inside a longer one ("Friday" in "by Friday").
  return found.filter((p) => !found.some((q) => q !== p && q.toLowerCase().includes(p.toLowerCase())));
}

module.exports = { findNewCommitments };
