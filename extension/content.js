'use strict';
// jotmail content script for Gmail.
// - Finds compose bodies (new message, full screen, inline reply).
// - Adds a "Jot" pill to each compose's bottom toolbar (floating fallback)
//   and one panel per compose, each in a Shadow DOM.
// - Splits the body into: the user's own typed text, the signature, and the
//   quoted thread. Only the typed text is ever read as "draft" or replaced.
// - Reads only: the compose (subject, recipients, typed text) and, for inline
//   replies, the messages of the thread that is open on screen.
// - Never sends mail, never blocks or delays Send. Never calls the network
//   (the service worker does).
(() => {
  if (window.__jotmailLoaded === true) return; // an element with that id is not "loaded"
  window.__jotmailLoaded = true;

  const PRODUCT = 'Nicely'; // product name in the UI; rename here
  // Sign-off picker logic (extension/lib/signoff-pick.js, loaded first).
  const SO = globalThis.jotmailSignoff || null;

  const BODY_SELECTOR = [
    'div[contenteditable="true"][aria-label="Message Body"]',
    'div[contenteditable="true"][g_editable="true"]',
    'div[contenteditable="true"].editable[role="textbox"]',
  ].join(',');
  // Where the user's own text ends (first match in document order). Bare
  // <blockquote> is NOT a marker: Gmail's Indent button makes one inside
  // the user's own text.
  const MARKERS = '.gmail_signature_prefix, .gmail_signature, [data-smartmail="gmail_signature"], .gmail_quote, .gmail_quote_container, .gmail_attr';
  const SEND_SELECTOR = '[role="button"][data-tooltip^="Send"], [role="button"][aria-label^="Send"], .T-I.aoO';
  const THREAD_CAP = 6000;
  const HOST_ATTR = 'data-jotmail-host';
  const PANEL_W = 460; // full panel width in px
  const PILL_ATTR = 'data-jotmail-pill';

  const controllers = new Map(); // body element -> controller
  let nextId = 1;

  // ---------- finding composes ----------

  function isOurs(el) {
    return !!(el && el.closest && el.closest(`[${HOST_ATTR}], [${PILL_ATTR}]`));
  }

  function findBodies() {
    const out = [];
    for (const el of document.querySelectorAll(BODY_SELECTOR)) if (!isOurs(el) && !out.includes(el)) out.push(el);
    // Fallback: an editable textbox labelled as a message body in another language.
    for (const el of document.querySelectorAll('div[contenteditable="true"][role="textbox"][aria-label]')) {
      if (!out.includes(el) && !isOurs(el) && /message|body|邮件|正文/i.test(el.getAttribute('aria-label'))) out.push(el);
    }
    return out;
  }

  function countBodies(el, bodies) {
    let n = 0;
    for (const b of bodies) if (el.contains(b)) n++;
    return n;
  }

  // The smallest ancestor that holds this compose's subject, dialog, or Send
  // button, and no other compose body.
  function composeRoot(body, bodies) {
    let el = body.parentElement;
    let lastSingle = body.parentElement;
    for (let i = 0; el && i < 30; i++, el = el.parentElement) {
      if (el === document.body) break;
      if (countBodies(el, bodies) > 1) break;
      lastSingle = el;
      if (el.matches('[role="dialog"]')) return el;
      if (el.querySelector('input[name="subjectbox"]') && el.querySelector(SEND_SELECTOR)) return el;
    }
    return lastSingle || body.parentElement;
  }

  function isVisible(el) {
    return !!(el.offsetParent || el.getClientRects().length);
  }

  // ---------- reading text ----------

  // Gmail's own UI inside the compose body (for example the empty-body hint
  // "Press / for Help me write"). Structural rule, no class names (Gmail's
  // are obfuscated and change): an element with contenteditable="false",
  // no image or media, whose visible text all sits inside aria-hidden="true"
  // parts. Such an element is not her text: it is never read, sent, learned
  // from, written over, or restored by Undo.
  function textOutsideHidden(n) {
    if (n.nodeType === 3) return n.nodeValue;
    if (n.nodeType !== 1) return '';
    if (n.getAttribute('aria-hidden') === 'true') return '';
    let t = '';
    for (const c of n.childNodes) t += textOutsideHidden(c);
    return t;
  }
  function isGmailChrome(n) {
    if (!n || n.nodeType !== 1 || n.getAttribute('contenteditable') !== 'false') return false;
    if (n.matches('img, video, picture, svg, canvas, iframe, object, embed') || n.querySelector('img, video, picture, svg, canvas, iframe, object, embed')) return false;
    return !textOutsideHidden(n).trim();
  }
  // All such elements in a body (outermost only).
  function chromeIn(body) {
    return [...body.querySelectorAll('[contenteditable="false"]')].filter((e) => isGmailChrome(e) && !insideChrome(e.parentElement, body));
  }
  function insideChrome(n, body) {
    for (let e = n && (n.nodeType === 1 ? n : n.parentElement); e && e !== body; e = e.parentElement) if (isGmailChrome(e)) return true;
    return false;
  }
  // The body's HTML without Gmail's UI parts. Used to tell whether the email
  // changed after a write (Gmail may drop its hint by itself on input).
  function bodyKey(body) {
    const c = body.cloneNode(true);
    for (const e of [...c.querySelectorAll('[contenteditable="false"]')]) if (c.contains(e) && isGmailChrome(e)) e.remove();
    return c.innerHTML;
  }

  function nodeToText(node) {
    let out = '';
    const walk = (n) => {
      if (n.nodeType === 3) {
        out += n.nodeValue.replace(/\s+/g, ' ');
        return;
      }
      if (n.nodeType !== 1 && n.nodeType !== 11) return;
      if (isGmailChrome(n)) return;
      const tag = n.tagName || '';
      if (tag === 'BR') {
        out += '\n';
        return;
      }
      const block = /^(DIV|P|LI|UL|OL|TR|H[1-6]|BLOCKQUOTE|PRE|TABLE)$/.test(tag);
      if (block && out && !out.endsWith('\n')) out += '\n';
      for (const c of n.childNodes) walk(c);
      if (block && !out.endsWith('\n')) out += '\n';
    };
    walk(node);
    return out.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  }

  // The text of a block up to its first <br> (its first visual line).
  function firstLineText(b) {
    if (b.nodeType === 3) return b.nodeValue.trim();
    if (b.nodeType !== 1) return '';
    if (isGmailChrome(b)) return '';
    let t = '';
    for (const c of b.childNodes) {
      if (c.nodeName === 'BR') break;
      t += c.nodeType === 1 ? nodeToText(c) : c.textContent || '';
    }
    return t.trim();
  }

  // Split the body. Returns { boundary, kind }:
  //   marked  boundary is Gmail's signature or quote marker
  //   dashes  no marker; boundary is a "-- " (or "__") signature line
  //   none    no marker, no "--" line: it is all the user's text
  //   unsure  no marker, no "--" line, but a table that might be a pasted
  //           signature: read it all as the user's text, but do not Replace
  function splitBody(body) {
    const marked = body.querySelector(MARKERS);
    if (marked) return { boundary: marked, kind: 'marked' };
    // Gmail often wraps everything in one <div dir="ltr">; look inside it.
    // Gmail's own hint is not a block of hers: skip it, so a wrapper div
    // next to it is still looked inside (review finding).
    let blocks = [...body.childNodes].filter((n) => !isGmailChrome(n));
    const elems = blocks.filter((n) => n.nodeType === 1);
    const hasText = blocks.some((n) => n.nodeType === 3 && n.nodeValue.trim());
    if (elems.length === 1 && !hasText && elems[0].childNodes.length > 1) blocks = [...elems[0].childNodes].filter((n) => !isGmailChrome(n));
    for (const b of blocks) {
      if (/^(--|__)\s*$/.test(firstLineText(b))) return { boundary: b, kind: 'dashes' };
    }
    if (body.querySelector('table')) return { boundary: null, kind: 'unsure' };
    return { boundary: null, kind: 'none' };
  }

  function typedRange(body, boundary) {
    const r = document.createRange();
    r.setStart(body, 0);
    if (boundary) r.setEndBefore(boundary);
    else r.setEnd(body, body.childNodes.length);
    return r;
  }

  // The user's own typed text: no signature, no quoted thread.
  function typedText(body) {
    const { boundary } = splitBody(body);
    return nodeToText(typedRange(body, boundary).cloneContents());
  }

  function recipients(root) {
    const seen = new Map();
    const add = (email, name) => {
      email = (email || '').trim();
      if (!email || !/@/.test(email) || seen.has(email.toLowerCase())) return;
      name = (name || '').replace(/\s+/g, ' ').trim();
      seen.set(email.toLowerCase(), name && name !== email ? `${name} <${email}>` : email);
    };
    for (const el of root.querySelectorAll('[email]')) {
      if (el.closest('.a3s, [contenteditable="true"]')) continue;
      add(el.getAttribute('email'), el.getAttribute('name') || el.textContent);
    }
    for (const el of root.querySelectorAll('[data-hovercard-id*="@"]')) {
      if (el.closest('.a3s, [contenteditable="true"]')) continue;
      add(el.getAttribute('data-hovercard-id'), el.getAttribute('data-name') || el.textContent);
    }
    for (const el of root.querySelectorAll('input[name="to"], input[name="cc"]')) {
      for (const part of (el.value || '').split(',')) {
        const m = part.match(/^\s*"?([^"<]*)"?\s*<([^>]+)>\s*$/);
        if (m) add(m[2], m[1]);
        else add(part, '');
      }
    }
    return [...seen.values()].slice(0, 20);
  }

  // Visible messages of the open thread, newest first, capped.
  function threadMessages(root) {
    const msgs = [];
    for (const el of document.querySelectorAll('div.a3s')) {
      if (root.contains(el) || isOurs(el) || !isVisible(el)) continue;
      const text = (el.innerText || el.textContent || '').trim();
      if (!text) continue;
      let from = '';
      const box = el.closest('.gs, .adn, [data-message-id]');
      if (box) {
        const s = box.querySelector('.gD[email], [email]');
        if (s) {
          const n = s.getAttribute('name') || s.textContent.trim();
          from = n ? `${n} <${s.getAttribute('email')}>` : s.getAttribute('email');
        }
      }
      msgs.push({ from, text });
    }
    msgs.reverse();
    const out = [];
    let used = 0;
    for (const m of msgs) {
      if (used >= THREAD_CAP) break;
      const room = THREAD_CAP - used;
      const text = m.text.length > room ? m.text.slice(0, room) : m.text;
      out.push({ from: m.from, text });
      used += text.length;
    }
    return out;
  }

  function subjectInput(root) {
    return root.querySelector('input[name="subjectbox"]');
  }

  function gatherContext(ctl) {
    const root = ctl.root;
    const subjEl = subjectInput(root);
    const subject = subjEl ? subjEl.value.trim() : '';
    const inDialog = !!root.closest('[role="dialog"]') || root.matches('[role="dialog"]');
    // Thread text only for an inline reply. A popup compose never reads the
    // thread behind it, because that thread may be an unrelated one.
    const thread = inDialog ? [] : threadMessages(root);
    const isReply = /^(re|aw|fwd?|回复|答复|转发)\s*[:：]/i.test(subject) || thread.length > 0;
    return { subject, recipients: recipients(root), body: typedText(ctl.body), thread, isReply };
  }

  // ---------- writing into the body ----------

  // Plain text -> Gmail-style nodes: one <div> per line, <div><br></div>
  // for a blank line. Built with createElement and text nodes only, so
  // model output can never become markup (and Trusted Types never trip).
  function textToNodes(text) {
    const frag = document.createDocumentFragment();
    for (const line of String(text).replace(/\r\n?/g, '\n').split('\n')) frag.appendChild(lineDiv(line));
    return frag;
  }

  function lineDiv(line) {
    const d = document.createElement('div');
    if (line && line.trim()) d.textContent = line;
    else d.appendChild(document.createElement('br'));
    return d;
  }

  function isEmptyLine(n) {
    return !!n && n.nodeType === 1 && n.tagName === 'DIV' && !n.textContent.trim() && !n.querySelector('img, table');
  }

  function prevSiblingSkippingSpace(n) {
    let p = n.previousSibling;
    while (p && p.nodeType === 3 && !p.nodeValue.trim()) p = p.previousSibling;
    return p;
  }

  // Put the caret right after the last real text of a range (not into a
  // trailing blank line, never into the signature). Falls back to the start.
  function caretAtEndOfText(range, body) {
    const sel = window.getSelection();
    const r = document.createRange();
    let last = null;
    const w = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
    for (let n = w.nextNode(); n; n = w.nextNode()) {
      if (!n.nodeValue.trim()) continue;
      if (range.comparePoint(n, 0) !== 0) continue;
      if (insideChrome(n, body)) continue; // never into Gmail's own hint
      last = n;
    }
    if (last) r.setStart(last, last.nodeValue.replace(/\s+$/, '').length);
    else r.setStart(range.startContainer, range.startOffset);
    r.collapse(true);
    sel.removeAllRanges();
    sel.addRange(r);
  }

  // Move focus back into the email with the caret at the end of her typed
  // text, so keys never fall to document.body (where Gmail shortcuts like
  // "e" archive and "#" delete). Used whenever a panel control goes away.
  function focusBody(ctl) {
    try {
      const body = ctl.body;
      if (!body.isConnected) return;
      body.focus({ preventScroll: true });
      const { boundary } = splitBody(body);
      caretAtEndOfText(typedRange(body, boundary), body);
    } catch {}
  }

  // True when the typed part holds no text and no image: only Gmail's
  // placeholder <br>, empty divs, or spaces (a brand-new compose is one <br>).
  function rangeIsBlank(range) {
    const frag = range.cloneContents();
    if (frag.querySelector && frag.querySelector('img')) return false;
    return !nodeToText(frag);
  }

  // Write into the body with a Range limited to the user's typed part.
  // The signature and the quoted thread (everything from the boundary on)
  // are never touched. Returns an undo record, or null if refused.
  function insertIntoBody(ctl, text, mode) {
    const body = ctl.body;
    const { boundary, kind } = splitBody(body);
    if (mode === 'replace' && kind === 'unsure') return null;
    const snapshot = snapshotTyped(body, boundary);
    const typed = typedRange(body, boundary);
    const frag = textToNodes(text);
    const blank = rangeIsBlank(typed);
    let range;
    if (mode === 'replace' || blank) {
      // Replace her text, or the empty placeholder (so no blank line is left
      // above). Gmail's own UI parts (its "Help me write" hint) are left
      // exactly where they are; the draft goes right after the last of them.
      range = deleteKeepingChrome(typed, body);
      if (boundary && !isEmptyLine(prevSiblingSkippingSpace(boundary))) frag.appendChild(lineDiv(''));
    } else {
      // "Add below": after all of her typed text (never at the cursor, never
      // over a selection), above the signature. If her text ends in blank
      // lines, use them.
      range = document.createRange();
      let at = boundary;
      while (at && isEmptyLine(prevSiblingSkippingSpace(at))) at = prevSiblingSkippingSpace(at);
      if (at && at !== boundary) {
        range.setStartBefore(at);
        frag.insertBefore(lineDiv(''), frag.firstChild);
      } else if (boundary) {
        range.setStartBefore(boundary);
        frag.insertBefore(lineDiv(''), frag.firstChild);
        frag.appendChild(lineDiv(''));
      } else {
        range.selectNodeContents(body);
        range.collapse(false);
        frag.insertBefore(lineDiv(''), frag.firstChild);
      }
      range.collapse(true);
    }
    const inserted = [...frag.childNodes];
    range.insertNode(frag);
    // Caret at the end of the last non-blank inserted line.
    try {
      const lastText = [...inserted].reverse().find((n) => n.textContent.trim());
      if (lastText) {
        body.focus({ preventScroll: true });
        const r = document.createRange();
        r.selectNodeContents(lastText);
        caretAtEndOfText(r, body);
      }
    } catch {}
    const after = bodyKey(body);
    body.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertFromPaste' }));
    return { snapshot, after };
  }

  // Delete what a range holds, except Gmail's UI parts inside it (they stay
  // the same node objects). Returns a collapsed range where new text goes:
  // right after the last kept part, else at the range start.
  function deleteKeepingChrome(range, body) {
    const keep = chromeIn(body).filter((e) => range.intersectsNode(e));
    if (!keep.length) {
      range.deleteContents();
      return range;
    }
    const pieces = [];
    let start = [range.startContainer, range.startOffset];
    for (const e of keep) {
      const r = document.createRange();
      r.setStart(...start);
      r.setEndBefore(e);
      pieces.push(r);
      const after = document.createRange();
      after.setStartAfter(e);
      start = [after.startContainer, after.startOffset];
    }
    const tail = document.createRange();
    tail.setStart(...start);
    tail.setEnd(range.endContainer, range.endOffset);
    pieces.push(tail);
    // Last piece first, so earlier offsets stay valid.
    for (const r of pieces.reverse()) if (!r.collapsed) r.deleteContents();
    const at = document.createRange();
    at.setStartAfter(keep[keep.length - 1]);
    at.collapse(true);
    return at;
  }

  // Undo record for the typed part only: for each level from the boundary up
  // to the body, clones of the siblings before it. The signature, its images
  // and the quote are never cloned or replaced.
  // Gmail's own UI parts are not cloned: Undo never brings back a copy of
  // them (Gmail may have removed its hint after the write, as it does when
  // she types).
  function snapshotTyped(body, boundary) {
    // Copies never hold Gmail's hint, not even nested inside a wrapper.
    const clones = (list) =>
      list
        .filter((n) => !isGmailChrome(n))
        .map((n) => {
          const c = n.cloneNode(true);
          if (c.nodeType === 1) for (const e of [...c.querySelectorAll('[contenteditable="false"]')]) if (c.contains(e) && isGmailChrome(e)) e.remove();
          return c;
        });
    if (!boundary) return [{ parent: body, anchor: null, nodes: clones([...body.childNodes]) }];
    const levels = [];
    for (let el = boundary; el && el !== body; el = el.parentNode) {
      const nodes = [];
      for (let p = el.parentNode.firstChild; p && p !== el; p = p.nextSibling) nodes.push(p);
      levels.push({ parent: el.parentNode, anchor: el, nodes: clones(nodes) });
    }
    return levels;
  }

  // Put her typed part back exactly as it was before our write, if nothing
  // else changed the body since. Nodes from the boundary on stay the same
  // objects.
  function undoWrite(ctl, rec) {
    const body = ctl.body;
    if (!rec || bodyKey(body) !== rec.after) return false;
    for (const lvl of rec.snapshot) {
      if (lvl.anchor && lvl.anchor.parentNode !== lvl.parent) return false;
    }
    // Gmail's own UI parts that are still there stay (same objects, same place).
    for (const lvl of rec.snapshot) {
      const end = lvl.anchor || null;
      let p = lvl.parent.firstChild;
      while (p && p !== end) {
        const next = p.nextSibling;
        if (!isGmailChrome(p)) lvl.parent.removeChild(p);
        p = next;
      }
      for (const n of lvl.nodes) lvl.parent.insertBefore(n.cloneNode(true), end);
    }
    body.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'historyUndo' }));
    return true;
  }

  function setSubject(ctl, subject) {
    const el = subjectInput(ctl.root);
    if (!el) return false;
    el.focus();
    el.value = subject;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  }

  // ---------- adapter: the only place that touches chrome.* ----------
  // A test build (e2e/build-inject.js) sets window.__jotmailAdapter first,
  // so this file runs in a plain page with no extension installed.
  const RELOADED = { ok: false, error: { code: 'EXTENSION_RELOADED', message: `${PRODUCT} was updated or reloaded.`, fix: 'Reload this Gmail tab.' } };
  // A page-world test adapter must have a real send function (an element
  // with that id, which the page could add, never does).
  const PAGE_ADAPTER = (() => {
    try {
      const a = typeof window !== 'undefined' ? window.__jotmailAdapter : null;
      return !!a && Object.getPrototypeOf(a) === Object.prototype && typeof a.send === 'function';
    } catch {
      return false;
    }
  })();
  const adapter =
    (PAGE_ADAPTER && window.__jotmailAdapter) || {
      send(msg) {
        return new Promise((resolve) => {
          try {
            chrome.runtime.sendMessage(msg, (resp) => resolve(chrome.runtime.lastError || !resp ? RELOADED : resp));
          } catch {
            resolve(RELOADED);
          }
        });
      },
    };

  // Optional counters for tests (the inject build provides them).
  const stats = adapter && adapter.stats ? adapter.stats : null;

  // Test switches. Both off unless the service
  // worker says otherwise, which it does only for an unpacked install whose
  // own storage has `testHooks` set (the browser tests set it; a web page
  // cannot write extension storage). Read once, before the first panel.
  //   openShadow: open shadow roots, so Playwright can look inside.
  //   allowUntrusted: script-made clicks count, for tests that use them.
  // A page-world test build (PAGE_ADAPTER) runs in the page's own JavaScript,
  // where a closed shadow root protects nothing, so it starts with both on.
  const TEST = { openShadow: PAGE_ADAPTER, allowUntrusted: PAGE_ADAPTER };
  // Clicks on buttons that write into the email, start a model, sign in or
  // save settings must come from a real person (not page script).
  const real = (fn) => (e) => {
    if (e && e.isTrusted === false && !TEST.allowUntrusted) return;
    return fn(e);
  };

  function send(type, extra = {}) {
    return Promise.resolve()
      .then(() => adapter.send({ type, ...extra }))
      .catch(() => RELOADED);
  }

  // ---------- learning from sent emails (observe only) ----------
  // When the user presses Gmail's own Send (click or Cmd/Ctrl+Enter) in any
  // compose, read her typed text and hand it to the service worker, which
  // keeps it only when learning is on. Skipped when the text is exactly a
  // model draft she did not edit. Never prevents, delays, or changes
  // sending. Any failure is ignored.
  const squash = (t) => String(t || '').replace(/\s+/g, ' ').trim();

  // Recent model drafts (squashed), shared by every compose in this tab and
  // kept for the browser session through the adapter (chrome.storage.session),
  // so a new body element (Undo send, reopened draft) still knows them.
  let recentOutputs = [];
  send('recentOutputs').then((r) => {
    if (r && r.ok && Array.isArray(r.outputs)) recentOutputs = [...new Set([...r.outputs, ...recentOutputs])].slice(-20);
  });
  function rememberOutput(text) {
    const k = squash(text);
    if (!k) return;
    recentOutputs = [...recentOutputs.filter((x) => x !== k), k].slice(-20);
    send('rememberOutput', { text: k }).catch(() => {});
  }
  // Is this mostly a model draft? Equal, contained in one, or one plus under
  // 20% extra characters (a greeting or a name around it).
  function mostlyModel(key) {
    for (const o of recentOutputs) {
      if (!o) continue;
      if (o === key || o.includes(key)) return true;
      if (key.includes(o) && (key.length - o.length) / o.length < 0.2) return true;
    }
    return false;
  }

  // A signature without a Gmail marker may be inside "her text": phone,
  // email address, or a long tail. Then do not learn from it.
  function looksLikeUnmarkedSignature(text) {
    const lines = String(text).split('\n').map((l) => l.trim()).filter(Boolean);
    const tail = lines.slice(-4).join('\n');
    return lines.length > 6 || /[\w.+-]+@[\w-]+\.[\w.-]+/.test(tail) || /(\+?\d[\d\s().-]{6,}\d)/.test(tail);
  }

  // One-way account tag: first 10 hex of SHA-256 of the signed-in address,
  // read from the page title or the account button. The address itself is
  // never sent anywhere.
  let accountTag = 'unknown';
  async function computeAccountTag() {
    try {
      let addr = '';
      const m = (document.title || '').match(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/);
      if (m) addr = m[0];
      if (!addr) {
        const el = document.querySelector('a[aria-label*="@"][href*="accounts.google.com"], [aria-label^="Google Account"]');
        const mm = el && (el.getAttribute('aria-label') || '').match(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/);
        if (mm) addr = mm[0];
      }
      if (!addr || !crypto.subtle) return accountTag;
      const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(addr.toLowerCase()));
      accountTag = [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 10);
    } catch {}
    return accountTag;
  }
  computeAccountTag();

  // First name of the signed-in account, from Gmail's account button label
  // ("Google Account: Alex Kim (alex@...)"). Only used to prefill the
  // sign-off name. Never guessed from the email address.
  function accountFirstName() {
    if (!SO) return '';
    for (const el of document.querySelectorAll('a[aria-label][href*="accounts.google.com"], [aria-label^="Google Account"]')) {
      const n = SO.firstNameFromAccountLabel(el.getAttribute('aria-label'));
      if (n) return n;
    }
    return '';
  }
  let nameHintSent = '';
  function shareNameHint() {
    const n = accountFirstName();
    if (n && n !== nameHintSent) {
      nameHintSent = n;
      send('setNameHint', { name: n }).catch(() => {});
    }
    return n;
  }

  function captureSent(ctl) {
    try {
      if (!ctl) return;
      const text = typedText(ctl.body);
      if (!text || text.length < 15) return;
      const key = squash(text);
      if (mostlyModel(key)) return; // her email is (almost) only a model draft
      if (splitBody(ctl.body).kind === 'none' && looksLikeUnmarkedSignature(text)) return;
      if (ctl.lastCaptured === key) return; // same send seen twice
      ctl.lastCaptured = key; // an edited resend (after Undo send) differs, so it counts
      send('styleExample', { text, account: accountTag }).catch(() => {});
    } catch {}
  }
  function controllerFor(node) {
    for (const ctl of controllers.values()) if (ctl.root && ctl.root.contains(node)) return ctl;
    return null;
  }
  document.addEventListener(
    'click',
    (e) => {
      try {
        const btn = e.target && e.target.closest && e.target.closest(SEND_SELECTOR);
        if (btn && !isOurs(btn)) captureSent(controllerFor(btn));
      } catch {}
    },
    true
  );
  document.addEventListener(
    'keydown',
    (e) => {
      try {
        if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && e.target && !isOurs(e.target)) {
          for (const ctl of controllers.values()) if (ctl.body.contains(e.target) || ctl.body === e.target) captureSent(ctl);
        }
      } catch {}
    },
    true
  );

  // ---------- UI ----------

  // Small DOM builder: no HTML strings anywhere (Gmail enforces Trusted Types).
  function h(tag, props = {}, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (k === 'class') el.className = v;
      else if (k === 'text') el.textContent = v;
      else if (v === true) el.setAttribute(k, '');
      else if (v !== false && v != null) el.setAttribute(k, String(v));
    }
    for (const kid of kids) if (kid != null && kid !== false) el.append(kid);
    return el;
  }

  function styleEl(css) {
    const st = document.createElement('style');
    st.textContent = css;
    return st;
  }

  // Original pen icon, built with SVG DOM calls.
  // Show the wordmark image in place of the pencil and name. If the image cannot
  // load, the pencil and the name stay as they are.
  function addLogo(el) {
    let url = '';
    try {
      url = chrome.runtime.getURL('icons/wordmark.png');
    } catch {}
    if (!url) return el;
    const img = document.createElement('img');
    img.className = 'logo';
    img.alt = '';
    img.addEventListener('load', () => el.classList.add('haslogo'));
    img.addEventListener('error', () => img.remove());
    img.src = url;
    el.appendChild(img);
    return el;
  }

  function penIcon() {
    const NS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(NS, 'svg');
    for (const [k, v] of Object.entries({ viewBox: '0 0 16 16', width: '14', height: '14', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.6', 'aria-hidden': 'true' })) svg.setAttribute(k, v);
    for (const d of ['M3 13l1-3.5L11 2.5a1.4 1.4 0 012 2L6 11.5 3 13z', 'M9.5 4l2.5 2.5']) {
      const p = document.createElementNS(NS, 'path');
      p.setAttribute('d', d);
      svg.appendChild(p);
    }
    return svg;
  }

  const PILL_CSS = `
    :host { all: initial; display: inline-block; vertical-align: middle; }
    .pill { display: inline-flex; align-items: center; gap: 4px; height: 26px; padding: 0 10px; margin: 0 4px;
      border-radius: 13px; border: 1px solid #c9d3cf; background: #f4faf7; color: #1d4d3a;
      font: 600 12px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; cursor: pointer; white-space: nowrap; }
    .pill:hover { background: #e3f2ea; }
    .logo { display: none; height: 20px; width: auto; }
    .haslogo { position: relative; }
    .haslogo > .logo { display: block; }
    .haslogo > svg, .haslogo > span.txt { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
    .pill.haslogo { background: #fff; padding: 0 9px; }
    .title.haslogo > .logo { height: 28px; }
    .pill[hidden] { display: none; }
    .pill.float { position: fixed; z-index: 2147483000; box-shadow: 0 1px 3px rgba(0,0,0,.15); margin: 0; }
  `;

  const CSS = `
    :host { all: initial; }
    * { box-sizing: border-box; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Hiragino Sans GB", sans-serif; }
    ${PILL_CSS.replace(':host { all: initial; display: inline-block; vertical-align: middle; }', '')}
    .panel { position: fixed; z-index: 2147483001; width: ${PANEL_W}px; max-height: 86vh; overflow: auto; background: #fff; color: #1f2523;
      border: 1px solid #c9d3cf; border-radius: 10px; box-shadow: 0 8px 28px rgba(0,0,0,.22); padding: 12px; font-size: 13px; }
    .panel[hidden] { display: none; }
    .head { display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px; }
    .setlink { font-size: 12px; margin-right: 8px; }
    .modhint { margin-top: 2px; }
    .title { font-weight: 700; color: #1d4d3a; font-size: 13px; display: flex; gap: 6px; align-items: center; }
    .icons { display: flex; gap: 2px; }
    .icon { border: 0; background: none; font-size: 13px; line-height: 1; cursor: pointer; color: #66706c; padding: 4px 6px; border-radius: 4px; }
    .icon:hover { background: #f1f5f3; }
    .icon.on { color: #1d6b4f; background: #e3f2ea; }
    .x { font-size: 18px; }
    .curwrap { background: #f6f8f7; border-radius: 6px; padding: 6px 8px; margin-bottom: 8px; }
    .current { font-size: 12px; line-height: 1.4; color: #3e4845; cursor: pointer; white-space: pre-wrap; word-break: break-word; }
    /* Whole lines only: the clamp box has no padding, so no half line shows. */
    .current.collapsed { display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; max-height: calc(1.4em * 3); }
    .current .lbl { font-weight: 600; color: #66706c; }
    textarea { width: 100%; resize: vertical; border: 1px solid #c9d3cf; border-radius: 6px; padding: 8px; font-size: 13px; line-height: 1.4; color: #1f2523; background: #fff; }
    textarea.notes { min-height: 64px; }
    textarea.preview { min-height: 120px; background: #fbfdfc; }
    .chips { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
    .chip { font-size: 12px; padding: 4px 10px; border-radius: 12px; border: 1px solid #c9d3cf; background: #fff; color: #1d4d3a; cursor: pointer; }
    .chip:hover { background: #f1f5f3; }
    .row { display: flex; gap: 6px; margin-top: 8px; flex-wrap: wrap; align-items: flex-end; }
    label { font-size: 11px; color: #4c5753; display: flex; flex-direction: column; gap: 2px; flex: 1; min-width: 70px; }
    select { font-size: 12px; padding: 4px; border: 1px solid #c9d3cf; border-radius: 6px; background: #fff; color: #1f2523; width: 100%; }
    button.act { font-size: 12px; padding: 6px 10px; border-radius: 6px; border: 1px solid #c9d3cf; background: #fff; color: #1f2523; cursor: pointer; }
    button.act:hover { background: #f1f5f3; }
    button.primary { background: #1d6b4f; border-color: #1d6b4f; color: #fff; font-weight: 600; }
    button.primary:hover { background: #185a42; }
    button:disabled { opacity: .55; cursor: default; }
    .hint { font-size: 11px; color: #66706c; margin-top: 6px; }
    .status { font-size: 12px; margin-top: 8px; color: #4c5753; }
    .error { margin-top: 8px; padding: 8px; border-radius: 6px; background: #fdf0ef; border: 1px solid #f0c4bf; color: #7a2118; font-size: 12px; }
    .error b { display: block; margin-bottom: 2px; }
    .error code { background: #fff; padding: 1px 4px; border-radius: 3px; font-family: ui-monospace, Menlo, monospace; font-size: 11px; user-select: all; }
    .error.calm { background: #f4faf7; border-color: #cfe3d9; color: #1f2523; }
    a.dl { display: inline-block; font-size: 12px; padding: 6px 10px; border-radius: 6px; background: #1d6b4f; color: #fff; font-weight: 600; text-decoration: none; }
    .devcmd { margin-top: 6px; color: #4c5753; }
    .devcmd summary { cursor: pointer; }
    .subj { margin-top: 8px; font-size: 12px; background: #f4faf7; border-radius: 6px; padding: 6px 8px; display: flex; gap: 6px; align-items: center; justify-content: space-between; }
    .warn { margin-top: 8px; padding: 6px 8px; border-radius: 6px; background: #fff7d6; border: 1px solid #f0dc8c; color: #6a5300; font-size: 12px; }
    .status button { margin-left: 6px; }
    .panel.compact { width: auto; max-width: 420px; padding: 6px 10px; white-space: nowrap; overflow: hidden; }
    .panel.compact > :not(.status) { display: none !important; }
    .panel.compact .status { margin-top: 0; display: flex; align-items: center; gap: 6px; }
    .hint.signote.warning { background: #fff7d6; border: 1px solid #f0dc8c; color: #6a5300; border-radius: 6px; padding: 4px 6px; }
    .current:not(.collapsed) { max-height: 220px; overflow: auto; }
    label.model { flex: 1 1 100%; }
    .soin { font: inherit; font-size: 12px; padding: 3px 6px; border: 1px solid #c9d3cf; border-radius: 6px; width: 110px; }
    .linkbtn { border: 0; background: none; padding: 0; color: #1d6b4f; text-decoration: underline; cursor: pointer; font-size: inherit; }
    .cmdrow { display: flex; gap: 6px; align-items: center; margin-top: 6px; }
    .cmdrow code { flex: 1; display: block; background: #fff; border: 1px solid #f0c4bf; padding: 5px 7px; border-radius: 4px; font-family: ui-monospace, Menlo, monospace; font-size: 11px; white-space: pre-wrap; overflow-wrap: anywhere; user-select: all; }
    .sosetup { margin-top: 10px; padding: 8px 10px; border: 1px solid #c9d3cf; border-radius: 8px; background: #f8fbfa; font-size: 12px; }
    .sosetup .sopreview { display: none; }
    .sosetup .row { align-items: flex-end; }
    .sosetup .sohead { color: #1f2523; margin-bottom: 6px; }
    .sochips { display: flex; flex-wrap: wrap; gap: 4px; }
    .sochip { font-size: 11.5px; padding: 3px 8px; border-radius: 11px; border: 1px solid #c9d3cf; background: #fff; color: #1d4d3a; cursor: pointer; }
    .sochip[aria-pressed="true"] { background: #1d6b4f; border-color: #1d6b4f; color: #fff; }
    .sosetup input[type=text] { font: inherit; font-size: 12px; padding: 4px 6px; border: 1px solid #c9d3cf; border-radius: 6px; width: 100%; color: #1f2523; background: #fff; }
    .sopreview { margin-top: 6px; white-space: pre-wrap; color: #3e4845; background: #fff; border: 1px dashed #c9d3cf; border-radius: 6px; padding: 4px 8px; }
    .sopreview .lbl { color: #66706c; font-weight: 600; display: block; }
    button[hidden], .result[hidden], .subj[hidden], .error[hidden], .status[hidden], .warn[hidden], .hint[hidden], .sosetup[hidden], label[hidden] { display: none; }
  `;

  const BACKEND_INFO = {
    ollama: { name: (m) => `Local${m ? ` (${m})` : ''}`, privacy: 'Stays on this Mac.' },
    claude: { name: () => 'Claude', privacy: 'Sends your text and the thread to Anthropic.' },
    codex: { name: () => 'Codex', privacy: 'Sends your text and the thread to OpenAI.' },
    openrouter: { name: (m) => `OpenRouter${m ? ` (${m})` : ''}`, privacy: 'Sends your text and the thread to OpenRouter. Pay per use.' },
    fake: { name: () => 'Fake (test)', privacy: 'Test only.' },
  };

  const CHIPS = [
    ['polish', 'Polish'],
    ['shorter', 'Shorter'],
    ['warmer', 'Warmer'],
    ['formal', 'More formal'],
    ['translate', 'Translate'],
  ];

  function createController(body) {
    const id = String(nextId++);

    // Floating panel (and fallback button), attached to the page root.
    const host = document.createElement('div');
    host.setAttribute(HOST_ATTR, id);
    // Closed: page scripts cannot reach inside (host.shadowRoot is null).
    const shadow = host.attachShadow({ mode: TEST.openShadow ? 'open' : 'closed' });
    const opt = (value, label) => h('option', { value, text: label });
    const btn = (cls, label, attrs = {}) => h('button', { class: cls, type: 'button', ...attrs }, label);
    shadow.append(
      styleEl(CSS),
      addLogo(h('button', { class: 'pill float', type: 'button', title: `${PRODUCT}: write from notes`, 'aria-label': `${PRODUCT}: write from notes`, hidden: true }, penIcon(), h('span', { class: 'txt', text: PRODUCT }))),
      h('div', { class: 'panel', hidden: true, role: 'dialog', 'aria-label': PRODUCT },
        h('div', { class: 'head' },
          addLogo(h('span', { class: 'title' }, penIcon(), h('span', { class: 'txt', text: ' ' + PRODUCT }))),
          h('span', { class: 'icons' },
            btn('linkbtn setlink', 'Settings', { title: 'Open settings in a new tab' }),
            btn('icon pin', 'Pin', { title: 'Keep open after inserting', 'aria-pressed': 'false' }),
            btn('icon x', '×', { 'aria-label': 'Close' }))),
        h('div', { class: 'curwrap' }, h('div', { class: 'current collapsed', title: 'Click to show all' })),
        h('textarea', { class: 'notes' }),
        h('div', { class: 'chips' }, ...CHIPS.map(([a, l]) => btn('chip', l, { 'data-action': a }))),
        h('div', { class: 'row' }, h('label', { class: 'model' }, 'Model', h('select', { class: 'backend' }))),
        h('div', { class: 'hint modhint' }, btn('linkbtn modlink', 'Set up or change models')),
        h('div', { class: 'row' },
          h('label', {}, 'Tone', h('select', { class: 'tone' }, opt('professional', 'Professional'), opt('warm', 'Warm'), opt('brief', 'Brief'), opt('direct', 'Direct'))),
          h('label', {}, 'Length', h('select', { class: 'length' }, opt('short', 'Short'), opt('medium', 'Medium'), opt('long', 'Long'))),
          h('label', {}, 'Language', h('select', { class: 'lang' }, opt('auto', 'Auto'), opt('en', 'English'), opt('zh', '中文')))),
        h('div', { class: 'row' }, btn('act primary gen', 'Generate'), h('span', { class: 'hint', text: 'Esc to close' })),
        h('div', { class: 'hint privacy' }),
        h('div', { class: 'status', hidden: true }),
        h('div', { class: 'error', hidden: true }),
        h('div', { class: 'result', hidden: true },
          h('div', { class: 'subj', hidden: true }, h('span', { class: 'subjtext' }), btn('act usesubj', 'Use subject')),
          h('div', { class: 'warn', hidden: true }),
          h('div', { class: 'row' }, h('textarea', { class: 'preview', 'aria-label': 'Draft preview' })),
          h('div', { class: 'row writes' }, btn('act primary insert', 'Insert'), btn('act replace', 'Replace my text', { hidden: true }), btn('act again', 'Try again'), btn('act copy', 'Copy')),
          h('div', { class: 'hint unsure', hidden: true, text: "Can't tell where your signature starts. Use Add below." }),
          h('div', { class: 'hint signote', hidden: true, text: "No signature marker found. Check what 'Your text' includes." }),
          h('div', { class: 'hint writehelp' }),
          // One-time sign-off setup, shown under a result while none is set.
          h('div', { class: 'sosetup', hidden: true, role: 'group', 'aria-label': 'Sign-off setup' },
            h('div', { class: 'sohead' }, h('b', { text: 'Sign-off:' }), ' pick one to end every draft with.'),
            h('div', { class: 'sochips', role: 'radiogroup', 'aria-label': 'Closing word' }),
            h('div', { class: 'row' },
              h('label', { class: 'soother', hidden: true }, 'Your closing', h('input', { class: 'soclose', type: 'text', maxlength: '60' })),
              h('label', {}, 'Name', h('input', { class: 'soname', type: 'text', maxlength: '60' }))),
            h('div', { class: 'sopreview', 'aria-live': 'polite' }),
            h('div', { class: 'row' }, btn('act primary sosave', 'Save sign-off'), btn('act sonone', 'No sign-off'), btn('linkbtn openopts', 'More in Options')))))
    );
    document.documentElement.appendChild(host);

    // Pill for the compose toolbar row.
    const pillHost = document.createElement('span');
    pillHost.setAttribute(PILL_ATTR, id);
    const pillShadow = pillHost.attachShadow({ mode: TEST.openShadow ? 'open' : 'closed' });
    const pillBtn = addLogo(h('button', { class: 'pill', type: 'button', title: `${PRODUCT}: write from notes`, 'aria-label': `${PRODUCT}: write from notes` }, penIcon(), h('span', { class: 'txt', text: PRODUCT })));
    pillShadow.append(styleEl(PILL_CSS), pillBtn);

    const $ = (s) => shadow.querySelector(s);
    const floatBtn = $('.pill.float');
    const panel = $('.panel');
    const notes = $('.notes');
    const currentEl = $('.current');
    const toneSel = $('.tone');
    const lengthSel = $('.length');
    const langSel = $('.lang');
    const backendSel = $('.backend');
    const genBtn = $('.gen');
    const statusEl = $('.status');
    const errorEl = $('.error');
    const resultEl = $('.result');
    const preview = $('.preview');
    const subjBox = $('.subj');
    const pinBtn = $('.pin');

    const ctl = { id, body, root: null, host, pillHost, open: false, busy: false, pinned: false, used: false, lastCaptured: '', modelOutputs: new Set(), genSnapshot: null, undo: null, settings: null, lastSubject: '', lastRequest: null, destroy };

    // Keep Gmail keyboard shortcuts from firing while typing in our UI. The
    // main guard is keyshield.js (window, capture phase); this is a backup.
    for (const h of [host, pillHost]) for (const t of ['keydown', 'keypress', 'keyup']) h.addEventListener(t, (e) => e.stopPropagation());
    host.addEventListener('jotmail-escape', () => {
      if (!ctl.open) return;
      closePanel('body');
    });
    // Keep the cursor in the email body when the button is pressed.
    for (const b of [pillBtn, floatBtn]) b.addEventListener('mousedown', (e) => e.preventDefault());

    // hb: the bridge's /health "backends" object ({ ok, signedIn, ... } per id).
    function setBackendOptions(settings, hb = {}) {
      const available = (k) => !!(hb[k] && hb[k].ok);
      const ids = ['ollama', 'claude', 'codex', 'openrouter'];
      if (available('fake')) ids.push('fake');
      const keep = backendSel.value || settings.backend;
      backendSel.replaceChildren();
      for (const bid of ids) {
        const o = document.createElement('option');
        o.value = bid;
        // OpenRouter is not offered until its key is in the Keychain.
        if (bid === 'openrouter' && !available('openrouter')) continue;
        o.textContent = BACKEND_INFO[bid].name(settings.models && settings.models[bid]);
        // Claude or Codex installed but signed out: still selectable.
        if (hb[bid] && hb[bid].signedIn === false) o.textContent += ' (sign in needed)';
        backendSel.appendChild(o);
      }
      const usable = [...backendSel.options].filter((o) => !o.disabled).map((o) => o.value);
      backendSel.value = usable.includes(keep) ? keep : 'ollama';
      updatePrivacy();
    }

    // States exactly what leaves (or stays on) the Mac for the chosen backend.
    const PROVIDER = { claude: 'Anthropic', codex: 'OpenAI', openrouter: 'OpenRouter' };
    function updatePrivacy() {
      const b = backendSel.value;
      const s = ctl.settings || {};
      const ollamaCloud = b === 'ollama' && /(:|-)cloud$/i.test(String((s.models && s.models.ollama) || ''));
      const learn = s.learnStyle !== false;
      const inline = ctl.root && !(ctl.root.closest('[role="dialog"]') || ctl.root.matches('[role="dialog"]')) && !!document.querySelector('div.a3s');
      const what = `your notes, your text${inline ? ', the open thread' : ''}`;
      let line;
      if (PROVIDER[b] || ollamaCloud) {
        const ex = learn && s.examplesCloud === true ? ', plus up to 4 of your past sent emails' : '';
        const who = ollamaCloud ? "Ollama's cloud service (this model does not run on your Mac)" : PROVIDER[b];
        line = `Sends ${what} to ${who}${ex}.${b === 'openrouter' ? ' Pay per use.' : ''}`;
      } else if (b === 'fake') {
        line = 'Test only.';
      } else {
        line = `Stays on this Mac: ${what}${learn ? ', plus up to 4 of your past sent emails' : ''}.`;
      }
      $('.privacy').textContent = line;
    }

    // "Your text" box. Collapsed, blank lines are dropped so three whole
    // lines show as much as possible; clicking shows all of it.
    function renderCurrent(t) {
      const collapsed = currentEl.classList.contains('collapsed');
      const shown = t ? (collapsed ? t.replace(/\n\s*\n+/g, '\n') : t) : '(empty)';
      const lbl = document.createElement('span');
      lbl.className = 'lbl';
      lbl.textContent = 'Your text: ';
      currentEl.replaceChildren(lbl, document.createTextNode(shown));
    }

    function refreshCurrent() {
      const t = typedText(body);
      ctl.currentText = t;
      renderCurrent(t);
      notes.placeholder = t ? 'How should I change it? (leave empty to just polish)' : 'Jot what you want to say';
      updateWriteButtons();
      return t;
    }

    // With her own text in the email, the main button replaces it and the
    // second one adds the draft below it. With no text, only Insert.
    function updateWriteButtons() {
      const ins = $('.insert');
      const rep = $('.replace');
      const hasText = !!(ctl.currentText || '').trim();
      const unsure = splitBody(body).kind === 'unsure';
      ins.textContent = hasText ? 'Add below' : 'Insert';
      rep.hidden = !hasText;
      rep.disabled = unsure;
      const replaceFirst = hasText && !unsure;
      rep.classList.toggle('primary', replaceFirst);
      ins.classList.toggle('primary', !replaceFirst);
      if (replaceFirst && rep.nextSibling !== ins) ins.before(rep);
      if (!replaceFirst && ins.nextSibling !== rep) rep.before(ins);
      $('.unsure').hidden = !(hasText && unsure);
      $('.writehelp').textContent = hasText
        ? 'Replace my text changes only your own text. Add below keeps it and puts the draft under it. Your signature and the quoted thread stay as they are. Nothing is sent; you press Send yourself.'
        : 'Insert puts the draft above your signature. Nothing is sent; you press Send yourself.';
    }

    // ---------- one-time sign-off setup row ----------
    const signoffSet = () => {
      const s = ctl.settings || {};
      return s.signoffOn === true && !!String(s.signoff || '').trim();
    };
    const so = { closing: 'Best,', kind: 'chip', suggestion: '' };
    function soValue() {
      if (!SO) return '';
      const closing = so.kind === 'none' ? '' : so.kind === 'other' ? $('.soclose').value : so.closing;
      return SO.compose(closing, $('.soname').value);
    }
    function renderSoChips() {
      const box = $('.sochips');
      const chips = [...SO.CLOSINGS.map((c) => ['chip', c, c]), ['none', '', 'None'], ['other', '', 'Other']];
      if (so.suggestion) chips.push(['suggest', so.suggestion, `Suggested: ${so.suggestion.replace(/\n/g, ' ')}`]);
      box.replaceChildren(
        ...chips.map(([kind, value, label]) => {
          const on = kind === 'suggest' ? false : kind === so.kind && (kind !== 'chip' || value === so.closing);
          const b = btn('sochip', label, { role: 'radio', 'aria-pressed': String(on), 'aria-checked': String(on), 'data-kind': kind });
          b.addEventListener('click', () => {
            if (kind === 'suggest') {
              const p = SO.parse(value);
              so.kind = p.kind === 'none' ? 'none' : p.kind;
              so.closing = p.closing;
              if (p.kind === 'other') $('.soclose').value = p.closing;
              if (p.name) $('.soname').value = p.name;
            } else {
              so.kind = kind;
              if (kind === 'chip') so.closing = value;
            }
            renderSoChips();
            updateSoPreview();
            if (so.kind === 'other') $('.soclose').focus();
          });
          return b;
        })
      );
      $('.soother').hidden = so.kind !== 'other';
    }
    function updateSoPreview() {
      const v = soValue();
      const lbl = document.createElement('span');
      lbl.className = 'lbl';
      lbl.textContent = 'Preview:';
      $('.sopreview').replaceChildren(lbl, document.createTextNode(v || '(nothing will be added)'));
      $('.sosave').disabled = !v;
    }
    let soPrepared = false;
    async function prepareSignoffSetup() {
      if (soPrepared || !SO) return;
      soPrepared = true;
      const s = ctl.settings || {};
      // A sign-off that was typed before but left off: start from it.
      const old = SO.parse(s.signoff || '');
      if (old.kind !== 'none') {
        so.kind = old.kind;
        so.closing = old.closing;
        if (old.kind === 'other') $('.soclose').value = old.closing;
      }
      $('.soname').value = old.name || shareNameHint() || ctl.nameHint || '';
      renderSoChips();
      updateSoPreview();
      const r = await send('suggestedSignoff');
      if (r && r.ok && typeof r.suggestion === 'string' && r.suggestion.trim()) {
        so.suggestion = r.suggestion.trim();
        renderSoChips();
      }
    }
    function updateSignoffTip() {
      const s = ctl.settings || {};
      const show = !!SO && !signoffSet() && s.signoffDismissed !== true;
      $('.sosetup').hidden = !show;
      if (show) prepareSignoffSetup();
    }

    async function loadSettings() {
      const r = await send('getSettings');
      if (!r.ok) return showError(r.error);
      const s = r.settings;
      ctl.settings = s;
      ctl.nameHint = r.nameHint || '';
      toneSel.value = s.tone;
      lengthSel.value = s.length || 'short';
      langSel.value = s.language;
      ctl.pinned = !!s.pinned;
      pinBtn.classList.toggle('on', ctl.pinned);
      pinBtn.setAttribute('aria-pressed', String(ctl.pinned));
      backendSel.value = '';
      ctl.userPicked = false;
      setBackendOptions(s, {});
      backendSel.value = s.backend;
      // Her saved model may not be listed yet (OpenRouter waits for /health):
      // never leave the menu blank, and say where the text goes for what is shown.
      if (!backendSel.value) backendSel.value = 'ollama';
      updatePrivacy();
      send('health').then((h) => {
        ctl.health = h.ok && h.data.backends ? h.data.backends : {};
        setBackendOptions({ ...s, backend: backendSel.value }, ctl.health);
        // Her saved choice may only be known now (for example OpenRouter once a
        // key is found), unless she already picked another one meanwhile.
        if (!ctl.userPicked && [...backendSel.options].some((o) => o.value === s.backend && !o.disabled)) backendSel.value = s.backend;
        updatePrivacy();
        if (h.ok && noModelReady()) showNoModel();
        else signinNotice();
      });
    }

    // ---------- no model connected at all: one line and one button ----------
    function noModelReady() {
      const hb = ctl.health || {};
      if (!Object.keys(hb).length) return false; // not known (bridge down or old bridge)
      const s = ctl.settings || {};
      const orReady = !!(hb.openrouter && hb.openrouter.ok && s.models && s.models.openrouter);
      return !orReady && !['ollama', 'claude', 'codex', 'fake'].some((k) => isReady(k));
    }
    function showNoModel() {
      ctl.signinNoticeShown = false;
      errorEl.hidden = false;
      const b = document.createElement('b');
      b.textContent = 'No model is connected yet.';
      const go = document.createElement('button');
      go.className = 'act primary connectmodel';
      go.type = 'button';
      go.textContent = 'Connect a model';
      go.addEventListener('click', () => send('openOptions', { section: 'start' }));
      const row = document.createElement('div');
      row.className = 'row';
      row.append(go);
      errorEl.replaceChildren(b, row);
      errorEl.classList.add('calm');
    }

    // ---------- sign-in help for Claude and Codex ----------
    const CLI_NAME = { claude: 'Claude', codex: 'Codex' };
    const SHORT_NAME = { ollama: 'Local', claude: 'Claude', codex: 'Codex' };
    const isReady = (k) => {
      const b = (ctl.health || {})[k];
      if (!b || !b.ok) return false;
      return CLI_NAME[k] ? b.signedIn === true : true;
    };
    function signedOutError(bid) {
      return {
        code: 'NOT_SIGNED_IN',
        backend: bid,
        message: `${CLI_NAME[bid]} is not signed in.`,
        fix: `Click "Sign in to ${CLI_NAME[bid]}". A Terminal window opens, then you approve the sign-in page in your browser.`,
      };
    }
    // Shown before she presses Generate when the chosen model is signed out.
    function signinNotice() {
      const bid = backendSel.value;
      const b = (ctl.health || {})[bid];
      if (CLI_NAME[bid] && b && b.signedIn === false) {
        if (errorEl.hidden || ctl.signinNoticeShown) {
          showError(signedOutError(bid));
          ctl.signinNoticeShown = true;
        }
      } else if (ctl.signinNoticeShown) {
        errorEl.hidden = true;
        ctl.signinNoticeShown = false;
      }
    }
    function useBackend(k) {
      backendSel.value = k;
      ctl.userPicked = true;
      updatePrivacy();
      send('saveSettings', { patch: { backend: k } });
      errorEl.hidden = true;
      ctl.signinNoticeShown = false;
      setStatus(`Switched to ${SHORT_NAME[k]}. Press Generate.`);
    }

    function showError(e) {
      ctl.signinNoticeShown = false;
      errorEl.hidden = false;
      errorEl.classList.remove('calm');
      errorEl.replaceChildren();
      const b = document.createElement('b');
      b.textContent = e.message || 'Something went wrong.';
      errorEl.appendChild(b);
      // The command gets its own row with Copy; do not repeat it in the words.
      const fixText = e.command && e.fix ? e.fix.replace(e.command, '').trim() : e.fix;
      if (fixText) {
        const fix = document.createElement('div');
        const m = e.command ? null : fixText.match(/^(.*?run:\s*)(.+?)(\s{2,}.*)?$/);
        if (m) {
          fix.appendChild(document.createTextNode(m[1]));
          const c = document.createElement('code');
          c.textContent = m[2].trim();
          fix.appendChild(c);
          if (m[3]) fix.appendChild(document.createTextNode(' ' + m[3].trim()));
        } else fix.textContent = fixText;
        errorEl.appendChild(fix);
      }
      // Never saw a bridge: the installer first, the Terminal way folded away.
      if (e.download) {
        const a = document.createElement('a');
        a.href = e.download;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        a.className = 'act primary dl';
        a.textContent = 'Download the installer';
        const dl = document.createElement('div');
        dl.className = 'row';
        dl.append(a);
        errorEl.appendChild(dl);
      }
      if (e.devCommand && !e.command) {
        const d = document.createElement('details');
        d.className = 'devcmd';
        const sum = document.createElement('summary');
        sum.textContent = 'I use Terminal';
        const t = document.createElement('div');
        t.textContent = `From the ${PRODUCT} folder, run once:`;
        const c = document.createElement('code');
        c.textContent = e.devCommand;
        d.append(sum, t, c);
        errorEl.appendChild(d);
      }
      // One Terminal command that fixes it, with Copy (the extension cannot
      // start programs on the Mac by itself).
      if (e.command) {
        // Each word unbroken, so a line never splits inside "--install".
        const code = document.createElement('code');
        e.command.split(' ').forEach((w, i) => {
          if (i) code.append(' ');
          const sp = document.createElement('span');
          sp.style.whiteSpace = 'nowrap';
          sp.textContent = w;
          code.append(sp);
        });
        const copy = document.createElement('button');
        copy.className = 'act copycmd';
        copy.type = 'button';
        copy.textContent = 'Copy';
        copy.addEventListener('click', async () => {
          try {
            await navigator.clipboard.writeText(e.command);
            copy.textContent = 'Copied';
          } catch {
            const r = document.createRange();
            r.selectNodeContents(code);
            const sel = shadow.getSelection ? shadow.getSelection() : window.getSelection();
            sel.removeAllRanges();
            sel.addRange(r);
            copy.textContent = 'Press Cmd+C';
          }
        });
        const cmdrow = document.createElement('div');
        cmdrow.className = 'cmdrow';
        cmdrow.append(code, copy);
        errorEl.appendChild(cmdrow);
      }
      const row = document.createElement('div');
      row.className = 'row';
      const addBtn = (label, fn) => {
        const p = document.createElement('button');
        p.className = 'act';
        p.type = 'button';
        p.textContent = label;
        p.addEventListener('click', fn);
        row.appendChild(p);
      };
      if (['NOT_PAIRED', 'BAD_TOKEN'].includes(e.code)) {
        addBtn('Pair now', real(async () => {
          const r = await send('pair');
          if (r.ok) {
            errorEl.hidden = true;
            setStatus(r.alreadyPaired ? 'Already paired. Click Generate.' : 'Paired. Click Generate.');
          } else if (r.error && (r.error.needCode || r.error.code === 'PAIR_WINDOW_CLOSED' || r.error.code === 'TOO_MANY_TRIES')) {
            // The code box is on the Options page.
            showError({ code: 'PAIR_IN_OPTIONS', message: 'Pairing this browser needs a code.', fix: `Open ${PRODUCT} Options, Get started, step 2. It shows what to do.` });
            send('openOptions', { section: 'start' });
          } else showError(r.error);
        }));
      }
      if (['BRIDGE_DOWN', 'NOT_OUR_BRIDGE', 'BRIDGE_OLD'].includes(e.code)) {
        addBtn('Check again', async () => {
          const r = await send('health');
          if (r.ok) {
            errorEl.hidden = true;
            setStatus('Bridge is running. Click Generate.');
            loadSettings();
          } else {
            showError(r.error);
            setStatus('Still not running.');
          }
        });
      }
      const bid = e.backend;
      if (e.code === 'NOT_SIGNED_IN' && CLI_NAME[bid]) {
        addBtn(`Sign in to ${CLI_NAME[bid]}`, real(async (ev) => {
          ev.currentTarget.disabled = true;
          const r = await send('connect', { backend: bid });
          if (r.ok) {
            errorEl.hidden = true;
            ctl.signinNoticeShown = false;
            setStatus((r.data && r.data.message) || 'A Terminal window opened. Finish sign-in there, then press Generate again.');
          } else showError(r.error);
        }));
        // One click to a model that is ready now.
        for (const k of ['ollama', 'claude', 'codex'].filter((k) => k !== bid && isReady(k)).slice(0, 2)) {
          addBtn(`Use ${SHORT_NAME[k]} instead`, real(() => useBackend(k)));
        }
      }
      if (row.childNodes.length) errorEl.appendChild(row);
    }

    function setStatus(text) {
      statusEl.hidden = false;
      statusEl.textContent = text;
    }

    // Show the whole draft (up to a limit) so the last lines are not hidden.
    function fitPreview() {
      preview.style.height = 'auto';
      preview.style.height = `${Math.min(preview.scrollHeight + 4, 340)}px`;
    }

    async function generate(action) {
      if (ctl.busy) return;
      ctl.root = composeRoot(body, findBodies());
      const context = gatherContext(ctl);
      const req = action === 'again' && ctl.lastRequest ? { ...ctl.lastRequest } : { notes: notes.value, action: action || '' };
      // Empty email: the notes box is the text to work on, for every button.
      const notesAsText = !!req.action && !context.body && !!String(req.notes || '').trim();
      if (req.action && !context.body && !notesAsText) {
        errorEl.hidden = true;
        return showError({ code: 'NO_TEXT', message: 'Nothing to work on yet.', fix: 'Type in the email or in the box above, then try again.' });
      }
      ctl.lastRequest = req;
      ctl.genSnapshot = context.body; // to notice edits before Replace
      ctl.busy = true;
      genBtn.disabled = true;
      $('.again').disabled = true;
      errorEl.hidden = true;
      const usedBackend = backendSel.value;
      const label = backendSel.options[backendSel.selectedIndex] ? backendSel.options[backendSel.selectedIndex].textContent.replace(' (sign in needed)', '') : backendSel.value;
      const t0 = Date.now();
      setStatus(`Writing with ${label}...`);
      const tick = setInterval(() => (statusEl.textContent = `Writing with ${label}... ${Math.round((Date.now() - t0) / 1000)} s`), 1000);
      try {
        position(); // the status line made the panel taller: lay it out again so the line shows
        const r = await send('draft', {
          payload: { ...context, ...req, ...(notesAsText ? { body: req.notes, notes: '' } : {}), tone: toneSel.value, length: lengthSel.value, language: langSel.value, backend: backendSel.value, account: accountTag },
        });
        if (!r.ok) {
          statusEl.hidden = true;
          // Nothing is connected: the plain way out, not a model error.
          if (!['BRIDGE_DOWN', 'NOT_PAIRED', 'BAD_TOKEN', 'WRONG_ORIGIN', 'TIMEOUT', 'EMPTY', 'TOO_LARGE'].includes(r.error.code) && noModelReady()) return showNoModel();
          showError({ ...r.error, backend: usedBackend });
          return;
        }
        ctl.used = true;
        // It worked, so that model is signed in now.
        const hb = (ctl.health || {})[usedBackend];
        if (hb && hb.signedIn === false) {
          hb.signedIn = true;
          setBackendOptions({ ...(ctl.settings || {}), backend: usedBackend }, ctl.health);
        }
        // A model that cannot skip its thinking step: say that a faster one exists.
        setStatus(`Done in ${(r.data.ms / 1000).toFixed(1)} s with ${label}.${r.data.slowModel === true ? ` This model thinks before it writes, which is most of the wait. ${PRODUCT} Options lists faster ones.` : ''}`);
        preview.value = r.data.text;
        resultEl.hidden = false;
        ctl.resultAt = Date.now();
        fitPreview();
        const warnEl = $('.warn');
        const warnings = Array.isArray(r.data.warnings) ? r.data.warnings : [];
        warnEl.hidden = !warnings.length;
        warnEl.textContent = warnings.length ? `Check: this adds ${warnings.map((w) => `"${w}"`).join(', ')}` : '';
        const kind = splitBody(body).kind;
        refreshCurrent(); // sets Replace my text / Add below / Insert
        updateSignoffTip();
        // No Gmail marker: never claim the signature is safe; say so plainly.
        const note = $('.signote');
        // Only when the text looks like it holds a hand-typed signature; otherwise it is noise.
        note.hidden = !(kind === 'none' && looksLikeUnmarkedSignature(context.body));
        note.classList.toggle('warning', kind === 'none' && looksLikeUnmarkedSignature(context.body));
        ctl.lastSubject = r.data.subject || '';
        const subjEl = subjectInput(ctl.root);
        if (ctl.lastSubject && subjEl && !subjEl.value.trim()) {
          subjBox.hidden = false;
          $('.subjtext').textContent = `Subject: ${ctl.lastSubject}`;
        } else subjBox.hidden = true;
        position();
      } finally {
        clearInterval(tick);
        ctl.busy = false;
        genBtn.disabled = false;
        $('.again').disabled = false;
      }
    }

    function openPanel() {
      ctl.open = true;
      panel.hidden = false;
      panel.classList.remove('compact');
      ctl.root = composeRoot(body, findBodies());
      refreshCurrent();
      position();
      loadSettings();
      setTimeout(() => notes.focus(), 0);
    }

    // Closing always hands focus back to the email (never to document.body).
    function closePanel(keepFocus) {
      const hadFocus = keepFocus !== true && (shadow.activeElement || document.activeElement === host);
      ctl.open = false;
      panel.hidden = true;
      if (hadFocus || keepFocus === 'body') focusBody(ctl);
    }

    // After Insert or Replace: one status line with Undo. Unpinned, the panel
    // shrinks to that line beside the pill and closes when she clicks the
    // email. Focus goes back into the email at the end of the new text.
    function afterWrite(msg, rec) {
      ctl.undo = rec;
      rememberOutput(preview.value);
      refreshCurrent();
      statusEl.hidden = false;
      const undoBtn = btn('act undo', 'Undo');
      const closeBtn = btn('icon xline', '×', { 'aria-label': 'Close' });
      statusEl.replaceChildren(document.createTextNode(msg + ' '), undoBtn);
      if (!ctl.pinned) statusEl.appendChild(closeBtn);
      closeBtn.addEventListener('click', () => closePanel('body'));
      undoBtn.addEventListener('click', real(() => {
        const ok = undoWrite(ctl, ctl.undo);
        if (ok) {
          ctl.undo = null;
          panel.classList.remove('compact');
          refreshCurrent();
          setStatus('Undone. Your email is back as it was.');
        } else setStatus('The email changed after that, so Undo is not safe now.');
        focusBody(ctl);
        position();
      }));
      if (!ctl.pinned) panel.classList.add('compact');
      // The small "Inserted. Undo" note goes away by itself after 20 seconds.
      clearTimeout(ctl.toastTimer);
      ctl.toastTimer = setTimeout(() => {
        if (ctl.open && !ctl.pinned && panel.classList.contains('compact') && ctl.undo === rec) closePanel(true);
      }, 20000);
      position();
    }

    function doReplace() {
      const rec = insertIntoBody(ctl, preview.value, 'replace');
      if (!rec) return showError({ code: 'UNSURE', message: "Can't tell where your signature starts. Use Add below." });
      // Only claim the signature was kept when Gmail marked it.
      afterWrite(splitBody(body).kind === 'marked' ? 'Replaced. Signature and quote unchanged.' : 'Replaced your text.', rec);
    }

    // The pill opens the panel, closes it, or (after a write) expands it back.
    const toggle = () => {
      if (ctl.open && panel.classList.contains('compact')) return openPanel();
      return ctl.open ? closePanel() : openPanel();
    };
    pillBtn.addEventListener('click', toggle);
    floatBtn.addEventListener('click', toggle);
    $('.x').addEventListener('click', () => closePanel('body'));
    pinBtn.addEventListener('click', () => {
      ctl.pinned = !ctl.pinned;
      pinBtn.classList.toggle('on', ctl.pinned);
      pinBtn.setAttribute('aria-pressed', String(ctl.pinned));
      send('saveSettings', { patch: { pinned: ctl.pinned } });
    });
    currentEl.addEventListener('click', () => {
      currentEl.classList.toggle('collapsed');
      renderCurrent(ctl.currentText || '');
    });
    $('.openopts').addEventListener('click', () => send('openOptions'));
    $('.setlink').addEventListener('click', () => send('openOptions'));
    $('.modlink').addEventListener('click', () => send('openOptions', { section: 'models' }));
    for (const sel of ['.soname', '.soclose']) $(sel).addEventListener('input', updateSoPreview);
    // Save: stored, added to the draft on screen, and to every later draft.
    $('.sosave').addEventListener('click', real(async () => {
      const value = soValue();
      if (!value) return;
      // The panel grows when a result lands; ignore a click that was aimed at something else.
      if (Date.now() - (ctl.resultAt || 0) < 800) return;
      const r = await send('saveSettings', { patch: { signoff: value, signoffOn: true, signoffDismissed: false } });
      if (!r || !r.ok) return;
      ctl.settings = r.settings;
      updateSignoffTip();
      // Drop a closing word the model wrote by itself ("Thanks,") so there are not two.
      const cur = preview.value.replace(/\s+$/, '').replace(/\n+[ \t]*(thanks|thank you|many thanks|best|regards|best regards|kind regards|warm regards|cheers|sincerely)[,.!]?[ \t]*$/i, '');
      if (!resultEl.hidden && cur && !cur.toLowerCase().endsWith(value.toLowerCase())) preview.value = cur + '\n\n' + value;
      fitPreview();
      setStatus('Sign-off saved. It is added to this draft and every new one. Change it in Options.');
      position();
    }));
    // "No sign-off": never ask again (Options can still set one).
    $('.sonone').addEventListener('click', async () => {
      const r = await send('saveSettings', { patch: { signoffDismissed: true, signoffOn: false } });
      if (r && r.ok) ctl.settings = r.settings;
      updateSignoffTip();
      setStatus('OK, no sign-off. You can add one later in Options.');
      position();
    });
    genBtn.addEventListener('click', real(() => generate('')));
    $('.again').addEventListener('click', real(() => generate('again')));
    for (const chip of shadow.querySelectorAll('.chip')) chip.addEventListener('click', real(() => generate(chip.dataset.action)));
    $('.insert').addEventListener('click', real(() => {
      const below = !!typedText(body).trim();
      const rec = insertIntoBody(ctl, preview.value, 'insert');
      afterWrite(below ? 'Added below your text.' : 'Inserted.', rec);
    }));
    $('.replace').addEventListener('click', real(() => {
      // Her text changed after Generate: ask first.
      if (ctl.genSnapshot !== null && typedText(body) !== ctl.genSnapshot) {
        statusEl.hidden = false;
        const yes = btn('act confirm-replace', 'Replace anyway');
        const no = btn('act', 'Cancel');
        statusEl.replaceChildren(document.createTextNode('Your text changed since Generate. Replace anyway? '), yes, no);
        yes.addEventListener('click', real(doReplace));
        no.addEventListener('click', () => {
          setStatus('Not replaced.');
          focusBody(ctl);
        });
        return;
      }
      doReplace();
    }));
    $('.copy').addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(preview.value);
      } catch {
        preview.select();
        document.execCommand('copy');
      }
      setStatus('Copied.');
    });
    $('.usesubj').addEventListener('click', real(() => {
      if (setSubject(ctl, ctl.lastSubject)) subjBox.hidden = true;
    }));
    backendSel.addEventListener('change', () => {
      ctl.userPicked = true;
      updatePrivacy();
      send('saveSettings', { patch: { backend: backendSel.value } });
      signinNotice();
    });
    toneSel.addEventListener('change', () => send('saveSettings', { patch: { tone: toneSel.value } }));
    lengthSel.addEventListener('change', () => send('saveSettings', { patch: { length: lengthSel.value } }));
    langSel.addEventListener('change', () => send('saveSettings', { patch: { language: langSel.value } }));
    // No keyboard shortcut for Generate: Cmd+Enter is Gmail's Send key.
    body.addEventListener('input', () => {
      if (ctl.open) refreshCurrent();
    });
    // A compact (after-write) panel closes when she goes back to the email.
    body.addEventListener('mousedown', () => {
      if (ctl.open && panel.classList.contains('compact')) closePanel();
    });

    // Find this compose's bottom toolbar row (the one with Send).
    function toolbarRow() {
      const root = ctl.root;
      if (!root) return null;
      const sendBtn = [...root.querySelectorAll(SEND_SELECTOR)].find((b) => !isOurs(b) && isVisible(b));
      if (!sendBtn) return null;
      const tr = sendBtn.closest('tr');
      if (tr && root.contains(tr)) return tr;
      return sendBtn.parentElement;
    }

    // Put the pill in the toolbar row (right side). Gmail re-renders that row
    // often, so this runs on every pass and re-adds it when it is gone.
    function placePill() {
      const row = toolbarRow();
      if (!row) return false;
      if (pillHost.isConnected && row.contains(pillHost)) return true;
      if (row.tagName === 'TR') {
        const td = document.createElement('td');
        td.setAttribute(PILL_ATTR, id + '-cell');
        td.style.cssText = 'padding:0 2px;vertical-align:middle;white-space:nowrap;';
        td.appendChild(pillHost);
        const cells = [...row.children];
        // Right side, before Gmail's last cell (discard), after other pills.
        if (cells.length >= 3) row.insertBefore(td, cells[cells.length - 1]);
        else row.appendChild(td);
      } else {
        row.appendChild(pillHost);
      }
      return true;
    }

    function isCovered(x, y) {
      if (x < 0 || y < 0 || x >= window.innerWidth || y >= window.innerHeight) return false;
      for (const el of document.elementsFromPoint(x, y)) {
        if (el === host || isOurs(el)) continue;
        return !(el === body || body.contains(el) || (ctl.root && ctl.root.contains(el)) || el.contains(body));
      }
      return false;
    }

    function position() {
      if (stats) stats.positions++;
      if (!body.isConnected) return destroy();
      if (!ctl.root || !ctl.root.isConnected) ctl.root = composeRoot(body, findBodies());
      const r = body.getBoundingClientRect();
      const visible = r.width > 8 && r.height > 8 && r.bottom > 0 && r.top < window.innerHeight && isVisible(body);
      const inToolbar = visible && placePill();
      let anchor = null;
      if (inToolbar) {
        floatBtn.hidden = true;
        anchor = pillBtn.getBoundingClientRect();
      } else if (visible) {
        // Fallback: a floating button at a corner of the body.
        const bottom = Math.min(r.bottom, window.innerHeight) - 8;
        const by = Math.max(4, bottom - 30);
        let bx = Math.max(4, r.right - 70);
        let show = true;
        if (isCovered(bx + 30, by + 14)) {
          const left = r.left + 8;
          if (!isCovered(left + 30, by + 14)) bx = left;
          else show = ctl.open;
        }
        floatBtn.hidden = !show;
        floatBtn.style.left = `${bx}px`;
        floatBtn.style.top = `${by}px`;
        anchor = { left: bx, right: bx + 60, top: by, bottom: by + 26 };
      } else floatBtn.hidden = true;

      panel.style.visibility = visible ? '' : 'hidden';
      if (ctl.open && anchor) placePanel(anchor);
    }

    const hits = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
    const rectAt = (x, y, w, hh) => ({ left: x, top: y, right: x + w, bottom: y + hh });
    const inView = (r) => r.left >= 4 && r.top >= 4 && r.right <= window.innerWidth - 4 && r.bottom <= window.innerHeight - 4;

    function sendRect() {
      const sb = ctl.root && [...ctl.root.querySelectorAll(SEND_SELECTOR)].find((b) => !isOurs(b) && isVisible(b));
      return sb ? sb.getBoundingClientRect() : null;
    }

    function bodyTextRects() {
      const out = [];
      const w = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
      let n = w.nextNode();
      for (let i = 0; n && i < 400; i++, n = w.nextNode()) {
        if (!n.nodeValue.trim() || insideChrome(n, body)) continue;
        const r = document.createRange();
        r.selectNodeContents(n);
        for (const x of r.getClientRects()) out.push(x);
      }
      return out;
    }

    // Full panel: above the toolbar row, never over the row, Send, or the
    // pill. No room above: shrink, or move beside the compose window.
    // Compact panel: one line beside the pill (or just above/below the row),
    // never over Send, the pill, or any line of text in the email.
    function placePanel(anchor) {
      const row = toolbarRow();
      const rowR = row ? row.getBoundingClientRect() : null;
      const sendR = sendRect();
      if (panel.classList.contains('compact')) {
        panel.style.maxHeight = '';
        const w = panel.offsetWidth;
        const hh = panel.offsetHeight;
        const forbidden = [sendR, anchor, ...bodyTextRects()].filter(Boolean);
        const midY = anchor.top + (anchor.bottom - anchor.top - hh) / 2;
        const cands = [
          rectAt(anchor.left - w - 6, midY, w, hh),
          rectAt(anchor.right + 6, midY, w, hh),
          rectAt(anchor.right - w, (rowR ? rowR.top : anchor.top) - hh - 4, w, hh),
          rectAt(anchor.right - w, (rowR ? rowR.bottom : anchor.bottom) + 4, w, hh),
        ];
        const pick = cands.find((c) => inView(c) && !forbidden.some((f) => hits(c, f))) || cands.find(inView) || cands[0];
        panel.style.left = `${Math.round(pick.left)}px`;
        panel.style.top = `${Math.round(pick.top)}px`;
        return;
      }
      const pw = PANEL_W;
      const keepScroll = panel.scrollTop;
      panel.style.maxHeight = 'none';
      let ph = panel.scrollHeight;
      const limit = (rowR ? Math.min(rowR.top, anchor.top) : anchor.top) - 6;
      const roomAbove = limit - 8;
      let px = Math.max(8, Math.min(anchor.right - pw, window.innerWidth - pw - 8));
      let py;
      if (ph <= roomAbove) py = limit - ph;
      else if (roomAbove >= 240) {
        ph = roomAbove;
        py = 8;
      } else {
        // Beside the compose window, full height of the window.
        const rootR = (ctl.root || body).getBoundingClientRect();
        ph = Math.min(ph, window.innerHeight - 16);
        py = 8;
        if (rootR.left - pw - 8 >= 8) px = rootR.left - pw - 8;
        else if (rootR.right + 8 + pw <= window.innerWidth - 8) px = rootR.right + 8;
        else {
          ph = Math.max(120, roomAbove);
          py = Math.max(8, limit - ph);
        }
      }
      panel.style.maxHeight = `${Math.round(ph)}px`;
      panel.style.left = `${Math.round(px)}px`;
      panel.style.top = `${Math.round(py)}px`;
      if (keepScroll) panel.scrollTop = keepScroll;
    }

    function destroy() {
      host.remove();
      const cell = pillHost.parentElement && pillHost.parentElement.getAttribute(PILL_ATTR) ? pillHost.parentElement : null;
      pillHost.remove();
      if (cell) cell.remove();
      controllers.delete(body);
    }

    ctl.position = position;
    ctl.root = composeRoot(body, findBodies());
    position();
    return ctl;
  }

  // ---------- watching Gmail ----------

  // A local model takes 10 to 20 s to load after it has been idle. Ask for
  // the load when a compose window opens, and again every few minutes while
  // one stays open, so it is in memory before Generate is clicked. The
  // background only acts when Local is the saved model.
  const WARM_EVERY_MS = 5 * 60 * 1000;
  let lastWarmAsk = 0;
  function warmLocal() {
    if (Date.now() - lastWarmAsk < WARM_EVERY_MS) return;
    lastWarmAsk = Date.now();
    send('warm').catch(() => {});
  }

  let started = false;
  function scan() {
    if (!started) return;
    if (stats) stats.scans++;
    const bodies = findBodies();
    for (const b of bodies) {
      if (controllers.has(b)) continue;
      controllers.set(b, createController(b));
      warmLocal(); // a compose window just opened
    }
    for (const [b, ctl] of controllers) if (!b.isConnected) ctl.destroy();
  }

  let pending = false;
  function schedule() {
    if (pending) return;
    pending = true;
    setTimeout(() => {
      pending = false;
      scan();
      reposition();
    }, 150);
  }

  new MutationObserver((muts) => {
    for (const m of muts) {
      if (m.target && isOurs(m.target)) continue;
      schedule();
      return;
    }
  }).observe(document.documentElement, { childList: true, subtree: true });

  // At most one layout pass per frame, and none when no compose is open.
  let framePending = false;
  function reposition() {
    if (!controllers.size || framePending) return;
    framePending = true;
    requestAnimationFrame(() => {
      framePending = false;
      for (const ctl of controllers.values()) ctl.position();
    });
  }
  // Scrolling inside the panel itself must not re-place it (that reset its scroll position).
  window.addEventListener('scroll', (e) => {
    const t = e.target;
    if (t && t.nodeType === 1 && t.hasAttribute && t.hasAttribute(HOST_ATTR)) return;
    reposition();
  }, { capture: true, passive: true });
  window.addEventListener('resize', reposition, { passive: true });
  // Slow fallback in case a change slipped past the observer; only while visible.
  setInterval(() => {
    if (document.visibilityState !== 'visible') return;
    scan();
    reposition();
    if (controllers.size) warmLocal();
  }, 3000);
  // Read the test switches first (see TEST), then start.
  send('testHooks')
    .then((r) => {
      if (r && r.ok && typeof r.openShadow === 'boolean') TEST.openShadow = r.openShadow;
      if (r && r.ok && typeof r.allowUntrusted === 'boolean') TEST.allowUntrusted = r.allowUntrusted;
    })
    .catch(() => {})
    .finally(() => {
      started = true;
      scan();
    });
})();
