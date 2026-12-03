'use strict';
// Output cleanup. Pure functions. Models sometimes add preambles, markdown,
// placeholders, or em dashes even when told not to; this removes them.

const CJK = /[　-〿㐀-鿿＀-￯]/;

// Only lines that clearly talk to the user about the draft are removed.
// Losing a real line is worse than keeping a stray one, so these rules are
// narrow on purpose.
const PREAMBLE_RE = /^(sure|certainly|of course|okay)?[,!. ]*(here('s| is)|below is) (the|your|a) ([\w-]+ ){0,2}(email|draft|reply|version)\b.*:$/i;
const PREAMBLE_ZH_RE = /^(好的|当然)?[，,!！。 ]*(以下是|这是)(润色后的|修改后的|您的)?(邮件|草稿|回复)[:：]$/;

function isPreamble(line) {
  const l = line.trim();
  if (l.length > 80) return false;
  if (PREAMBLE_RE.test(l) || PREAMBLE_ZH_RE.test(l)) return true;
  // "Email:" / "Polished draft:" alone
  return /^((polished|revised|final|improved|updated)\s+)?(email|draft|reply)\s*:$/i.test(l);
}

// A closing line that refers to the draft itself, and starts like an offer.
function isPostamble(line) {
  const l = line.trim();
  if (l.length > 160) return false;
  const starter = /^(let me know|would you like|if you('d| would)? like|i can (also )?|want me to|shall i|do you want)\b/i.test(l);
  const selfRef = /\b(this|the) (draft|email|version|reply)\b|\b(tone|shorter|longer|rewrite|polish)\b/i.test(l);
  if (starter && selfRef && !/^feel free/i.test(l)) return true;
  if (/^(如果|如需|需要).*(调整|修改|润色)(这|此)?(封)?(邮件|草稿|版本)?.*$/.test(l) && /(调整|修改|润色)/.test(l) && /(邮件|草稿|版本|语气)/.test(l)) return true;
  return false;
}

function stripThinking(s) {
  return s.replace(/<think>[\s\S]*?<\/think>/gi, '').replace(/^[\s\S]*?<\/think>/i, '');
}

function stripFences(s) {
  const m = s.match(/^\s*```[a-zA-Z]*\n([\s\S]*?)\n```\s*$/);
  return m ? m[1] : s.replace(/^```[a-zA-Z]*\s*$/gm, '');
}

function looksMarkdown(s) {
  let n = 0;
  if (/^#{1,6}\s+\S/m.test(s)) n++;
  if (/\*\*[^*\n]+\*\*/.test(s)) n++;
  if (/^\s*[*•]\s+\S/m.test(s)) n++;
  if (/`[^`\n]+`/.test(s)) n++;
  return n >= 2;
}

function stripMarkdown(s) {
  // Headings only when the text is clearly markdown, the line is short, and
  // it is not something like "# of seats: 4".
  if (looksMarkdown(s)) s = s.replace(/^#{1,6}\s+(?!of\b)(\S.{0,58})$/gim, '$1');
  return s
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/(^|[\s(])\*(\S[^*\n]*?)\*(?=[\s).,!?:;]|$)/gm, '$1$2')
    .replace(/^\s*[*•]\s+/gm, '- ')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)/g, '$1 ($2)');
}

// Replace em dashes with commas or periods. En dashes (ranges like 3–5)
// are left alone.
function replaceDashes(s) {
  const lines = s.split('\n').map((line) => {
    let l = line;
    // Chinese double dash
    l = l.replace(/\s*(——|—{2,})\s*/g, (m, d, off, str) => {
      const after = str.slice(off + m.length);
      return after.trim() === '' ? '。' : '，';
    });
    // dash at end of line (or before closing quote) -> period
    l = l.replace(/\s*[—―]\s*$/g, '.');
    // dash at start of line used as a bullet -> keep as hyphen bullet
    l = l.replace(/^(\s*)—\s+/g, '$1- ');
    // number ranges like 3—5 -> en dash
    l = l.replace(/(\d)\s*[—―]\s*(\d)/g, '$1–$2');
    // mid-sentence em dash -> comma (CJK context gets a Chinese comma)
    l = l.replace(/(\S?)\s*[—―]\s*(\S?)/g, (m, a, b) => {
      const cjk = CJK.test(a) || CJK.test(b);
      return a + (cjk ? '，' : ', ') + b;
    });
    // tidy ", ," and ",." artifacts
    l = l.replace(/,\s*,/g, ',').replace(/,\s*([.!?])/g, '$1').replace(/ +,/g, ',').replace(/，\s*，/g, '，');
    return l;
  });
  return lines.join('\n');
}

function fillPlaceholders(s, ctx) {
  const signName = ctx.signName || '';
  const first = ctx.recipientFirstName || '';
  let out = s;
  const selfName = /\[(your name|name of sender|sender'?s? name|你的名字|您的姓名|姓名)\]/gi;
  if (signName) out = out.replace(selfName, signName);
  // No known name: drop a line that is only the sender-name placeholder.
  else out = out.replace(/^[ \t]*\[(your name|name of sender|sender'?s? name|你的名字|您的姓名|姓名)\][ \t]*$/gim, '');
  if (first) out = out.replace(/\[(recipient('s)? name|name|their name|收件人姓名|对方姓名)\]/gi, first);
  return out;
}

function trimEdges(lines) {
  const isBlank = (l) => !l.trim();
  while (lines.length && isBlank(lines[0])) lines.shift();
  while (lines.length && isBlank(lines[lines.length - 1])) lines.pop();
  return lines;
}

function cleanOutput(raw, opts = {}) {
  let s = typeof raw === 'string' ? raw : '';
  s = s.replace(/\r\n?/g, '\n');
  s = stripThinking(s);
  s = stripFences(s.trim());

  let lines = trimEdges(s.split('\n'));

  // Subject line: take it when wanted (first 3 lines), drop a stray one on
  // the first line when not wanted.
  let subject = '';
  const subjRe = /^\s*(\*\*)?\s*(subject|主题|標題|标题)\s*(\*\*)?\s*[:：]\s*(.*)$/i;
  for (let i = 0; i < Math.min(lines.length, opts.wantSubject ? 3 : 1); i++) {
    const m = lines[i].match(subjRe);
    if (m) {
      subject = m[4].replace(/\*\*/g, '').trim();
      lines.splice(i, 1);
      break;
    }
  }
  lines = trimEdges(lines);

  // Preamble at the top (up to 2 lines).
  for (let k = 0; k < 2 && lines.length; k++) {
    if (isPreamble(lines[0])) {
      lines.shift();
      lines = trimEdges(lines);
    } else break;
  }
  // Postamble at the bottom: only when set apart by a blank line or "---".
  for (let k = 0; k < 2 && lines.length > 2; k++) {
    const last = lines[lines.length - 1];
    const prev = lines[lines.length - 2];
    const apart = !prev.trim() || /^[-_=*]{3,}$/.test(prev.trim());
    if (apart && isPostamble(last)) {
      lines.pop();
      lines = trimEdges(lines);
      if (lines.length && /^[-_=*]{3,}$/.test(lines[lines.length - 1].trim())) lines.pop();
      lines = trimEdges(lines);
    } else break;
  }
  // A lone separator at the top
  if (lines.length && /^[-_=*]{3,}$/.test(lines[0].trim())) lines.shift();

  s = lines.join('\n');
  s = stripMarkdown(s);
  s = replaceDashes(s);
  s = fillPlaceholders(s, opts);
  s = s.replace(/[ \t]+$/gm, '').replace(/\n{3,}/g, '\n\n').trim();

  subject = replaceDashes(stripMarkdown(subject)).replace(/^["'“”]+|["'“”]+$/g, '').trim();
  return { body: s, subject: opts.wantSubject ? subject : '' };
}

// Pull a sign-off name out of free-text style preferences, e.g.
// "Sign off as Sam" or "署名：小王".
function signNameFromStyle(style) {
  if (typeof style !== 'string') return '';
  const m = style.match(/sign(?:\s|-)?(?:off|ed)?\s*(?:as|with|:)\s*["']?([^\n"',.;]{1,40})/i) || style.match(/署名\s*[:：为是]?\s*([^\n，。,;；]{1,20})/);
  return m ? m[1].trim() : '';
}

function firstNameFromRecipient(r) {
  if (typeof r !== 'string') return '';
  let name = r.replace(/<[^>]*>/g, '').replace(/["']/g, '').trim();
  if (!name || name.includes('@')) return '';
  if (name.includes(',')) name = name.split(',')[1].trim(); // "Last, First"
  return name.split(/\s+/)[0];
}

module.exports = { cleanOutput, replaceDashes, stripMarkdown, stripThinking, signNameFromStyle, firstNameFromRecipient, fillPlaceholders };
