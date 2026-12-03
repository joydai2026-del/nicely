'use strict';
// jotmail key shield. Runs at document_start so its listeners are the first
// ones on window. Any key event whose path goes through a jotmail element
// (panel or pill) stops right here, in the capture phase, so Gmail's
// keyboard shortcuts never see it (with shortcuts on, "#" deletes and "e"
// archives). It never calls preventDefault, so typing, Tab and Enter on a
// focused button still work.
// Esc: closes the panel (through a custom event), except while an input
// method is composing (pinyin candidates), where Esc belongs to the IME.
// The Esc keyup that follows a close is swallowed too, because by then focus
// is back in the email and the page would otherwise see it.
(() => {
  if (window.__jotmailKeyShield) return;
  window.__jotmailKeyShield = true;
  let swallowEscUp = false;
  function ourHost(e) {
    const path = typeof e.composedPath === 'function' ? e.composedPath() : [];
    for (const n of path) {
      if (n && n.nodeType === 1 && (n.hasAttribute('data-jotmail-host') || n.hasAttribute('data-jotmail-pill'))) return n;
    }
    return null;
  }
  for (const type of ['keydown', 'keypress', 'keyup']) {
    window.addEventListener(
      type,
      (e) => {
        if (type === 'keyup' && e.key === 'Escape' && swallowEscUp) {
          swallowEscUp = false;
          e.stopImmediatePropagation();
          return;
        }
        const host = ourHost(e);
        if (!host) return;
        e.stopImmediatePropagation();
        if (type !== 'keydown' || e.key !== 'Escape') return;
        if (e.isComposing || e.keyCode === 229) return; // the IME owns this Esc
        if (host.hasAttribute('data-jotmail-host')) {
          swallowEscUp = true;
          host.dispatchEvent(new CustomEvent('jotmail-escape'));
        }
      },
      true
    );
  }
})();
