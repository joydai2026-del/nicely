'use strict';
// Sign-off picker logic shared by the Gmail panel and the Options page.
// Pure functions, no DOM. The stored format is the bridge's: one string,
// closing line then name line ("Best,\nAlex"), plus the signoffOn flag.
(function (root) {
  const CLOSINGS = ['Best,', 'Thanks,', 'Best regards,', 'Kind regards,', 'Warm regards,', 'Cheers,'];

  // closing: one of CLOSINGS, '' for None, or any text (Other).
  function compose(closing, name) {
    const c = String(closing || '').replace(/\s+/g, ' ').trim().slice(0, 60);
    const n = String(name || '').replace(/\s+/g, ' ').trim().slice(0, 60);
    if (c && n) return `${c}\n${n}`;
    return c || n;
  }

  // A stored sign-off back into { closing, name, kind }. kind: 'chip'
  // (closing is one of CLOSINGS), 'other', or 'none'.
  function parse(text) {
    const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n').map((l) => l.trim()).filter(Boolean);
    if (!lines.length) return { closing: '', name: '', kind: 'none' };
    let closing = lines[0];
    let name = lines.slice(1).join(' ');
    // One line such as "Best, Alex": a known closing, then the name.
    if (lines.length === 1) {
      const hit = CLOSINGS.find((c) => closing.toLowerCase().startsWith(c.toLowerCase()) && closing.length > c.length);
      if (hit) {
        name = closing.slice(hit.length).trim();
        closing = hit;
      }
    }
    const chip = CLOSINGS.find((c) => c.toLowerCase() === closing.toLowerCase());
    return chip ? { closing: chip, name, kind: 'chip' } : { closing, name, kind: 'other' };
  }

  // First name from Gmail's account button label, for example
  // "Google Account: Alex Kim\n(alex@example.com)". Never from the address:
  // a label with no name gives ''.
  function firstNameFromAccountLabel(label) {
    const m = String(label || '').match(/^[^:：]{1,40}[:：]\s*([^\n(（]+?)\s*(?:[\n(（]|$)/);
    if (!m) return '';
    const name = m[1].trim();
    if (!name || /@/.test(name) || /^[\w.+-]+\.[a-z]{2,}$/i.test(name)) return '';
    const first = name.split(/\s+/)[0];
    return first.length <= 40 ? first : '';
  }

  const api = { CLOSINGS, compose, parse, firstNameFromAccountLabel };
  root.jotmailSignoff = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
