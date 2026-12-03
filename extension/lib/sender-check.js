'use strict';
// Who may talk to the service worker: this extension's own Gmail content
// script, or this extension's own Options page. Nothing else.
(function (root) {
  function senderAllowed(sender, extId, optionsUrl) {
    if (!sender || sender.id !== extId) return false;
    const url = typeof sender.url === 'string' ? sender.url : '';
    const origin = typeof sender.origin === 'string' ? sender.origin : '';
    if (origin === 'https://mail.google.com' || url.startsWith('https://mail.google.com/')) return true;
    if (optionsUrl && url.startsWith(optionsUrl)) return true;
    return false;
  }
  if (typeof module !== 'undefined' && module.exports) module.exports = { senderAllowed };
  else root.senderAllowed = senderAllowed;
})(typeof self !== 'undefined' ? self : this);
