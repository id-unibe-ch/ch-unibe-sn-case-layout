// Isolated world: reads the user's settings from chrome.storage.sync and passes them to
// content.js (MAIN world) via attributes on <html>:
//   data-sowcl-theme   – "latte" or "macchiato" while a Catppuccin theme is enabled (never on classic UI pages);
//                        "Follow system" resolves to Macchiato with a dark OS setting, Latte otherwise
//   data-sowcl-config  – JSON with descriptionAtBottom, showEmailTab, startTab, markCallerReplies, paneWidth, filterEnabled,
//                        postTypes, enforcePrefs, enforceEnglish, plainHighlights, makeover, boardButton, boardTheme
(() => {
  // Classic UI pages (/now/nav/ui/classic/…) render the old UI in an iframe, which the theme
  // breaks – always use ServiceNow's own theme there
  const isClassic = () => location.pathname.startsWith('/now/nav/ui/classic/');
  let current = null;
  const darkOS = window.matchMedia('(prefers-color-scheme: dark)');
  const resolveTheme = (t) => (t === 'system' ? (darkOS.matches ? 'macchiato' : 'latte') : t);
  const apply = (s) => {
    current = s;
    const theme = resolveTheme(s.theme);
    const html = document.documentElement;
    if (theme !== 'servicenow' && !isClassic()) html.setAttribute('data-sowcl-theme', theme);
    else html.removeAttribute('data-sowcl-theme');
    html.setAttribute('data-sowcl-config', JSON.stringify({
      descriptionAtBottom: s.descriptionAtBottom,
      showEmailTab: !!s.showEmailTab,
      startTab: s.startTab,
      markCallerReplies: !!s.markCallerReplies,
      plainHighlights: !!s.plainHighlights,
      makeover: !!s.makeover,
      paneWidth: Number(s.paneWidth) || 0,
      filterEnabled: !!s.filterEnabled,
      postTypes: Array.isArray(s.postTypes) ? s.postTypes : [],
      enforcePrefs: !!s.enforcePrefs,
      enforceEnglish: !!s.enforceEnglish,
      boardButton: !!s.boardButton,
      // the ticket board always uses Catppuccin: Macchiato with the dark theme, Latte otherwise
      boardTheme: theme === 'macchiato' ? 'macchiato' : 'latte',
    }));
  };
  const load = () => chrome.storage.sync.get(SNCL_STORAGE_QUERY, (s) => apply(snclSettings(s)));
  load();
  chrome.storage.onChanged.addListener((changes, area) => { if (area === 'sync') load(); });
  // "Follow system": switch along with the OS (e.g. automatic dark mode in the evening)
  darkOS.addEventListener('change', () => { if (current && current.theme === 'system') apply(current); });
  // The Next Experience shell navigates without page loads – re-apply when the URL changes
  let lastPath = location.pathname;
  setInterval(() => {
    if (location.pathname === lastPath) return;
    lastPath = location.pathname;
    if (current) apply(current);
  }, 500);

  // Popup → page: create or delete the predefined lists, open the ticket board. The actual REST
  // calls run in content.js / board.js (MAIN world), which have the ServiceNow session token.
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || !['sncl:add-lists', 'sncl:remove-lists', 'sncl:open-board', 'sncl:snapshot'].includes(msg.type)) return false;
    const nonce = Math.random().toString(36).slice(2);
    const onReply = (ev) => {
      const d = ev.data;
      if (ev.source !== window || !d || d.type !== `${msg.type}:result` || d.nonce !== nonce) return;
      window.removeEventListener('message', onReply);
      clearTimeout(timer);
      sendResponse(d);
    };
    const timer = setTimeout(() => {
      window.removeEventListener('message', onReply);
      sendResponse({ ok: false, error: 'No answer from the ServiceNow page – reload it and try again.' });
    }, 20000);
    window.addEventListener('message', onReply);
    window.postMessage({ type: msg.type, ids: msg.ids, group: msg.group, nonce }, location.origin);
    return true; // async response
  });
})();
