/*
 * SN Case Layout (IDCI)
 * Improves the layout of ticket forms in the ServiceNow Service Operations Workspace:
 *  - Hide "Description (HTML)" on the left and show it as a readable card at the bottom of the activity stream
 *  - Hide "Additional comments" / "Work notes" on the left
 *  - Depending on the ticket type, move sections or single fields into custom tabs in the centre
 *    (configured in CFG.layouts)
 *  - Hide the "Email" tab (optional, see popup)
 *  - Initial width of the left pane and pre-selected activity filter
 *  - Lists: wrapped column text limited to 2 lines, rows with a caller reply highlighted,
 *    ServiceNow's value highlights shown as plain text, groups expanded; imported lists shown under category headings in the Lists sidebar
 *  - Keep the required workspace preferences (ribbon, sidebar, activity expansion, lazy loading)
 *    and optionally the English UI language
 *  - Optional Catppuccin theme, Latte (light) or Macchiato (dark) (popup setting; never on classic UI pages)
 *  - New records (not saved yet) are left untouched, so every field stays available
 *
 * Runs in the MAIN world (access to component properties such as .value / .table).
 */
(() => {
  'use strict';
  if (window.__sowCaseLayout) return;
  window.__sowCaseLayout = true;

  const CFG = {
    descriptionAtBottom: true,
    descField: 'u_description_html',
    // always hide on the left (if present)
    hideFields: ['u_description_html', 'comments', 'work_notes'],
    // compose tabs hidden in the centre; 'email' only while showEmailTab is off
    hideComposeTabs: ['email'],
    showEmailTab: false,
    // clearer labels for native compose tabs (by item id); ServiceNow's own label stays in the activity stream
    composeLabels: { comments: 'Reply to customer' },
    // order of the native compose tabs (by item id) – same for all tables (UniBe Case puts comments first)
    composeTabOrder: ['work_notes', 'comments', 'email'],
    // compose tab selected when a record opens: 'work_notes' or 'comments' (user setting in the popup)
    startTab: 'work_notes',
    descTitle: 'Customer request (Description)',
    interval: 700,
    // Defaults – can be overridden per user in the extension popup (stored in chrome.storage.sync,
    // passed in by bridge.js via <html data-sowcl-config>)
    // Initial width of the left form pane in px (applied once per record page; still resizable; 0 = off)
    leftPaneWidth: 360,
    // Post types pre-selected in the activity stream filter (applied once per record page)
    activityFilter: true,
    activityPostTypes: ['Additional comments', 'Attachments', 'Relationship changes', 'Work notes'],
    // Workspace user preferences (profile picture → Preferences → Workspace) the layout relies on.
    // Checked once per page load and corrected via ServiceNow's own setPreference API (own preferences only).
    enforcePrefs: true,
    // The layout matches English labels (sections, post types) → optionally enforce English UI language
    enforceEnglish: true,
    workspacePrefs: {
      'workspace.showRibbon': 'true', // Show the ribbon
      'workspace.showAgentAssist': 'false', // Show the sidebar
      'activity.expand_by_default': 'true', // Expand activity stream items by default
      'workspace.lazyLoading.enabled': 'false', // Lazy load workspace pages
      'table.wrap': 'true', // Wrap column text in lists (classic list gear → "Wrap column text")
      // Theme: Coral, default variant – layout and dark theme are built on its colours
      'glide.ui.polaris.theme': 'fad87d2ca304121029a4d1aed31e610f',
      'glide.ui.polaris.theme.variant': '',
    },
    // Max. lines per list cell when column text wraps (0 = unlimited)
    listMaxLines: 2,
    // Highlight list rows where the caller acted last (u_last_action_from_caller); re-read after ttl
    markCallerReplies: true,
    callerReplyTables: ['incident', 'sn_customerservice_unibe_case', 'u_id_task'],
    callerReplyTtl: 60000,
    // Title prefix for lists created from lists.js – marks them as ours under My lists
    listPrefix: 'SN: ',
    // Expand the groups of grouped lists ("Group by") instead of showing them collapsed
    expandGroups: true,
    // Bar colour by days since "Updated": ≤ green → green, ≤ yellow → yellow, older → red
    callerReplyAge: { green: 2, yellow: 10 },
    // Show ServiceNow's coloured value highlights in list cells as plain text
    plainHighlights: true,
    // Modern layout (cards, segmented tabs, coloured activity, list chips) – with a Catppuccin theme
    makeover: true,
    /*
     * Per table (see URL /now/sow/record/<table>/…):
     *   tabs:          additional tabs in the centre; per tab "sections" (headings as RegExp)
     *                  and/or "fields" (field names) – these are moved from the left into the tab
     *   replaceNative: true = hide the native input in the centre (e.g. email composer),
     *                  only the custom tabs are shown; "compose" marks the tab that stands for a
     *                  native one (work_notes / comments) for the start tab setting
     *   hideFields:    additional fields to hide on the left
     */
    layouts: {
      sn_customerservice_unibe_case: {
        tabs: [{ label: 'Closure', sections: [/^closure information$/i] }],
      },
      incident: {
        tabs: [{ label: 'Resolution', sections: [/^cause$/i, /^resolution$/i] }],
      },
      problem: {
        tabs: [{ label: 'Analysis & Resolution', sections: [/^analysis information$/i, /^resolution information$/i] }],
      },
      sc_request: {
        tabs: [],
      },
      u_id_task: {
        replaceNative: true,
        // same order and labels as the native tabs of incidents / cases
        tabs: [
          { label: 'Work notes', fields: ['u_work_notes_html'], compose: 'work_notes' },
          { label: 'Reply to customer', fields: ['u_comments_html'], compose: 'comments' },
          { label: 'Resolution', sections: [/^resolution information$/i] },
        ],
      },
    },
  };

  const STYLE_ID = 'ext-sowcl-style';

  /* ---------- Helpers ---------- */

  // All elements matching selector – including (nested) shadow roots
  function deepQueryAll(selector, root = document, out = []) {
    root.querySelectorAll(selector).forEach((e) => out.push(e));
    root.querySelectorAll('*').forEach((e) => {
      if (e.shadowRoot) deepQueryAll(selector, e.shadowRoot, out);
    });
    return out;
  }

  function ensureStyle(root, css, id = STYLE_ID) {
    if (!root) return;
    let s = root.getElementById ? root.getElementById(id) : root.querySelector('#' + id);
    if (!s) {
      s = document.createElement('style');
      s.id = id;
      root.appendChild(s);
    }
    if (s.textContent !== css) s.textContent = css;
  }

  // Minimal sanitizer for displaying the description HTML
  function sanitize(html) {
    const doc = new DOMParser().parseFromString(`<div>${html || ''}</div>`, 'text/html');
    doc.querySelectorAll('script,iframe,object,embed,link,meta,base,form').forEach((n) => n.remove());
    doc.querySelectorAll('*').forEach((n) => {
      [...n.attributes].forEach((a) => {
        const name = a.name.toLowerCase();
        const val = (a.value || '').trim().toLowerCase();
        if (name.startsWith('on')) n.removeAttribute(a.name);
        else if ((name === 'href' || name === 'src' || name === 'xlink:href') && val.startsWith('javascript:')) n.removeAttribute(a.name);
      });
      if (n.tagName === 'A') {
        n.setAttribute('target', '_blank');
        n.setAttribute('rel', 'noopener noreferrer');
      }
    });
    return doc.body.firstElementChild.innerHTML;
  }

  // snabbdom/Seismic keeps patching elements after they have been moved. To prevent a later
  // removeChild/insertBefore on the original parent from throwing, these are made tolerant.
  function makeParentTolerant(parent) {
    if (!parent || parent.__sowclTolerant) return;
    parent.__sowclTolerant = true;
    const origRemove = parent.removeChild;
    const origInsert = parent.insertBefore;
    parent.removeChild = function (child) {
      if (child && child.parentNode !== this) {
        if (child.parentNode) child.parentNode.removeChild(child);
        return child;
      }
      return origRemove.call(this, child);
    };
    parent.insertBefore = function (node, ref) {
      if (ref && ref.parentNode !== this) ref = null;
      return origInsert.call(this, node, ref);
    };
  }


  /* ---------- CSS ---------- */

  const COMPOSE_CSS = `
    .input-options { position: relative; }
    .ext-sowcl-tabs { display: flex; gap: 24px; align-items: flex-start; z-index: 1; }
    .ext-sowcl-tabs.-overlay { position: absolute; top: 0; left: 0; }
    .ext-sowcl-tabs.-standalone { grid-column: 1 / 2; padding-bottom: 4px; }
    .ext-sowcl-tab {
      background: none; border: 0; cursor: pointer; position: relative;
      font: inherit; font-family: Lato, Arial, sans-serif; font-size: 16px;
      color: rgb(var(--now-color_text--primary, 16, 23, 26)); height: 32px; padding: 0; margin: 0;
      white-space: nowrap;
    }
    .ext-sowcl-tab:hover,
    .ext-sowcl-tab.is-active { color: rgb(var(--now-color_selection--primary-2, 45, 117, 36)); }
    .ext-sowcl-tab.is-active::after {
      content: ""; position: absolute; left: 0; right: 0; bottom: 0; height: 2px;
      background: rgb(var(--now-color_selection--primary-2, 45, 117, 36));
    }
    .ext-sowcl-panel { display: none; padding: 8px 0 12px; }
    .ext-sowcl-panel.is-active { display: block; }
    .ext-sowcl-active .input-wrapper > .input-control { display: none !important; }
    /* Stacked compose view (no native tabs): our tab bar switches between native inputs and panels */
    .ext-sowcl-stacked .input-wrapper > .input-control:not(.ext-sowcl-show) { display: none !important; }
    .ext-sowcl-stacked .input-wrapper > .input-control.ext-sowcl-show { display: block !important; }
    .ext-sowcl-tab .req { color: rgb(var(--now-color_alert--critical-3, 182, 28, 45)); margin-left: 2px; }
    .ext-sowcl-hide-email .input-wrapper > .input-control:has(now-email-client-mini-composer-connected) { display: none !important; }

    /* Recreate the layout of moved form sections/fields */
    .ext-sowcl-panel .sn-section { margin: 0 0 16px; }
    .ext-sowcl-panel .heading-level { margin: 0 0 8px; font-size: 1rem; font-weight: 600; }
    .ext-sowcl-panel .sn-section-header { display: flex; align-items: center; gap: 8px; padding: 4px 0; }
    .ext-sowcl-panel .sn-section-form-row { display: flex; flex-wrap: wrap; gap: 0 24px; }
    .ext-sowcl-panel .sn-section-form-column { flex: 1 1 260px; min-width: 0; }
    .ext-sowcl-panel .sn-section-form-column > *,
    .ext-sowcl-panel > [name] { display: block; margin-bottom: 12px; }
  `;

  const TABS_CSS = (hidden) => `
    ${hidden.length ? `${hidden.map((id) => `button.now-tab[data-itemid="${id}"]`).join(',')} { display: none !important; }` : ''}
    ${Object.entries(CFG.composeLabels).map(([id, label]) => `
      button.now-tab[data-itemid="${id}"] .now-tab-label { font-size: 0; }
      button.now-tab[data-itemid="${id}"] .now-tab-label::after { content: ${JSON.stringify(label)}; font-size: 16px; }`).join('')}
    ${CFG.composeTabOrder.map((id, i) => `button.now-tab[data-itemid="${id}"] { order: ${i}; }`).join(' ')}
    /* ServiceNow spaces the tabs with margin-left on all but the first in the DOM – with a different
       visual order use a gap instead */
    .now-tab-list { column-gap: 24px; }
    button.now-tab { margin-left: 0 !important; }
    :host(.ext-sowcl-active) .now-tab.is-selected { color: rgb(var(--now-color_text--primary, 16, 23, 26)) !important; }
    :host(.ext-sowcl-active) .now-tab.is-selected::after { background: transparent !important; }
  `;

  const ACTIVITY_CSS = `
    .ext-sowcl-desc {
      margin: 16px 16px 24px; border: 1px solid rgb(var(--now-color_border--secondary, 205, 211, 214)); border-radius: 8px;
      background: rgb(var(--now-color_background--primary, 255, 255, 255)); box-shadow: 0 1px 2px rgba(0,0,0,.06);
    }
    .ext-sowcl-desc > header {
      display: flex; align-items: center; justify-content: space-between;
      padding: 10px 14px; border-bottom: 1px solid rgb(var(--now-color_border--tertiary, 225, 229, 231));
      font-family: Lato, Arial, sans-serif; font-weight: 700; font-size: 15px; color: rgb(var(--now-color_text--primary, 16, 23, 26));
      cursor: pointer; user-select: none;
    }
    .ext-sowcl-desc > header .chev { transition: transform .15s; font-size: 12px; }
    .ext-sowcl-desc.collapsed > header .chev { transform: rotate(-90deg); }
    .ext-sowcl-desc.collapsed > .body { display: none; }
    .ext-sowcl-desc > .body {
      padding: 12px 14px; overflow-x: auto; font-size: 14px; line-height: 1.5;
      color: rgb(var(--now-color_text--primary, 16, 23, 26)); word-break: break-word;
    }
    .ext-sowcl-desc > .body img { max-width: 100%; height: auto; }
    .ext-sowcl-desc > .body table { border-collapse: collapse; max-width: 100%; }
    .ext-sowcl-desc > .body .empty { color: rgb(var(--now-color_text--tertiary, 110, 118, 122)); font-style: italic; }
    :host-context(html[data-sowcl-theme]) .ext-sowcl-desc > .body * { color: inherit !important; background-color: transparent !important; }
  `;


  /* ---------- Main logic per record page ---------- */

  const FIELD_SEL = '.sn-section-form-column > [name]';

  const sectionTitle = (sec) => {
    const h = sec.querySelector('.sn-section-header');
    return h ? (h.textContent || '').trim() : '';
  };

  const isShown = (el) => getComputedStyle(el).display !== 'none';

  // Pick the layout by the form's table (fallback: URL, then existing sections)
  function resolveLayout(form) {
    const table = typeof form.table === 'string' ? form.table : '';
    if (CFG.layouts[table]) return CFG.layouts[table];
    const m = location.pathname.match(/\/record\/([^/]+)\//);
    if (m && form.offsetParent && CFG.layouts[m[1]]) return CFG.layouts[m[1]];
    const titles = [...form.shadowRoot.querySelectorAll('section.sn-section')].map(sectionTitle);
    return Object.values(CFG.layouts).find((l) =>
      (l.tabs || []).some((t) => (t.sections || []).some((re) => titles.some((ti) => re.test(ti))))) || null;
  }

  // A record that has not been saved yet (URL /record/<table>/-1_uid_1/…) has no activity stream
  // and no compose area – the hidden and moved fields would be unreachable there. The form already
  // carries a generated sys_id, so the URL decides: it belongs to the visible form; a form in a
  // background workspace tab keeps what was found while it was visible.
  function isNewRecord(form) {
    if (typeof form.sysId === 'string' && form.sysId.startsWith('-1')) return true;
    if (form.offsetParent) form.__sowclIsNew = /\/record\/[^/]+\/-1(?:[_/]|$)/.test(location.pathname);
    return !!form.__sowclIsNew;
  }

  // Show fields again that were hidden on this form before (e.g. the form element is reused)
  function restoreForm(fsr) {
    fsr.querySelectorAll(FIELD_SEL).forEach((el) => {
      if (el.__sowclHidden) { el.__sowclHidden = false; el.style.removeProperty('display'); }
    });
    fsr.querySelectorAll('.sn-section-form-row').forEach((row) => {
      if (row.__sowclTouched) { row.__sowclTouched = false; row.style.removeProperty('min-height'); }
    });
    fsr.querySelectorAll('.sn-section-form-row, section.sn-section').forEach((n) => { if (n.__sowclHiddenByUs) setHidden(n, false); });
  }

  function processForm(form) {
    const fsr = form.shadowRoot;
    if (!fsr || !fsr.querySelector('.sn-form-column-layout-sections')) return;
    if (isNewRecord(form)) {
      if (!form.__sowclNew) { form.__sowclNew = true; restoreForm(fsr); }
      headerChips(form, fsr, true);
      return;
    }
    form.__sowclNew = false;
    const layout = resolveLayout(form) || { tabs: [] };

    const container =
      form.closest('now-resizable-panes#item-details_resizable_panes') ||
      form.closest('now-resizable-panes') ||
      form.parentElement;
    if (!container) return;

    // 1) Hide fields on the left
    [...CFG.hideFields, ...(layout.hideFields || [])].forEach((n) => {
      const el = fsr.querySelector(`${FIELD_SEL.replace('[name]', `[name="${n}"]`)}`);
      if (!el) return;
      const row = el.closest('.sn-section-form-row');
      if (row) row.__sowclTouched = true;
      el.__sowclHidden = true;
      if (el.style.display !== 'none') el.style.setProperty('display', 'none', 'important');
    });

    // 2) Description card in the activity stream (only if the field exists)
    const descEl = fsr.querySelector(`[name="${CFG.descField}"]`);
    const activity = container.querySelector('now-activity-stream-connected');
    if (descEl && activity && activity.shadowRoot) renderDescription(activity.shadowRoot, descEl);

    // 3) Tabs in the centre
    const compose = container.querySelector('now-activity-stream-compose-connected');
    if (compose && compose.shadowRoot) setupTabs(compose.shadowRoot, fsr, layout);

    // 4) Collapse empty rows/sections on the left
    tidyForm(fsr);

    // 5) Assignee badge in the header (with "Assign to me")
    renderAssignee(form, fsr);

    // 6) Initial pane width and activity filter (once per record page)
    initPaneWidth(container);
    if (activity && activity.shadowRoot) initActivityFilter(activity);

    // 7) Modern layout (make-over)
    makeoverRecord(form, fsr, container, compose, activity);
  }

  // User settings from the popup (fallback: CFG defaults). The raw string doubles as a version
  // marker: when the settings change, width and filter are applied again to open records.
  function userConfig() {
    const raw = document.documentElement.getAttribute('data-sowcl-config') || '';
    if (userConfig.raw !== raw) {
      userConfig.raw = raw;
      let c = {};
      try { c = raw ? JSON.parse(raw) : {}; } catch (e) { c = {}; }
      userConfig.value = {
        descriptionAtBottom: typeof c.descriptionAtBottom === 'boolean' ? c.descriptionAtBottom : CFG.descriptionAtBottom,
        showEmailTab: typeof c.showEmailTab === 'boolean' ? c.showEmailTab : CFG.showEmailTab,
        markCallerReplies: typeof c.markCallerReplies === 'boolean' ? c.markCallerReplies : CFG.markCallerReplies,
        plainHighlights: typeof c.plainHighlights === 'boolean' ? c.plainHighlights : CFG.plainHighlights,
        makeover: typeof c.makeover === 'boolean' ? c.makeover : CFG.makeover,
        startTab: ['work_notes', 'comments'].includes(c.startTab) ? c.startTab : CFG.startTab,
        paneWidth: Number.isFinite(c.paneWidth) ? c.paneWidth : CFG.leftPaneWidth,
        filterEnabled: typeof c.filterEnabled === 'boolean' ? c.filterEnabled : CFG.activityFilter,
        postTypes: Array.isArray(c.postTypes) ? c.postTypes : CFG.activityPostTypes,
        enforcePrefs: typeof c.enforcePrefs === 'boolean' ? c.enforcePrefs : CFG.enforcePrefs,
        enforceEnglish: typeof c.enforceEnglish === 'boolean' ? c.enforceEnglish : CFG.enforceEnglish,
      };
    }
    return userConfig.value;
  }

  // Set the left pane to the configured width once; afterwards the user can resize it freely
  function initPaneWidth(panes) {
    const width = userConfig().paneWidth;
    if (!width || panes.__sowclSized === userConfig.raw || !panes.shadowRoot) return;
    const left = panes.shadowRoot.querySelector('.left-pane');
    const right = panes.shadowRoot.querySelector('.right-pane');
    const total = panes.getBoundingClientRect().width;
    if (!left || !right || !total) return; // not visible yet (background workspace tab)
    panes.__sowclSized = userConfig.raw;
    const divider = total - left.getBoundingClientRect().width - right.getBoundingClientRect().width;
    const rightPx = total - width - divider;
    if (rightPx < 275) return; // window too narrow – keep ServiceNow's default
    right.style.width = `${((rightPx / total) * 100).toFixed(4)}%`;
  }

  // Pre-select the configured post types once; one checkbox per tick so the stream can reload
  function initActivityFilter(activity) {
    const cfg = userConfig();
    if (!cfg.filterEnabled || activity.__sowclFiltered === userConfig.raw) return;
    const panel = activity.shadowRoot.querySelector('sn-pill-panel');
    const boxes = panel && panel.shadowRoot ? [...panel.shadowRoot.querySelectorAll('now-checkbox')] : [];
    if (!boxes.length || boxes.some((b) => !b.shadowRoot || !b.shadowRoot.querySelector('input'))) return;
    const wanted = cfg.postTypes.map((t) => String(t).toLowerCase());
    const next = boxes.find((b) => {
      const lab = b.shadowRoot.querySelector('label');
      const label = ((lab && lab.textContent) || '').trim().toLowerCase();
      return wanted.includes(label) !== !!b.checked;
    });
    if (next) next.shadowRoot.querySelector('input').click();
    else activity.__sowclFiltered = userConfig.raw;
  }

  // Rows with hidden/moved fields have a fixed min-height → remove it;
  // hide rows and sections without any visible field entirely
  function tidyForm(fsr) {
    const parent = fsr.querySelector('.sn-form-column-layout-sections');
    fsr.querySelectorAll('.sn-section-form-row').forEach((row) => {
      if (!row.__sowclTouched) return;
      if (row.style.minHeight !== '0px') row.style.setProperty('min-height', '0px', 'important');
      const visible = [...row.querySelectorAll(FIELD_SEL)].some(isShown);
      setHidden(row, !visible);
    });
    parent.querySelectorAll(':scope > section.sn-section').forEach((sec) => {
      if (!sec.querySelector('.sn-section-form-row[style*="min-height"]')) return; // untouched section
      const visible = [...sec.querySelectorAll(FIELD_SEL)].some(isShown);
      setHidden(sec, !visible);
    });
  }

  function setHidden(el, hidden) {
    el.__sowclHiddenByUs = hidden;
    const is = el.style.display === 'none';
    if (hidden && !is) el.style.setProperty('display', 'none', 'important');
    else if (!hidden && is) el.style.removeProperty('display');
  }

  function renderDescription(asr, descEl) {
    ensureStyle(asr, ACTIVITY_CSS);
    const cfg = userConfig();
    const host = asr.querySelector('.sn-as') || asr;
    let card = asr.querySelector('.ext-sowcl-desc');
    if (!card) {
      card = document.createElement('section');
      card.className = 'ext-sowcl-desc';
      card.innerHTML = `<header><span>${CFG.descTitle}</span><span class="chev">▼</span></header><div class="body"></div>`;
      card.querySelector('header').addEventListener('click', () => card.classList.toggle('collapsed'));
    }
    if (cfg.descriptionAtBottom) {
      if (card.parentNode !== host || host.lastElementChild !== card) host.appendChild(card);
    } else {
      if (card.parentNode !== host || host.firstElementChild !== card) host.prepend(card);
    }


    const raw = typeof descEl.value === 'string' ? descEl.value : '';
    if (card.__raw !== raw) {
      card.__raw = raw;
      const body = card.querySelector('.body');
      body.innerHTML = raw.trim() ? sanitize(raw) : '<span class="empty">No description available.</span>';
    }
  }

  function setupTabs(csr, fsr, layout) {
    ensureStyle(csr, COMPOSE_CSS);
    const containerEl = csr.querySelector('.compose-container');
    const options = csr.querySelector('.input-options');
    const wrapper = csr.querySelector('.input-wrapper');
    if (!containerEl || !options || !wrapper) return;
    const nativeTabs = options.querySelector('now-tabs');
    const hidden = hiddenComposeTabs();
    if (nativeTabs && nativeTabs.shadowRoot) ensureStyle(nativeTabs.shadowRoot, TABS_CSS(hidden));

    // Hide the email composer also in the stacked view (where there is no tab to hide)
    containerEl.classList.toggle('ext-sowcl-hide-email', hidden.includes('email'));

    // Start every record in the same compose tab (user setting) – once, the user can switch freely
    const start = userConfig().startTab;
    if (nativeTabs && nativeTabs.shadowRoot && !layout.replaceNative && !csr.__sowclStarted) {
      const b = nativeTabs.shadowRoot.querySelector(`button.now-tab[data-itemid="${start}"]`);
      if (b) {
        csr.__sowclStarted = true;
        if (b.getAttribute('aria-selected') !== 'true') b.click();
      }
    }

    const tabs = layout.tabs || [];
    if (!tabs.length) return;
    // Modes: 'replace' = only custom tabs (e.g. ID task); 'tabs' = custom tabs next to the native ones;
    // 'stacked' = ServiceNow shows the compose inputs stacked without tabs (e.g. when a journal field
    // becomes mandatory after changing the service) → our tab bar takes over and switches between
    // the native inputs (work notes, comments) and the custom panels
    const mode = layout.replaceNative ? 'replace' : nativeTabs ? 'tabs' : 'stacked';
    if (csr.__sowclMode !== mode) {
      // ServiceNow re-renders the compose area when switching views and the centre pane jumps
      // down – scroll it back to the top (not on the very first render)
      if (csr.__sowclMode) keepCentreAtTop(csr.host);
      csr.__sowclMode = mode;
      // start tab: in 'replace' the custom tab standing for it, in 'stacked' the native input
      const startIdx = tabs.findIndex((t) => t.compose === start);
      csr.__sowclActive = mode === 'replace' ? Math.max(startIdx, 0) : null;
      const startInput = mode === 'stacked' ? stackedInputs(wrapper).findIndex((c) => {
        const f = c.querySelector('[name]');
        return f && f.getAttribute('name') === start;
      }) : -1;
      csr.__sowclStackKey = startInput >= 0 ? `n${startInput}` : null;
    }
    const replace = mode === 'replace';
    csr.__sowclReplace = replace;
    containerEl.classList.toggle('ext-sowcl-stacked', mode === 'stacked');

    // Tab bar
    let bar = options.querySelector(':scope > .ext-sowcl-tabs');
    if (!bar) {
      bar = document.createElement('div');
      bar.className = 'ext-sowcl-tabs';
      bar.setAttribute('role', 'tablist');
      options.prepend(bar);
    }
    bar.classList.toggle('-overlay', mode === 'tabs');
    bar.classList.toggle('-standalone', mode !== 'tabs');
    if (mode === 'tabs' && bar.previousElementSibling !== nativeTabs) nativeTabs.insertAdjacentElement('afterend', bar);

    // Entries: in stacked mode first the native inputs (key n<i>), then the custom tabs (key c<i>).
    // "required" = the tab contains a mandatory field that is still empty.
    const entries = [];
    if (mode === 'stacked') {
      stackedInputs(wrapper).forEach((ctl, i) => {
        const f = ctl.querySelector('[name]');
        const name = f ? f.getAttribute('name') : '';
        entries.push({ key: `n${i}`, label: NATIVE_LABELS[name] || name || `Input ${i + 1}`, required: needsInput(ctl) });
      });
    }
    tabs.forEach((t, i) => {
      const panel = wrapper.querySelector(`:scope > .ext-sowcl-panel[data-idx="${i}"]`);
      entries.push({ key: `c${i}`, label: t.label, required: !!panel && needsInput(panel) });
    });

    // Jump to a tab as soon as it starts to require input (once per change, so the user can
    // still navigate away). In 'tabs' mode only custom tabs can be selected this way.
    const prev = csr.__sowclNeeds || {};
    const needs = {};
    entries.forEach((e) => { needs[e.key] = e.required; });
    csr.__sowclNeeds = needs;
    const jump = entries.find((e) => e.required && !prev[e.key]);
    if (jump && Object.keys(prev).length) keepCentreAtTop(csr.host);
    if (jump) {
      csr.__sowclStackKey = jump.key;
      csr.__sowclActive = jump.key[0] === 'c' ? Number(jump.key.slice(1)) : null;
    }
    const labels = entries.map((e) => `${e.key}:${e.label}:${e.required}`).join('|');
    if (bar.__labels !== labels) {
      bar.__labels = labels;
      bar.textContent = '';
      entries.forEach((e) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'ext-sowcl-tab';
        b.setAttribute('role', 'tab');
        b.dataset.key = e.key;
        b.textContent = e.label;
        if (e.required) {
          const r = document.createElement('span');
          r.className = 'req';
          r.textContent = '*';
          r.title = 'Mandatory field still empty';
          b.appendChild(r);
        }
        b.addEventListener('click', () => {
          csr.__sowclStackKey = e.key;
          setActive(csr, e.key[0] === 'c' ? Number(e.key.slice(1)) : null);
        });
        bar.appendChild(b);
      });
    }
    if (mode === 'tabs') positionBar(options, nativeTabs, bar);

    // Click on a native tab → leave the custom tabs
    if (nativeTabs && !nativeTabs.__sowclBound) {
      nativeTabs.__sowclBound = true;
      nativeTabs.addEventListener('click', () => { if (!csr.__sowclReplace) setActive(csr, null); }, true);
    }

    // Panels
    const panels = tabs.map((t, i) => {
      let p = wrapper.querySelector(`:scope > .ext-sowcl-panel[data-idx="${i}"]`);
      if (!p) {
        p = document.createElement('div');
        p.className = 'ext-sowcl-panel';
        p.dataset.idx = String(i);
        p.setAttribute('role', 'tabpanel');
        wrapper.appendChild(p);
      }
      return p;
    });

    // Move sections/fields from the left into the panels (other sections stay on the left)
    const sectionsParent = fsr.querySelector('.sn-form-column-layout-sections');
    tabs.forEach((t, i) => {
      const panel = panels[i];
      if (t.sections && t.sections.length) {
        const move = [...sectionsParent.querySelectorAll(':scope > section.sn-section')]
          .filter((sec) => t.sections.some((re) => re.test(sectionTitle(sec))));
        if (move.length) {
          makeParentTolerant(sectionsParent);
          move.forEach((sec) => panel.appendChild(sec));
        }
        // Order as configured
        const rank = (sec) => t.sections.findIndex((re) => re.test(sectionTitle(sec)));
        const inPanel = [...panel.querySelectorAll(':scope > section.sn-section')];
        const sorted = [...inPanel].sort((a, b) => rank(a) - rank(b));
        if (sorted.some((sec, k) => sec !== inPanel[k])) sorted.forEach((sec) => panel.appendChild(sec));
      }
      (t.fields || []).forEach((name) => {
        const el = sectionsParent.querySelector(FIELD_SEL.replace('[name]', `[name="${name}"]`));
        if (!el) return;
        const col = el.parentElement;
        const row = el.closest('.sn-section-form-row');
        if (row) row.__sowclTouched = true;
        makeParentTolerant(col);
        panel.appendChild(el);
      });
    });

    // ServiceNow renders fields outside the visible form area lazily ("defer").
    // After moving, the form can no longer detect their visibility → force rendering.
    panels.forEach((p) => p.querySelectorAll('[name][defer]').forEach((f) => {
      f.removeAttribute('defer');
      try { f.defer = false; } catch (e) { /* ignore */ }
    }));

    applyActive(csr);
  }

  // Keep the centre pane scrolled to the top for a short moment (ServiceNow scrolls it down while
  // re-rendering). Stops as soon as the user scrolls or clicks.
  function keepCentreAtTop(compose) {
    const scroller = compose && compose.closest('now-stackable-side-by-side-panel');
    if (!scroller) return;
    let stop = false;
    const cancel = () => { stop = true; };
    scroller.addEventListener('wheel', cancel, { once: true, passive: true });
    scroller.addEventListener('pointerdown', cancel, { once: true });
    scroller.addEventListener('keydown', cancel, { once: true });
    const until = performance.now() + 2000;
    const step = () => {
      if (stop || performance.now() > until) return;
      if (scroller.scrollTop !== 0) scroller.scrollTop = 0;
      requestAnimationFrame(step);
    };
    step();
  }

  const NATIVE_LABELS = { work_notes: 'Work notes', comments: 'Additional comments', ...CFG.composeLabels };

  // True if the element (or a field inside it) is a visible mandatory field without a value
  function needsInput(root) {
    const fields = root.matches && root.matches('[name]') ? [root] : [...root.querySelectorAll('[name]')];
    return fields.filter((f) => f.tagName.includes('-')).some((f) => {
      try {
        if (!(f.required === true || f.mandatory === true)) return false;
        if (f.visible === false || f.readonly === true || f.style.display === 'none') return false;
        return fieldIsEmpty(f);
      } catch (e) {
        return false;
      }
    });
  }

  function deepFind(root, selector) {
    if (!root) return null;
    const hit = root.querySelector(selector);
    if (hit) return hit;
    for (const el of root.querySelectorAll('*')) {
      const r = el.shadowRoot && deepFind(el.shadowRoot, selector);
      if (r) return r;
    }
    return null;
  }

  // Reads what the user actually sees in the field (the *-connected wrappers do not expose a value)
  function fieldIsEmpty(f) {
    const sr = f.shadowRoot;
    if (!sr) return false;
    const frame = deepFind(sr, 'iframe'); // rich-text editor (TinyMCE)
    if (frame) {
      try {
        const body = frame.contentDocument && frame.contentDocument.body;
        if (body) return !body.textContent.trim() && !body.querySelector('img,table');
      } catch (e) { /* cross-origin – fall through */ }
    }
    const select = deepFind(sr, 'now-select');
    if (select && select.shadowRoot) {
      const trigger = select.shadowRoot.querySelector('.now-select-trigger, button');
      const text = (trigger ? trigger.textContent : '').replace(/\([^)]*\)\s*$/, '').trim();
      return !text || /^--\s*none\s*--$/i.test(text);
    }
    const input = deepFind(sr, 'textarea, input:not([type="hidden"]):not([type="checkbox"])');
    if (input) return !String(input.value || '').trim();
    return false; // unknown field type – never force a jump
  }

  function hiddenComposeTabs() {
    return userConfig().showEmailTab ? CFG.hideComposeTabs.filter((id) => id !== 'email') : CFG.hideComposeTabs;
  }

  // Native compose inputs in the stacked view (without the email composer, if hidden)
  function stackedInputs(wrapper) {
    const hideEmail = hiddenComposeTabs().includes('email');
    const rank = (c) => {
      const f = c.querySelector('[name]');
      const i = CFG.composeTabOrder.indexOf(f ? f.getAttribute('name') : '');
      return i < 0 ? CFG.composeTabOrder.length : i;
    };
    return [...wrapper.querySelectorAll(':scope > .input-control')]
      .filter((c) => !hideEmail || !c.querySelector('now-email-client-mini-composer-connected'))
      .sort((a, b) => rank(a) - rank(b)); // same order as the native tabs (CFG.composeTabOrder)
  }

  // Place the custom tab bar right next to the last visible native tab
  function positionBar(options, nativeTabs, bar) {
    const sr = nativeTabs.shadowRoot;
    if (!sr) return;
    const visible = [...sr.querySelectorAll('button.now-tab, [role="tab"]')]
      .filter((b) => b.offsetParent !== null && b.getBoundingClientRect().width > 0);
    if (!visible.length) return;
    const o = options.getBoundingClientRect();
    const left = Math.round(Math.max(...visible.map((b) => b.getBoundingClientRect().right)) - o.left + (makeoverPalette() ? 8 : 24));
    const top = Math.round(visible[0].getBoundingClientRect().top - o.top);
    if (bar.style.left !== left + 'px') bar.style.left = left + 'px';
    if (bar.style.top !== top + 'px') bar.style.top = top + 'px';
  }

  // idx = index of the custom tab, or null for the native input
  function setActive(csr, idx) {
    csr.__sowclActive = idx;
    applyActive(csr);
  }

  // State is kept on the shadow root because the framework may rewrite class attributes
  function applyActive(csr) {
    const idx = csr.__sowclActive == null ? null : csr.__sowclActive;
    const c = csr.querySelector('.compose-container');
    const nativeTabs = csr.querySelector('.input-options now-tabs');
    if (!c) return;
    const stacked = csr.__sowclMode === 'stacked';
    // active key: custom tab c<i>, or (stacked only) native input n<i>; default = first entry
    let key = idx !== null ? `c${idx}` : null;
    if (stacked) {
      key = csr.__sowclStackKey || key || 'n0';
      const wrapper = csr.querySelector('.input-wrapper');
      if (wrapper) stackedInputs(wrapper).forEach((ctl, i) => ctl.classList.toggle('ext-sowcl-show', key === `n${i}`));
    }
    const on = idx !== null && !stacked;
    c.classList.toggle('ext-sowcl-active', on);
    if (nativeTabs) nativeTabs.classList.toggle('ext-sowcl-active', on);
    csr.querySelectorAll('.ext-sowcl-tabs > .ext-sowcl-tab').forEach((b) => {
      const active = b.dataset.key === key;
      b.classList.toggle('is-active', active);
      b.setAttribute('aria-selected', String(active));
    });
    csr.querySelectorAll('.input-wrapper > .ext-sowcl-panel').forEach((p) => {
      p.classList.toggle('is-active', Number(p.dataset.idx) === idx);
    });
  }

  /* ---------- Theme (Catppuccin) ----------
   * Next Experience defines all colours as RGB-triplet variables on :root (style#global-theme).
   * They apply across all shadow DOMs. Our themes replace them with a Catppuccin palette
   * (palette.js – Latte = light, Macchiato = dark):
   *  - neutral colours follow the palette's neutral ramp by lightness: white → Base, light greys →
   *    Mantle / Crust / Surface, mid greys → Overlay, dark greys → Subtext / Text
   *  - ServiceNow's brand colours (green/teal/blue buttons, links, selections) → Mauve
   *  - other colours (status, charts, tags) → the Catppuccin colour of the nearest hue,
   *    very light ones as a tint of it
   *  - chrome (header, workspace tabs, left navigation) → Crust / Mantle with Text
   * Active while <html data-sowcl-theme="latte|macchiato"> is set (popup setting; bridge.js never
   * sets it on classic UI pages).
   */
  const PALETTES = window.SNCL_PALETTES || {};
  const CHROME_VARS = /chrome|unified-nav|polaris-header|navigator|toolbar-nav|canvas-toolbar/;
  const THEME_STYLE_ID = 'ext-sowcl-theme';
  let themeSig = '';

  const currentTheme = () => {
    const name = document.documentElement.getAttribute('data-sowcl-theme');
    return PALETTES[name] ? name : null;
  };

  function rgb2hsl(r, g, b) {
    r /= 255; g /= 255; b /= 255;
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
    let h = 0, s = 0;
    const l = (mx + mn) / 2;
    if (mx !== mn) {
      const d = mx - mn;
      s = l > 0.5 ? d / (2 - mx - mn) : d / (mx + mn);
      h = mx === r ? (g - b) / d + (g < b ? 6 : 0) : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
      h /= 6;
    }
    return [h, s, l];
  }

  const hex2rgb = (hex) => {
    const n = parseInt(hex.slice(1), 16);
    return [n >> 16, (n >> 8) & 255, n & 255];
  };
  // t = 0 → a, t = 1 → b
  const mixRgb = (a, b, t) => a.map((v, i) => Math.round(v + (b[i] - v) * t));

  // Lightness in the Coral theme → neutral of the palette (interpolated between the steps)
  const RAMP = [[1, 'base'], [0.965, 'mantle'], [0.93, 'crust'], [0.86, 'surface0'], [0.8, 'surface1'],
    [0.73, 'surface2'], [0.64, 'overlay0'], [0.56, 'overlay1'], [0.48, 'overlay2'], [0.4, 'subtext0'],
    [0.3, 'subtext1'], [0.12, 'text']];

  function neutralColor(P, l) {
    for (let i = 1; i < RAMP.length; i++) {
      const [hi, upper] = RAMP[i - 1];
      const [lo, lower] = RAMP[i];
      if (l >= lo) return mixRgb(hex2rgb(P[lower]), hex2rgb(P[upper]), (l - lo) / (hi - lo));
    }
    return hex2rgb(P.text);
  }

  // Catppuccin accent closest in hue (the hues come from the palette itself)
  const ACCENTS = ['red', 'peach', 'yellow', 'green', 'teal', 'sky', 'blue', 'mauve', 'pink'];
  function nearestAccent(P, hue) {
    let best = 'mauve', dist = 361;
    ACCENTS.forEach((k) => {
      const d = Math.abs(rgb2hsl(...hex2rgb(P[k]))[0] * 360 - hue);
      const dd = Math.min(d, 360 - d);
      if (dd < dist) { dist = dd; best = k; }
    });
    return best;
  }

  // Status/data colours keep their meaning (green = ok, red = critical …) – nearest hue instead of Mauve
  const STATUS = /positive|success|warning|critical|alert|moderate|destructive|error|info|presence|grouped|high|low|chart|viz|visuali|avatar|tag|badge|highlight/;
  // Chrome variables with a fixed palette colour (some are not defined in the theme at all)
  const CHROME_FIXED = {
    '--now-unified-nav_header--background-color': 'crust',
    '--now-color_chrome--brand-10': 'crust',
    '--now-navigation-page_tabs_container--primary--background-color': 'mantle',
    '--now-toolbar-nav--background-color-start': 'crust',
    '--now-toolbar-nav--background-color-middle': 'crust',
    '--now-toolbar-nav--background-color-end': 'mantle',
    // left navigation bar
    '--now-canvas-toolbar-button--color': 'subtext0',
    '--now-canvas-toolbar-button--color--focus': 'text',
    '--now-canvas-toolbar-button--background-color--hover': 'surface0',
    '--now-canvas-toolbar-button--background-color--active': 'surface1',
    '--now-canvas-toolbar-button--border-color--active': 'mauve',
    '--now-canvas-toolbar-overflow-menu-background-color--hover': 'surface0',
    '--now-canvas-toolbar-overflow-item--background-color--active': 'surface1',
    '--now-canvas-toolbar-overflow-item--color--active': 'text',
  };

  function isAccentForeground(name) {
    return /button|actionable/.test(name) && /primary|brand|positive|destructive|critical/.test(name) &&
      /--color/.test(name) && !/background|border|divider|shadow|fill|surface|backdrop|highlight/.test(name);
  }

  const isBgName = (n) => /background|-bg|fill|surface|gradient|border|divider|backdrop|shadow|start|middle|end$/.test(n);
  const isStateName = (n) => /hover|active|selected|opened|pinned|pressed|focus/.test(n);

  function chromeColor(P, name, l) {
    if (CHROME_FIXED[name]) return hex2rgb(P[CHROME_FIXED[name]]);
    if (isBgName(name)) {
      if (isStateName(name)) return hex2rgb(P[l > 0.6 ? 'surface1' : 'surface0']);
      return hex2rgb(P[l < 0.2 ? 'crust' : 'mantle']);
    }
    return hex2rgb(P[l > 0.6 ? 'text' : 'subtext0']);
  }

  function themeValue(P, name, rgb) {
    const [h, s, l] = rgb2hsl(...rgb);
    if (CHROME_VARS.test(name) || CHROME_FIXED[name]) return chromeColor(P, name, l);
    if (isAccentForeground(name)) return hex2rgb(P.onAccent); // e.g. text on a primary button
    if (s > 0.25 && l > 0.12 && l < 0.97) {
      const hue = h * 360;
      const key = !STATUS.test(name) && hue >= 60 && hue <= 215 ? 'mauve' : nearestAccent(P, hue);
      const c = hex2rgb(P[key]);
      // very light colours are backgrounds (selected rows, alert boxes) → tint of the accent
      return l >= 0.8 ? mixRgb(hex2rgb(P.base), c, 0.2) : c;
    }
    return neutralColor(P, l);
  }

  function buildTheme(name) {
    const P = PALETTES[name];
    const themeEl = document.getElementById('global-theme');
    const sheet = themeEl && themeEl.sheet;
    if (!sheet) return;
    let rule;
    try { rule = [...sheet.cssRules].find((r) => r.selectorText === ':root'); } catch (e) { return; }
    if (!rule) return;
    const mk = userConfig().makeover;
    const sig = `${name}:${mk}:${rule.style.length}:${rule.cssText.length}`;
    if (sig === themeSig && document.getElementById(THEME_STYLE_ID)) return;
    themeSig = sig;

    const decl = [];
    for (const prop of rule.style) {
      const value = rule.style.getPropertyValue(prop).trim();
      if (mk && /radius/.test(prop)) {
        const r = makeoverRadius(prop, value);
        if (r) decl.push(`${prop}:${r}`);
        continue;
      }
      const m = value.match(/^(\d+)\s*,\s*(\d+)\s*,\s*(\d+)$/);
      if (!m) continue;
      decl.push(`${prop}:${themeValue(P, prop, [+m[1], +m[2], +m[3]]).join(',')}`);
    }
    // set fixed chrome colours even if the theme does not define the variable
    const seen = new Set(decl.map((d) => d.split(':')[0]));
    Object.entries(CHROME_FIXED).forEach(([n, k]) => { if (!seen.has(n)) decl.push(`${n}:${hex2rgb(P[k]).join(',')}`); });
    let st = document.getElementById(THEME_STYLE_ID);
    if (!st) {
      st = document.createElement('style');
      st.id = THEME_STYLE_ID;
      document.head.appendChild(st);
    }
    st.textContent = `html[data-sowcl-theme="${name}"]:root{color-scheme:${P.dark ? 'dark' : 'light'};${decl.join(';')}}`;
  }

  // Rich-text editors (TinyMCE) run in iframes – the variables do not apply there
  function editorFrameCss(name) {
    if (!name) return '';
    const cs = getComputedStyle(document.documentElement);
    const bg = cs.getPropertyValue('--now-color_background--primary').trim() || '255,255,255';
    const fg = cs.getPropertyValue('--now-color_text--primary').trim() || '16,23,26';
    return `html,body{background:rgb(${bg}) !important;color:rgb(${fg}) !important;} a{color:${PALETTES[name].blue};}`;
  }

  // The theme sets color-scheme: dark on the page; Chrome paints a "light" iframe document on an
  // opaque white canvas when the schemes differ. With color-scheme: light on the iframe element the
  // canvas stays transparent and the element's own (theme) background shows until the editor's
  // document is styled.
  function styleEditorFrame(f, css) {
    const frameStyle = css ? 'light' : '';
    if (f.style.colorScheme !== frameStyle) f.style.colorScheme = frameStyle;
    const bg = css ? 'rgb(var(--now-color_background--primary))' : '';
    if (f.style.backgroundColor !== bg) f.style.backgroundColor = bg;
    let doc;
    try { doc = f.contentDocument; } catch (e) { return; }
    const head = doc && (doc.head || doc.documentElement);
    if (!head) return;
    let st = doc.getElementById(THEME_STYLE_ID);
    if (!css) { if (st) st.remove(); return; }
    if (!st) {
      st = doc.createElement('style');
      st.id = THEME_STYLE_ID;
      head.appendChild(st);
    }
    if (st.textContent !== css) st.textContent = css;
  }

  function themeEditorIframes(name) {
    const css = editorFrameCss(name);
    deepQueryAll('iframe').forEach((f) => styleEditorFrame(f, css));
  }

  // Style an editor's iframe as soon as its document exists – otherwise it shows white until the
  // next tick. Editors create their iframes with document.createElement: those get the theme right
  // away, on every load, and after the editor writes its document (document.write … close(), which
  // replaces our style element; the iframe's window – and so the patched close() – stays).
  const restyle = (f) => styleEditorFrame(f, editorFrameCss(currentTheme()));
  function watchEditorFrame(f) {
    restyle(f);
    let win;
    try { win = f.contentWindow; } catch (e) { return; }
    if (!win || win.__sowclPatched) return;
    try {
      win.__sowclPatched = true;
      const close = win.Document.prototype.close;
      win.Document.prototype.close = function (...args) {
        const r = close.apply(this, args);
        restyle(f);
        return r;
      };
    } catch (e) { /* other origin */ }
  }
  const createElement = Document.prototype.createElement;
  Document.prototype.createElement = function (tag, ...rest) {
    const el = createElement.call(this, tag, ...rest);
    if (typeof tag === 'string' && tag.toLowerCase() === 'iframe') {
      restyle(el);
      el.addEventListener('load', () => watchEditorFrame(el));
    }
    return el;
  };

  function applyTheme() {
    const name = currentTheme();
    if (name) buildTheme(name);
    themeEditorIframes(name);
  }

  /* ---------- Make-over (modern layout) ----------
   * With a Catppuccin theme and the "Modern layout" setting: rounder controls and cards (theme
   * radius variables), form sections as cards, the compose area as a card with segmented tabs,
   * activity entries as coloured cards (caller green, replies blue, work notes yellow), and chips /
   * avatars in lists. Built on the workspace's real component structure (layout snapshots):
   * now-record-form-section-column-layout (section.sn-section), now-activity-stream-compose-connected
   * (section.input, now-tabs.input-switch), now-activity-stream-connected (journal-tile >
   * article.sn-as-card), now-list (td.row-cell.<field>), now-content-tree (My lists).
   */
  const MAKEOVER_ID = 'ext-sowcl-makeover';
  const makeoverPalette = () => (userConfig().makeover && currentTheme() ? PALETTES[currentTheme()] : null);
  const rgba = (hex, a) => `rgba(${hex2rgb(hex).join(',')},${a})`;

  // Controls 6px → 8px, cards and containers → 12px; pills, circles and squares stay
  function makeoverRadius(prop, value) {
    const px = value.match(/^(\d+(?:\.\d+)?)px$/);
    if (!px) return null;
    const v = Number(px[1]);
    if (/card|container-card|modeless|modal|window|popover|menu-picker/.test(prop) && v >= 2 && v < 12) return '12px';
    if (v >= 4 && v <= 6) return '8px';
    return null;
  }

  // left and right pane of a record page: mantle background, so the cards stand out
  const PANES_CSS = (P) => P ? `
    .left-pane, .right-pane { background: ${P.mantle} !important; }
    .divider-bar { background: ${P.mantle} !important; }
  ` : '';

  const FORM_CSS = (P) => P ? `
    .sn-form-column-layout-container, .sn-form-column-layout { background: transparent !important; }
    .sn-form-column-layout-sections { padding: 12px 12px 4px; }
    section.sn-section {
      background: ${P.base}; border: 1px solid ${P.surface0}; border-radius: 12px;
      padding: 2px 14px 8px; margin: 0 0 12px !important;
    }
    section.sn-section .sn-section-header { background: transparent !important; border: 0 !important; }
    section.sn-section .accordion-title {
      font-size: 12px !important; font-weight: 700; letter-spacing: .06em; text-transform: uppercase; color: ${P.subtext1};
    }
  ` : '';

  const COMPOSE_MAKEOVER_CSS = (P) => P ? `
    .compose-container { background: transparent !important; padding: 12px 12px 0; }
    .compose-container section.input {
      background: ${P.base}; border: 1px solid ${P.surface0}; border-radius: 12px; padding: 10px 14px 12px;
    }
    .ext-sowcl-tabs { background: ${P.mantle}; padding: 3px; border-radius: 10px; gap: 4px !important; }
    .ext-sowcl-tab { height: 30px !important; padding: 0 14px !important; border-radius: 8px; font-size: 14px !important; color: ${P.subtext1} !important; }
    .ext-sowcl-tab:hover { color: ${P.text} !important; }
    .ext-sowcl-tab.is-active { background: ${P.surface0}; color: ${P.text} !important; font-weight: 700; }
    .ext-sowcl-tab.is-active::after { display: none; }
  ` : '';

  // native compose tabs (now-tabs.input-switch) as a segmented control
  const TABS_MAKEOVER_CSS = (P) => P ? `
    .now-tab-list { background: ${P.mantle}; padding: 3px; border-radius: 10px; column-gap: 4px !important; width: max-content; }
    button.now-tab { height: 30px; padding: 0 14px !important; border-radius: 8px; color: ${P.subtext1}; }
    button.now-tab.is-selected { background: ${P.surface0}; color: ${P.text} !important; font-weight: 700; }
    button.now-tab::after, button.now-tab.is-selected::after { display: none !important; }
    :host(.ext-sowcl-active) .now-tab.is-selected { background: transparent; font-weight: 400; }
  ` : '';

  const ACTIVITY_MAKEOVER_CSS = (P) => P ? `
    .sn-as, .sn-as section.sticky, .sn-as .as-header { background: ${P.mantle} !important; }
    .activities-container { padding: 0 12px; }
    .ext-sowcl-desc { margin: 4px 12px 16px; border-radius: 12px; background: ${rgba(P.green, P.dark ? 0.12 : 0.1)}; border-color: ${rgba(P.green, 0.4)}; box-shadow: none; }
    .ext-sowcl-desc > header { border-bottom-color: ${rgba(P.green, 0.3)}; }
  ` : '';

  // one activity entry (journal-tile shadow root); the kind is set on the host (data-sncl-kind)
  const CARD_CSS = (P) => {
    if (!P) return '';
    const kind = (k, c, a) => `
      :host([data-sncl-kind="${k}"]) article.sn-as-card { background: ${rgba(c, a)} !important; border-color: ${rgba(c, 0.45)} !important; }`;
    return `
      article.sn-as-card {
        background: ${P.base} !important; border: 1px solid ${P.surface0} !important; border-radius: 12px !important;
        overflow: hidden; box-shadow: none !important;
      }
      header.sn-as-card-header { background: transparent !important; border: 0 !important; }
      /* profile circle with initials instead of the coloured square */
      .icon-area .icon[data-sncl-initials] {
        width: 34px !important; height: 34px !important; border-radius: 50% !important; display: flex !important;
        align-items: center; justify-content: center; background: ${P.surface0} !important;
      }
      .icon-area .icon[data-sncl-initials] > * { display: none !important; }
      .icon-area .icon[data-sncl-initials]::after {
        content: attr(data-sncl-initials); font: 700 12px Lato, Arial, sans-serif; color: ${P.text};
      }
      :host([data-sncl-kind="caller"]) .icon-area .icon[data-sncl-initials] { background: ${rgba(P.green, 0.32)} !important; }
      :host([data-sncl-kind="reply"]) .icon-area .icon[data-sncl-initials] { background: ${rgba(P.mauve, 0.3)} !important; }
      :host([data-sncl-kind="note"]) .icon-area .icon[data-sncl-initials] { background: ${rgba(P.yellow, 0.35)} !important; }
      ${kind('caller', P.green, P.dark ? 0.12 : 0.1)}
      ${kind('reply', P.blue, P.dark ? 0.1 : 0.08)}
      ${kind('note', P.yellow, P.dark ? 0.1 : 0.12)}
    `;
  };

  // Kind of each activity entry: work note (yellow card) · caller (author = caller of the ticket) ·
  // reply (other customer-visible comment); other entries (field changes, emails …) stay neutral
  function markActivity(asr, callerName) {
    asr.querySelectorAll('journal-tile').forEach((tile) => {
      const sr = tile.shadowRoot;
      if (!sr) return;
      const P = makeoverPalette();
      ensureStyle(sr, CARD_CSS(P), MAKEOVER_ID);
      const card = sr.querySelector('article.sn-as-card');
      if (!card) return;
      let kind = '';
      if (P) {
        const title = ((sr.querySelector('.title-text') || {}).textContent || '').trim();
        const meta = ((sr.querySelector('.sn-as-card-header-bottom .meta') || {}).textContent || '').trim();
        if (card.classList.contains('color-variant-yellow') || /work notes/i.test(meta)) kind = 'note';
        else if (callerName && title === callerName) kind = 'caller';
        else if (/additional comments|reply/i.test(meta)) kind = 'reply';
      }
      if ((tile.getAttribute('data-sncl-kind') || '') !== kind) {
        if (kind) tile.setAttribute('data-sncl-kind', kind); else tile.removeAttribute('data-sncl-kind');
      }
      const icon = sr.querySelector('.icon-area .icon');
      if (icon) {
        const v = P ? initials(((sr.querySelector('.title-text') || {}).textContent || '').trim()) : '';
        if ((icon.getAttribute('data-sncl-initials') || '') !== v) {
          if (v) icon.setAttribute('data-sncl-initials', v); else icon.removeAttribute('data-sncl-initials');
        }
      }
    });
  }

  // Form fields in thematic cards (in this order); fields of the form not listed stay in their
  // sections. The fields are ServiceNow's own elements – they are only moved (as for the compose tabs).
  const FIELD_CARDS = [
    { id: 'caller', title: 'Caller', fields: ['caller_id', 'u_affected_user', 'contact'], person: true },
    { id: 'request', title: 'Request', fields: ['short_description', 'number', 'contact_type', 'opened_by', 'opened_at'] },
    { id: 'status', title: 'Status', fields: ['state', 'impact', 'urgency', 'priority'], grid: true },
    { id: 'service', title: 'Service', fields: ['business_service', 'service_offering', 'cmdb_ci'] },
    { id: 'assignment', title: 'Assignment', fields: ['assignment_group', 'assigned_to'] },
    { id: 'watch', title: 'Watchers', fields: ['watch_list', 'work_notes_list'] },
  ];

  const CARDS_CSS = (P) => P ? `
    .ext-sowcl-cards { display: flex; flex-direction: column; }
    .ext-sowcl-card {
      background: ${P.base}; border: 1px solid ${P.surface0}; border-radius: 12px; padding: 12px 14px 4px; margin: 0 0 12px;
    }
    .ext-sowcl-card[hidden] { display: none; }
    .ext-sowcl-card > h2 {
      margin: 2px 0 10px; font: 700 12px Lato, Arial, sans-serif; letter-spacing: .06em; text-transform: uppercase; color: ${P.subtext1};
    }
    .ext-sowcl-card > .body > [name] { display: block; margin-bottom: 12px; min-width: 0; }
    .ext-sowcl-card.-grid > .body { display: grid; grid-template-columns: repeat(auto-fill, minmax(150px, 1fr)); column-gap: 12px; }
    .ext-sowcl-person { display: flex; align-items: center; gap: 10px; margin: 0 0 12px; min-width: 0; }
    .ext-sowcl-person[hidden] { display: none; }
    .ext-sowcl-person .av {
      flex: none; width: 40px; height: 40px; border-radius: 50%; display: flex; align-items: center; justify-content: center;
      background: ${rgba(P.green, 0.32)}; color: ${P.text}; font: 700 14px Lato, Arial, sans-serif;
    }
    .ext-sowcl-person .who { display: flex; flex-direction: column; min-width: 0; font-family: Lato, Arial, sans-serif; }
    .ext-sowcl-person .name { font-weight: 700; color: ${P.text}; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .ext-sowcl-person a, .ext-sowcl-person .line { font-size: 13px; color: ${P.subtext1}; text-decoration: none; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .ext-sowcl-person a { color: ${P.blue}; }
  ` : '';

  function groupFields(fsr) {
    const parent = fsr.querySelector('.sn-form-column-layout-sections');
    if (!parent) return;
    let box = parent.querySelector(':scope > .ext-sowcl-cards');
    if (!box) {
      box = document.createElement('div');
      box.className = 'ext-sowcl-cards';
      makeParentTolerant(parent);
      parent.prepend(box);
    }
    FIELD_CARDS.forEach((g) => {
      let card = box.querySelector(`:scope > [data-group="${g.id}"]`);
      if (!card) {
        card = document.createElement('section');
        card.className = `ext-sowcl-card${g.grid ? ' -grid' : ''}`;
        card.dataset.group = g.id;
        card.innerHTML = '<h2></h2><div class="body"></div>';
        card.querySelector('h2').textContent = g.title;
        box.appendChild(card);
      }
      const body = card.querySelector('.body');
      g.fields.forEach((name) => {
        const el = parent.querySelector(FIELD_SEL.replace('[name]', `[name="${name}"]`));
        if (!el || el.closest('.ext-sowcl-card')) return;
        const row = el.closest('.sn-section-form-row');
        if (row) row.__sowclTouched = true;
        makeParentTolerant(el.parentElement);
        // keep the configured order also for fields that appear later
        const next = g.fields.slice(g.fields.indexOf(name) + 1).map((n) => body.querySelector(`:scope > [name="${n}"]`)).find(Boolean);
        body.insertBefore(el, next || null);
      });
      if (g.person) renderPerson(card, body);
      const has = !!body.querySelector(':scope > [name]');
      if (card.hidden === has) card.hidden = !has;
    });
  }

  // Caller summary: initials, name, email and phone of the first filled person field
  const people = new Map(); // sys_id → { at, user }
  function renderPerson(card, body) {
    const field = [...body.querySelectorAll(':scope > [name]')].find((f) => f.value && f.displayValue);
    let box = card.querySelector(':scope > .ext-sowcl-person');
    if (!box) {
      box = document.createElement('div');
      box.className = 'ext-sowcl-person';
      box.innerHTML = '<span class="av"></span><span class="who"><span class="name"></span><a class="mail"></a><span class="line"></span></span>';
      card.insertBefore(box, body);
    }
    box.hidden = !field;
    if (!field) return;
    const id = String(field.value);
    let c = people.get(id);
    if (!c && window.g_ck) {
      c = { at: Date.now(), user: null };
      people.set(id, c);
      fetch(`/api/now/table/sys_user/${encodeURIComponent(id)}?sysparm_fields=email,phone,mobile_phone,title&sysparm_display_value=true`,
        { headers: { Accept: 'application/json', 'X-UserToken': window.g_ck } })
        .then((r) => (r.ok ? r.json() : null)).then((j) => { c.user = (j && j.result) || {}; }).catch(() => { c.user = {}; });
    }
    const u = (c && c.user) || {};
    const name = String(field.displayValue).trim();
    const set = (sel, text) => { const el = box.querySelector(sel); if (el.textContent !== text) el.textContent = text; el.hidden = !text; };
    set('.av', initials(name));
    set('.name', name);
    set('.mail', u.email || '');
    const mail = box.querySelector('.mail');
    if (u.email && mail.getAttribute('href') !== `mailto:${u.email}`) mail.setAttribute('href', `mailto:${u.email}`);
    set('.line', [u.phone || u.mobile_phone, u.title].filter(Boolean).join(' · '));
  }

  // Header: chips for type (Demand = UniBe Case with category "Idea / Demand"), state and priority
  // next to the number; a new Demand's workspace tab is called "New Demand"
  const TYPE_CHIPS = {
    incident: ['Incident', 'red'], sn_customerservice_unibe_case: ['UniBe Case', 'blue'], u_id_task: ['ID Task', 'teal'],
    problem: ['Problem', 'peach'], change_request: ['Change', 'lavender'],
  };
  const demandValue = () => { try { return JSON.parse(localStorage.getItem('sncl.board.demandValue')) || ''; } catch (e) { return ''; } };
  function isDemand(form, isNew) {
    if (form.table !== 'sn_customerservice_unibe_case') return false;
    const dv = demandValue();
    if (isNew) {
      const q = decodeURIComponent(location.pathname);
      return dv ? q.includes(`category=${dv}`) : /category=[^/^]*demand/i.test(q);
    }
    const info = reminders.get(form.sysId);
    const cat = info && info.category;
    return !!cat && (dv ? cat === dv : /demand/i.test(cat));
  }

  const HEAD_CSS = (P) => P ? `
    .ext-sowcl-headchips { display: inline-flex; align-items: center; gap: 8px; margin-left: 12px; vertical-align: middle; font-family: Lato, Arial, sans-serif; }
    .ext-sowcl-headchips > span { font-size: 12px; font-weight: 700; padding: 2px 10px; border-radius: 999px; white-space: nowrap; color: ${P.text}; }
    .ext-sowcl-headchips .type { display: inline-flex; align-items: center; gap: 6px; padding-left: 8px; }
    .ext-sowcl-headchips .type::before { content: ""; width: 7px; height: 7px; border-radius: 50%; background: var(--c); }
    .ext-sowcl-headchips .state { background: ${rgba(P.blue, 0.22)}; }
    .ext-sowcl-headchips .prio { border-radius: 6px; padding: 1px 8px; background: ${P.surface0}; color: ${P.subtext1}; }
    .ext-sowcl-headchips .prio.p1 { background: ${P.red}; color: ${P.onAccent}; }
    .ext-sowcl-headchips .prio.p2 { background: ${rgba(P.peach, 0.3)}; color: ${P.text}; }
    .ext-sowcl-headchips .prio.p3 { background: ${rgba(P.yellow, 0.3)}; color: ${P.text}; }
  ` : '';

  function headerChips(form, fsr, isNew) {
    const P = makeoverPalette();
    const tabset = form.closest('now-uxf-tab-set');
    const root = tabset && tabset.getRootNode();
    const heading = root && root.querySelector && root.querySelector('now-heading#item-primary_field');
    if (!heading || !heading.parentElement) return;
    ensureStyle(root, HEAD_CSS(P), MAKEOVER_ID);
    let chips = heading.parentElement.querySelector(':scope > .ext-sowcl-headchips');
    if (!P) { if (chips) chips.remove(); return; }
    if (!chips) {
      chips = document.createElement('span');
      chips.className = 'ext-sowcl-headchips';
      makeParentTolerant(heading.parentElement);
      heading.insertAdjacentElement('afterend', chips);
    }
    const demand = isDemand(form, isNew);
    const [label, color] = demand ? ['Demand', 'pink'] : TYPE_CHIPS[form.table] || [];
    const state = !isNew && fsr.querySelector('[name="state"]');
    const prio = !isNew && fsr.querySelector('[name="priority"]');
    const pv = prio && String(prio.value || '').match(/^\d/);
    const items = [
      label && { cls: 'type', text: label, bg: rgba(P[color], 0.16), c: P[color] },
      state && state.displayValue && { cls: 'state', text: String(state.displayValue) },
      pv && { cls: `prio p${pv[0]}`, text: `P${pv[0]}` },
    ].filter(Boolean);
    const sig = items.map((i) => `${i.cls}:${i.text}`).join('|');
    if (chips.__sig !== sig) {
      chips.__sig = sig;
      chips.textContent = '';
      items.forEach((i) => {
        const span = document.createElement('span');
        span.className = i.cls;
        span.textContent = i.text;
        if (i.c) { span.style.setProperty('--c', i.c); span.style.background = i.bg; span.style.border = `1px solid ${rgba(i.c, 0.45)}`; }
        chips.appendChild(span);
      });
    }
    // a new Demand: rename its workspace tab ("Create New UniBe Case" → "New Demand")
    if (isNew && demand && form.offsetParent) {
      deepQueryAll('a.sn-chrome-one-tab.is-selected .sn-chrome-one-tab-label').forEach((l) => {
        if (l.textContent !== 'New Demand') l.textContent = 'New Demand';
      });
    }
  }

  function makeoverRecord(form, fsr, container, compose, activity) {
    const P = makeoverPalette();
    ensureStyle(fsr, FORM_CSS(P) + CARDS_CSS(P), MAKEOVER_ID);
    if (P) groupFields(fsr);
    headerChips(form, fsr, false);
    if (container.shadowRoot) ensureStyle(container.shadowRoot, PANES_CSS(P), MAKEOVER_ID);
    if (compose && compose.shadowRoot) {
      ensureStyle(compose.shadowRoot, COMPOSE_MAKEOVER_CSS(P), MAKEOVER_ID);
      const tabs = compose.shadowRoot.querySelector('.input-options now-tabs');
      if (tabs && tabs.shadowRoot) ensureStyle(tabs.shadowRoot, TABS_MAKEOVER_CSS(P), MAKEOVER_ID);
    }
    if (activity && activity.shadowRoot) {
      ensureStyle(activity.shadowRoot, ACTIVITY_MAKEOVER_CSS(P), MAKEOVER_ID);
      const caller = ['caller_id', 'u_affected_user', 'contact']
        .map((n) => fsr.querySelector(`[name="${n}"]`)).find((f) => f && f.displayValue);
      markActivity(activity.shadowRoot, caller ? String(caller.displayValue).trim() : '');
    }
  }

  // Lists: chips for priority and state, initials before people, group rows and hover
  const LIST_MAKEOVER_CSS = (P) => {
    if (!P) return '';
    const prio = (n, bg, fg) => `.now-list-table td.row-cell.priority[data-sncl-prio="${n}"] .cell-content.choice-cell-content { background: ${bg}; color: ${fg}; }`;
    return `
      th.header-cell { background: ${P.mantle} !important; }
      tr.grouped-row > td { background: ${rgba(P.surface0, 0.45)} !important; font-weight: 700; }
      tr.now-list-table-row:hover > td { background-color: ${rgba(P.surface0, 0.35)}; }
      .now-list-table td.row-cell.priority .cell-content.choice-cell-content,
      .now-list-table td.row-cell.state .cell-content.choice-cell-content {
        display: inline-block !important; width: auto !important; padding: 1px 8px !important; border-radius: 6px;
        font-size: 12px; font-weight: 700; line-height: 1.5; background: ${P.surface0}; color: ${P.subtext1};
      }
      .now-list-table td.row-cell.state .cell-content.choice-cell-content { border-radius: 999px; font-weight: 400; color: ${P.text}; }
      ${prio(1, P.red, P.onAccent)}
      ${prio(2, rgba(P.peach, 0.3), P.text)}
      ${prio(3, rgba(P.yellow, 0.3), P.text)}
      /* initials and name side by side; only the name is limited to two lines */
      .now-list-table td.row-cell .cell-content.person-cell-content[data-sncl-initials] {
        display: flex !important; align-items: center; gap: 8px; -webkit-line-clamp: unset !important;
      }
      .now-list-table td.row-cell .cell-content.person-cell-content[data-sncl-initials]::before {
        content: attr(data-sncl-initials); flex: none; display: inline-flex; align-items: center; justify-content: center;
        width: 24px; height: 24px; border-radius: 50%; background: ${P.surface0}; color: ${P.text}; font-size: 10px; font-weight: 700;
      }
      .now-list-table td.row-cell .cell-content.person-cell-content[data-sncl-initials] > a.person-cell-link {
        min-width: 0; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden;
      }
    `;
  };

  // "Lastname, Firstname (Org)" → "FL"
  function initials(name) {
    const clean = String(name).replace(/\([^)]*\)/g, '').trim();
    const parts = clean.includes(',') ? clean.split(',').map((x) => x.trim()).reverse() : clean.split(/\s+/);
    return parts.filter(Boolean).slice(0, 2).map((x) => x[0]).join('').toUpperCase();
  }

  function makeoverList(list) {
    const P = makeoverPalette();
    if (!P) return;
    list.shadowRoot.querySelectorAll('td.row-cell.priority').forEach((td) => {
      const m = (td.textContent || '').trim().match(/^(\d)/);
      const v = m ? m[1] : '';
      if ((td.getAttribute('data-sncl-prio') || '') !== v) td.setAttribute('data-sncl-prio', v);
    });
    list.shadowRoot.querySelectorAll('a.person-cell-link').forEach((a) => {
      const box = a.closest('.person-cell-content');
      const v = initials(a.textContent || '');
      if (box && v && box.getAttribute('data-sncl-initials') !== v) box.setAttribute('data-sncl-initials', v);
    });
  }

  const LIST_MENU_MAKEOVER_CSS = (P) => P ? `
    .now-content-tree-node { border-radius: 8px; }
    li[aria-selected="true"] > .now-content-tree-node { background: ${rgba(P.mauve, 0.18)} !important; font-weight: 700; }
  ` : '';

  /* ---------- Lists ---------- */

  // With "Wrap column text" ServiceNow clamps cells at 5 lines – cap them at CFG.listMaxLines.
  // In truncate mode (table.wrap = false) the table has the class "truncate" and stays untouched.
  const LIST_CSS = CFG.listMaxLines ? `
    .now-list-table:not(.truncate) td.row-cell .cell-content {
      display: -webkit-box !important; -webkit-box-orient: vertical !important;
      -webkit-line-clamp: ${CFG.listMaxLines} !important; overflow: hidden !important; white-space: normal !important;
    }
  ` : '';

  // Rows whose last action came from the caller (field u_last_action_from_caller) get a green
  // background; the bar on the left shows how long the caller has been waiting (age of "Updated",
  // see CFG.callerReplyAge): green → yellow → red. Other rows stay unchanged.
  // The rows' sys_ids/tables come from the list's rowDefinitions; flag and sys_updated_on are read
  // via the Table API and cached per record for CFG.callerReplyTtl ms. Highlighting is done with CSS
  // on tr[data-key], so it survives ServiceNow re-rendering the rows.
  const CALLER_BAR = { green: 'rgb(34, 197, 94)', yellow: 'rgb(234, 179, 8)', red: 'rgb(220, 38, 38)' };
  const CALLER_REPLY_CSS = (hits) => {
    if (!hits.length) return '';
    // data-key is the sys_id, or "<group key>@<sys_id>" in grouped lists
    const sel = (list, suffix) => list.map((h) => `tr[data-key$="${h.id}"] > td${suffix}`).join(',');
    return `
      ${sel(hits, '')} { background-color: rgba(34, 197, 94, .14) !important; }
      /* bar as its own layer – ServiceNow covers the first cell with a ::before in grouped lists;
         4px = width of ServiceNow's own group bar */
      ${sel(hits, ':first-child')} { position: relative; }
      ${sel(hits, ':first-child::after')} {
        content: ""; position: absolute; left: 0; top: 0; bottom: 0; width: 4px; z-index: 3; pointer-events: none;
      }
      ${Object.entries(CALLER_BAR).map(([level, color]) => {
        const list = hits.filter((h) => h.level === level);
        return list.length ? `${sel(list, ':first-child::after')} { background: ${color}; }` : '';
      }).join('')}
    `;
  };
  const callerReplies = new Map(); // sys_id → { flag, updated (ms), at }
  const callerPending = new Set();

  function callerReplyLevel(updated) {
    if (!Number.isFinite(updated)) return null; // no bar
    const days = Math.floor((Date.now() - updated) / 86400000);
    return days <= CFG.callerReplyAge.green ? 'green' : days <= CFG.callerReplyAge.yellow ? 'yellow' : 'red';
  }

  async function fetchCallerReplies(table, ids) {
    ids.forEach((id) => callerPending.add(id));
    try {
      const q = `sys_idIN${ids.join(',')}^u_last_action_from_caller=true`;
      const res = await fetch(`/api/now/table/${table}?sysparm_fields=sys_id,sys_updated_on&sysparm_limit=${ids.length}&sysparm_query=${encodeURIComponent(q)}`,
        { headers: { Accept: 'application/json', 'X-UserToken': window.g_ck } });
      if (!res.ok) throw new Error(`read ${res.status}`);
      // sys_updated_on comes in UTC ("YYYY-MM-DD HH:mm:ss")
      const hits = new Map(((await res.json()).result || [])
        .map((r) => [r.sys_id, Date.parse(r.sys_updated_on.replace(' ', 'T') + 'Z')]));
      const at = Date.now();
      ids.forEach((id) => callerReplies.set(id, { flag: hits.has(id), updated: hits.get(id), at }));
    } catch (e) {
      console.warn('[SN Case Layout] caller replies could not be read:', e);
      const at = Date.now();
      ids.forEach((id) => callerReplies.set(id, { flag: false, at }));
    } finally {
      ids.forEach((id) => callerPending.delete(id));
    }
  }

  // Record rows of a list; in grouped lists they sit in the groups' "children"
  function listRecords(list) {
    const out = [];
    const add = (rows) => (rows || []).forEach((r) => {
      if (r.type === 'grouped') add(r.children);
      else if (r.key && r.cells) out.push(r);
    });
    add(list.rowDefinitions && list.rowDefinitions.rows);
    return out;
  }

  function markCallerReplies(list) {
    const records = listRecords(list).map((r) => {
      const cell = Object.values(r.cells).find((c) => c && c.metadata && c.metadata.recordClassName);
      return { id: r.key.split('@').pop(), table: cell && cell.metadata.recordClassName };
    }).filter((r) => CFG.callerReplyTables.includes(r.table));
    const byTable = {};
    records.forEach(({ id, table }) => {
      const c = callerReplies.get(id);
      if ((!c || Date.now() - c.at > CFG.callerReplyTtl) && !callerPending.has(id) && window.g_ck) {
        (byTable[table] = byTable[table] || []).push(id);
      }
    });
    Object.entries(byTable).forEach(([table, ids]) => fetchCallerReplies(table, ids));
    return records.filter((r) => (callerReplies.get(r.id) || {}).flag)
      .map((r) => ({ id: r.id, level: callerReplyLevel(callerReplies.get(r.id).updated) }));
  }

  // "Group by" collapses all groups – expand each group once when it first appears, so the user
  // can still collapse it afterwards. Group keys are only the grouped value (e.g. the assignment
  // group's sys_id) and ServiceNow reuses the list element for other lists → remember them per list.
  function expandGroups(list) {
    const seen = list.__sowclGroups || (list.__sowclGroups = new Set());
    const m = location.pathname.match(/\/list-id\/([^/]+)/);
    const listId = m ? m[1] : location.pathname;
    list.shadowRoot.querySelectorAll('tr.grouped-row[data-key]').forEach((tr) => {
      const key = `${listId}|${tr.getAttribute('data-key')}`;
      if (seen.has(key)) return;
      seen.add(key);
      if (tr.getAttribute('aria-expanded') !== 'false') return;
      const toggle = tr.querySelector('button.group-row-toggle');
      if (toggle) toggle.click();
    });
  }

  // ServiceNow's own value highlights in list cells (coloured boxes with a dot, e.g. the red ones in
  // "Short description") are shown as plain text, so they don't clash with the theme or the caller
  // highlighting. Their markup is not documented, so they are recognised by their look: an element
  // with a background colour and rounded corners. Small ones (the dot) are hidden.
  // Each element is checked a few times (the component may style it after the first render).
  const isTransparent = (c) => !c || c === 'transparent' || /^rgba\(.*,\s*0\)$/.test(c);
  const SKIP_TAGS = /^(INPUT|BUTTON|IMG|SVG|CANVAS|NOW-AVATAR|NOW-CHECKBOX)$/;

  function inSkipped(el, td) {
    for (let n = el; n && n !== td; n = n.parentNode || n.host) {
      if (n.nodeType === 1 && (SKIP_TAGS.test(n.tagName.toUpperCase()) || /avatar|checkbox/i.test(n.className || ''))) return true;
    }
    return false;
  }

  // our own chips (make-over: priority / state) are not ServiceNow highlights
  const OWN_CHIPS = 'td.row-cell.priority > .row-cell-content > .choice-cell-content, td.row-cell.state > .row-cell-content > .choice-cell-content';

  function plainHighlights(list) {
    list.shadowRoot.querySelectorAll('td.row-cell').forEach((td) => {
      deepQueryAll('*', td).forEach((el) => {
        if ((el.__sowclPlain || 0) >= 3) return;
        if (el.matches && el.matches(OWN_CHIPS)) { el.__sowclPlain = 3; return; }
        el.__sowclPlain = (el.__sowclPlain || 0) + 1;
        const cs = getComputedStyle(el);
        if (isTransparent(cs.backgroundColor) || !(parseFloat(cs.borderTopLeftRadius) > 0) || inSkipped(el, td)) return;
        el.__sowclPlain = 3; // done
        const r = el.getBoundingClientRect();
        if (r.width && r.width <= 12 && r.height <= 12) {
          el.style.setProperty('display', 'none', 'important');
          return;
        }
        [['background', 'none'], ['border-color', 'transparent'], ['box-shadow', 'none'], ['padding', '0'], ['color', 'inherit']]
          .forEach(([k, v]) => el.style.setProperty(k, v, 'important'));
        deepQueryAll('*', el).forEach((c) => c.style.setProperty('color', 'inherit', 'important'));
      });
    });
  }

  function processLists() {
    const cfg = userConfig();
    deepQueryAll('now-list').forEach((l) => {
      if (!l.shadowRoot) return;
      if (CFG.expandGroups) expandGroups(l);
      ensureStyle(l.shadowRoot, LIST_CSS + CALLER_REPLY_CSS(cfg.markCallerReplies ? markCallerReplies(l) : []));
      ensureStyle(l.shadowRoot, LIST_MAKEOVER_CSS(makeoverPalette()), MAKEOVER_ID);
      makeoverList(l);
      if (cfg.plainHighlights) plainHighlights(l);
    });
  }

  /* ---------- Lists sidebar ---------- */

  // The imported "SN: …" lists stay under My lists → Created by me; they are only marked with their
  // category (lists.js) and each category gets a heading (CSS ::before) – ServiceNow's own elements
  // are not moved or replaced. The categories follow each other because the lists' "order" does.
  const LIST_MENU_STYLE_ID = 'ext-sowcl-listmenu';
  const LIST_MENU_CSS = `
    /* heading aligned with the "Created by me" label (8px right of the nested items' row);
       the lists sit slightly right of the heading (ServiceNow: 32px) to leave room for long titles */
    li[data-sncl-head]::before {
      content: attr(data-sncl-head); display: block; padding: 12px 0 4px 8px;
      font-size: 12px; font-weight: 700; letter-spacing: .04em; text-transform: uppercase;
      color: rgb(var(--now-color_text--secondary, 82, 96, 103));
    }
    li[data-sncl-cat] .now-content-tree-leaf { margin-left: 16px !important; }
    /* the user's own lists (without "SN: ") stay directly under "Created by me", above the headings */
    #my_lists ul.now-content-tree-ul { display: flex; flex-direction: column; }
    #my_lists li[role="treeitem"]:not([data-sncl-cat]) { order: -1; }
  `;

  function processListMenu() {
    const lists = window.SNCL_LISTS || [];
    if (!lists.length) return;
    const cats = new Map(lists.map((l) => [CFG.listPrefix + l.title, l.category]));
    deepQueryAll('now-content-tree').forEach((tree) => {
      const sr = tree.shadowRoot;
      const mine = sr && sr.getElementById('my_lists'); // "Created by me"
      if (!mine) return;
      ensureStyle(sr, LIST_MENU_CSS, LIST_MENU_STYLE_ID);
      ensureStyle(sr, LIST_MENU_MAKEOVER_CSS(makeoverPalette()), MAKEOVER_ID);
      let prev = null;
      mine.querySelectorAll('li[role="treeitem"]').forEach((li) => {
        // only "SN: " lists get a category; other lists are skipped and don't break a category
        const cat = cats.get(li.getAttribute('data-tooltip')) || null;
        const head = cat && cat !== prev ? cat : null;
        if (cat) prev = cat;
        // only touch the attributes when they change (no needless DOM mutations every tick)
        if (li.getAttribute('data-sncl-cat') !== cat) cat ? li.setAttribute('data-sncl-cat', cat) : li.removeAttribute('data-sncl-cat');
        if (li.getAttribute('data-sncl-head') !== head) head ? li.setAttribute('data-sncl-head', head) : li.removeAttribute('data-sncl-head');
      });
    });
  }

  /* ---------- Assignee badge ---------- */

  const ASSIGNEE_CSS = `
    .tabset-tabs { position: relative; }
    .ext-sowcl-assignee {
      position: absolute; right: 16px; top: 50%; transform: translateY(-50%); z-index: 2;
      display: flex; align-items: center; gap: 10px; max-width: 60%;
      padding: 3px 4px 3px 12px; border-radius: 999px;
      background: rgb(var(--now-color_background--secondary, 244, 245, 245));
      border: 1px solid rgb(var(--now-color_border--secondary, 205, 211, 214));
      font-family: Lato, Arial, sans-serif; font-size: 14px; color: rgb(var(--now-color_text--primary, 16, 23, 26));
      white-space: nowrap;
    }
    .ext-sowcl-assignee .lbl { color: rgb(var(--now-color_text--secondary, 82, 95, 102)); }
    .ext-sowcl-assignee .who { font-weight: 700; overflow: hidden; text-overflow: ellipsis; }
    .ext-sowcl-assignee .grp { color: rgb(var(--now-color_text--secondary, 82, 95, 102)); overflow: hidden; text-overflow: ellipsis; }
    .ext-sowcl-assignee.-none .who { color: rgb(var(--now-color_alert--warning-3, 184, 107, 0)); }
    .ext-sowcl-assignee.-me .who { color: rgb(var(--now-color_selection--primary-2, 45, 117, 36)); }
    .ext-sowcl-assignee button {
      font: inherit; font-size: 13px; font-weight: 700; cursor: pointer; border-radius: 999px; padding: 3px 12px;
      border: 1px solid rgb(var(--now-color_selection--primary-2, 45, 117, 36));
      background: rgb(var(--now-color_selection--primary-2, 45, 117, 36)); color: #fff;
    }
    .ext-sowcl-assignee button[disabled] { opacity: .6; cursor: default; }
    /* reminder (ticket board, board.js): clock button at the start of the badge */
    .ext-sowcl-assignee button.rem {
      display: inline-flex; align-items: center; gap: 5px; margin-left: -8px; font-weight: 400;
      border-color: rgb(var(--now-color_border--secondary, 205, 211, 214)); background: transparent;
      color: rgb(var(--now-color_text--primary, 16, 23, 26));
    }
    .ext-sowcl-assignee button.rem.-set { font-weight: 700; }
    .ext-sowcl-assignee button.rem.-due { font-weight: 700; border-color: rgb(var(--now-color_alert--warning-3, 184, 107, 0));
      background: rgba(var(--now-color_alert--warning-3, 184, 107, 0), .18); }
    .ext-sowcl-assignee button[hidden] { display: none; }
    /* group picker opened by "Assign to me" */
    .ext-sowcl-groups {
      position: absolute; right: 16px; top: calc(100% + 4px); z-index: 10; min-width: 260px; max-width: 420px;
      max-height: 320px; overflow: auto; padding: 6px 0; border-radius: 8px;
      background: rgb(var(--now-color_background--primary, 255, 255, 255));
      border: 1px solid rgb(var(--now-color_border--secondary, 205, 211, 214));
      box-shadow: 0 6px 24px rgba(0, 0, 0, .25);
      font-family: Lato, Arial, sans-serif; font-size: 14px; color: rgb(var(--now-color_text--primary, 16, 23, 26));
    }
    .ext-sowcl-groups[hidden] { display: none; }
    .ext-sowcl-groups .head { padding: 4px 14px 6px; font-size: 12px; font-weight: 700; color: rgb(var(--now-color_text--secondary, 82, 95, 102)); }
    .ext-sowcl-groups .msg { padding: 6px 14px; color: rgb(var(--now-color_text--secondary, 82, 95, 102)); }
    .ext-sowcl-groups button {
      display: flex; width: 100%; gap: 8px; align-items: baseline; padding: 6px 14px; border: 0; background: none;
      font: inherit; color: inherit; text-align: left; cursor: pointer;
    }
    .ext-sowcl-groups button:hover, .ext-sowcl-groups button:focus-visible {
      background: rgb(var(--now-color_background--secondary, 244, 245, 245)); outline: none;
    }
    .ext-sowcl-groups .tag { margin-left: auto; font-size: 12px; color: rgb(var(--now-color_text--secondary, 82, 95, 102)); }
    .ext-sowcl-groups .tag.-warn { color: rgb(var(--now-color_alert--warning-3, 184, 107, 0)); }
  `;

  // A form field in its section or in one of the make-over cards
  const formField = (fsr, name) =>
    fsr.querySelector(`.sn-section-form-column > [name="${name}"], .ext-sowcl-card > .body > [name="${name}"]`);

  function renderAssignee(form, fsr) {
    const assigned = formField(fsr, 'assigned_to');
    const tabset = form.closest('now-uxf-tab-set');
    const bar = tabset && tabset.shadowRoot && tabset.shadowRoot.querySelector('.tabset-tabs');
    if (!assigned || !bar) return;
    ensureStyle(tabset.shadowRoot, ASSIGNEE_CSS);
    let badge = bar.querySelector(':scope > .ext-sowcl-assignee');
    if (!badge) {
      badge = document.createElement('div');
      badge.className = 'ext-sowcl-assignee';
      badge.innerHTML = '<button type="button" class="rem" hidden></button><span class="lbl">Assigned to</span><span class="who"></span><span class="grp"></span><button type="button" class="take">Assign to me</button>';
      badge.querySelector('button.take').addEventListener('click', () => toggleGroupPicker(form, fsr, badge));
      badge.querySelector('button.rem').addEventListener('click', async () => {
        if (!window.__snclRemind) return;
        const saved = await window.__snclRemind(form.table, form.sysId);
        if (saved) reminders.delete(form.sysId);
      });
      bar.appendChild(badge);
    }
    const group = formField(fsr, 'assignment_group');
    const me = window.NOW && window.NOW.user && window.NOW.user.userID;
    const value = assigned.value || '';
    const name = assigned.displayValue || '';
    const groupName = (group && group.displayValue) || '';
    const isMe = !!value && value === me;
    const who = badge.querySelector('.who');
    const grp = badge.querySelector('.grp');
    const btn = badge.querySelector('button.take');
    renderReminder(form, badge.querySelector('button.rem'));
    if (who.textContent !== (name || 'Unassigned')) who.textContent = name || 'Unassigned';
    const g = groupName ? `· ${groupName}` : '';
    if (grp.textContent !== g) grp.textContent = g;
    badge.classList.toggle('-none', !value);
    badge.classList.toggle('-me', isMe);
    btn.hidden = isMe || !me;
    if (!badge.__busy) btn.disabled = false;
  }

  // Reminder button (Incident, UniBe Case, ID Task; active tickets): the reminder is the ticket's
  // "Follow up" field, which the form doesn't show – read via the Table API (cached for a minute).
  // The click opens the reminder dialog of the ticket board (board.js, window.__snclRemind).
  const REMINDER_TABLES = ['incident', 'sn_customerservice_unibe_case', 'u_id_task'];
  const CLOCK_SVG = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"></circle><path d="M12 7v5l3 2"></path></svg>';
  const reminders = new Map(); // sys_id → { at, loaded, active, followUp, pending }

  function reminderInfo(table, sysId) {
    const c = reminders.get(sysId);
    if (c && (c.pending || Date.now() - c.at < 60000)) return c;
    reminders.set(sysId, { ...(c || {}), at: Date.now(), pending: true });
    fetch(`/api/now/table/${encodeURIComponent(table)}/${encodeURIComponent(sysId)}?sysparm_fields=follow_up,active,category`,
      { headers: { Accept: 'application/json', 'X-UserToken': window.g_ck } })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`read ${r.status}`))))
      .then(({ result }) => reminders.set(sysId, {
        at: Date.now(), loaded: true, active: result.active === 'true',
        followUp: Date.parse(String(result.follow_up || '').replace(' ', 'T') + 'Z') || 0, // UTC
        category: result.category || '',
      }))
      .catch(() => reminders.set(sysId, { at: Date.now(), loaded: false }));
    return c || null;
  }

  function renderReminder(form, btn) {
    const ok = btn && window.__snclRemind && window.g_ck && REMINDER_TABLES.includes(form.table) && form.sysId;
    const info = ok ? reminderInfo(form.table, form.sysId) : null;
    const show = !!(info && info.loaded && info.active);
    btn.hidden = !show;
    if (!show) return;
    const due = info.followUp && info.followUp <= Date.now();
    const when = info.followUp ? new Date(info.followUp).toLocaleString('de-CH', {
      day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }) : '';
    const text = !info.followUp ? 'Reminder' : due ? 'Reminder due' : when;
    const key = `${text}|${due}`;
    if (btn.__key === key) return;
    btn.__key = key;
    btn.innerHTML = CLOCK_SVG;
    btn.appendChild(document.createTextNode(text));
    btn.classList.toggle('-set', !!info.followUp && !due);
    btn.classList.toggle('-due', !!due);
    btn.title = info.followUp ? `Reminder ${due ? 'due since' : 'on'} ${when} – click to change or clear` : 'Put the ticket on hold until a date (reminder)';
  }

  // "Assign to me" opens a picker with the user's groups (current assignment group first), so the
  // group can be changed in the same step. The current group is listed even if the user is not a
  // member (marked). Closes on Escape or a click outside.
  let myGroups = null; // [{ id, name }] – loaded once per page

  async function loadMyGroups(headers, me) {
    if (myGroups) return myGroups;
    const q = encodeURIComponent(`user=${me}^group.active=true`);
    const r = await fetch(`/api/now/table/sys_user_grmember?sysparm_limit=500&sysparm_display_value=all&sysparm_fields=group,group.name,group.type&sysparm_query=${q}`, { headers });
    if (!r.ok) throw new Error(`groups ${r.status}`);
    // only groups of an "… Assignment Group" type (not e.g. authorization groups)
    myGroups = ((await r.json()).result || [])
      .filter((m) => /Assignment Group/i.test((m['group.type'] || {}).display_value || ''))
      .map((m) => ({ id: (m.group || {}).value, name: (m['group.name'] || {}).display_value || '' }))
      .filter((g) => g.id)
      .sort((x, y) => x.name.localeCompare(y.name));
    return myGroups;
  }

  async function toggleGroupPicker(form, fsr, badge) {
    const bar = badge.parentNode;
    let picker = bar.querySelector(':scope > .ext-sowcl-groups');
    if (picker && !picker.hidden) { picker.hidden = true; return; }
    if (!picker) {
      picker = document.createElement('div');
      picker.className = 'ext-sowcl-groups';
      picker.setAttribute('role', 'menu');
      bar.appendChild(picker);
      // close on a click outside / Escape (composedPath: the click may come from another shadow root)
      document.addEventListener('click', (ev) => {
        if (!picker.hidden && !ev.composedPath().some((n) => n === picker || n === badge)) picker.hidden = true;
      }, true);
      document.addEventListener('keydown', (ev) => { if (ev.key === 'Escape') picker.hidden = true; }, true);
    }
    picker.hidden = false;
    picker.innerHTML = '<div class="msg">Loading groups…</div>';
    const me = window.NOW && window.NOW.user && window.NOW.user.userID;
    const token = window.g_ck;
    if (!me || !token) return;
    const headers = { Accept: 'application/json', 'X-UserToken': token };
    const current = formField(fsr, 'assignment_group');
    const currentId = (current && current.value) || '';
    let groups;
    try {
      groups = await loadMyGroups(headers, me);
    } catch (e) {
      console.warn('[SN Case Layout] groups could not be read:', e);
      groups = [];
    }
    const entries = groups.map((g) => ({ ...g, member: true }));
    const cur = entries.find((g) => g.id === currentId);
    const list = currentId
      ? [cur || { id: currentId, name: (current && current.displayValue) || 'Current group', member: false },
        ...entries.filter((g) => g.id !== currentId)]
      : entries;
    picker.innerHTML = '<div class="head">Assign to me in group</div>';
    if (!list.length) picker.insertAdjacentHTML('beforeend', '<div class="msg">No groups found.</div>');
    list.forEach((g) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.setAttribute('role', 'menuitem');
      b.innerHTML = '<span class="name"></span><span class="tag"></span>';
      b.querySelector('.name').textContent = g.name;
      const tag = b.querySelector('.tag');
      if (!g.member) {
        tag.textContent = 'not a member';
        tag.classList.add('-warn');
      } else if (g.id === currentId) {
        tag.textContent = 'current';
      }
      b.addEventListener('click', () => {
        picker.hidden = true;
        assignToMe(form, badge, g.id === currentId ? null : g);
      });
      picker.appendChild(b);
    });
    const first = picker.querySelector('button');
    if (first) first.focus();
  }

  // Assign the record to the current user (and optionally to another group = { id, name }) via the
  // Table API; the workspace picks up the change through its record watcher. A group change needs a
  // work note (mandatory in ServiceNow) – it is added automatically.
  async function assignToMe(form, badge, group) {
    const btn = badge.querySelector('button.take');
    const me = window.NOW && window.NOW.user && window.NOW.user.userID;
    const token = window.g_ck;
    const table = form.table;
    const sysId = form.sysId;
    if (!me || !token || !table || !sysId) return;
    const headers = { Accept: 'application/json', 'Content-Type': 'application/json', 'X-UserToken': token };
    badge.__busy = true;
    btn.disabled = true;
    try {
      const body = group
        ? { assignment_group: group.id, assigned_to: me, work_notes: `[moved to ${group.name}]` }
        : { assigned_to: me };
      const res = await fetch(`/api/now/table/${encodeURIComponent(table)}/${encodeURIComponent(sysId)}?sysparm_fields=assigned_to`, {
        method: 'PATCH', headers, body: JSON.stringify(body),
      });
      if (!res.ok) {
        let detail = '';
        try { const err = (await res.json()).error || {}; detail = err.detail || err.message || ''; } catch (x) { /* no JSON */ }
        throw new Error(detail || `HTTP ${res.status}`);
      }
      btn.textContent = 'Assigned ✓';
      setTimeout(() => { btn.textContent = 'Assign to me'; }, 4000);
    } catch (e) {
      console.warn('[SN Case Layout] assign to me failed:', e);
      window.alert(`Could not assign the ticket to you: ${e.message}\n\nPlease use the "Assigned to" field instead.`);
    } finally {
      badge.__busy = false;
      btn.disabled = false;
    }
  }

  /* ---------- Predefined "My lists" ---------- */

  // Requests come from the popup via bridge.js (window.postMessage). Only preset ids are accepted;
  // the list definitions themselves come from lists.js, never from the message.
  const GROUPBY = /\^GROUPBY[^^]*/g;

  // ids = preset ids from lists.js; group = keep the presets' "Group by" (false: lists without grouping).
  // Lists that already exist are left alone – only their grouping and position (order) are brought
  // in line with the presets.
  async function addMyLists(ids, group) {
    const presets = (window.SNCL_LISTS || []).filter((l) => ids.includes(l.id));
    const token = window.g_ck;
    if (!token) throw new Error('ServiceNow session not ready – reload the page and try again.');
    const headers = { Accept: 'application/json', 'Content-Type': 'application/json', 'X-UserToken': token };
    const api = '/api/now/table/sys_ux_my_list';
    const q = encodeURIComponent('sys_created_by=javascript:gs.getUserName()');
    const res = await fetch(`${api}?sysparm_fields=sys_id,title,table,condition,order&sysparm_limit=500&sysparm_query=${q}`, { headers });
    if (!res.ok) throw new Error(`Could not read your lists (HTTP ${res.status}).`);
    const existing = (await res.json()).result || [];
    const results = {};
    for (const l of presets) {
      // created lists get the prefix CFG.listPrefix; lists imported before it existed count as present
      const title = CFG.listPrefix + l.title;
      const condition = group ? l.condition : l.condition.replace(GROUPBY, '');
      const found = existing.find((e) => (e.title === title || e.title === l.title) && e.table === l.table);
      if (found) {
        const wantGroup = (condition.match(GROUPBY) || []).join('');
        const hasGroup = (found.condition.match(GROUPBY) || []).join('');
        const change = {};
        if (wantGroup !== hasGroup) change.condition = found.condition.replace(GROUPBY, '') + wantGroup;
        if (Number(found.order) !== l.order) change.order = String(l.order);
        if (!Object.keys(change).length) { results[l.id] = 'exists'; continue; }
        try {
          const r = await fetch(`${api}/${found.sys_id}?sysparm_fields=sys_id`, { method: 'PATCH', headers, body: JSON.stringify(change) });
          results[l.id] = r.ok ? 'updated' : `error (update ${r.status})`;
        } catch (e) {
          results[l.id] = `error (${e.message})`;
        }
        continue;
      }
      // ServiceNow ignores the field values on insert, so: create an empty list, then set the
      // table first (the condition depends on it) and finally condition, columns and order.
      try {
        const created = await fetch(`${api}?sysparm_fields=sys_id`, { method: 'POST', headers, body: '{}' });
        if (!created.ok) throw new Error(`create ${created.status}`);
        const sysId = (await created.json()).result.sys_id;
        const patch = async (body) => {
          const r = await fetch(`${api}/${sysId}?sysparm_fields=title,table,condition`, { method: 'PATCH', headers, body: JSON.stringify(body) });
          if (!r.ok) throw new Error(`update ${r.status}`);
          return (await r.json()).result;
        };
        await patch({ title, table: l.table, active: 'true' });
        const done = await patch({ condition, columns: l.columns, order: String(l.order) });
        results[l.id] = done.table === l.table && done.condition === condition ? 'added' : 'incomplete';
      } catch (e) {
        results[l.id] = `error (${e.message})`;
      }
    }
    return results;
  }

  // Delete all of the user's own lists whose title starts with CFG.listPrefix ("SN: ")
  async function removeMyLists() {
    const token = window.g_ck;
    if (!token) throw new Error('ServiceNow session not ready – reload the page and try again.');
    const headers = { Accept: 'application/json', 'X-UserToken': token };
    const api = '/api/now/table/sys_ux_my_list';
    const q = encodeURIComponent(`sys_created_by=javascript:gs.getUserName()^titleSTARTSWITH${CFG.listPrefix}`);
    const res = await fetch(`${api}?sysparm_fields=sys_id,title&sysparm_limit=500&sysparm_query=${q}`, { headers });
    if (!res.ok) throw new Error(`Could not read your lists (HTTP ${res.status}).`);
    // STARTSWITH ignores trailing spaces and case – check the prefix exactly
    const lists = ((await res.json()).result || []).filter((l) => l.title.startsWith(CFG.listPrefix));
    let removed = 0;
    const failed = [];
    for (const l of lists) {
      const r = await fetch(`${api}/${l.sys_id}`, { method: 'DELETE', headers });
      if (r.ok) removed++; else failed.push(l.title);
    }
    return { removed, failed };
  }

  // Popup → page (via bridge.js): create or delete the predefined lists
  window.addEventListener('message', async (ev) => {
    const d = ev.data;
    if (ev.source !== window || !d || !['sncl:add-lists', 'sncl:remove-lists'].includes(d.type)) return;
    let reply;
    try {
      reply = d.type === 'sncl:add-lists'
        ? { ok: true, results: await addMyLists((d.ids || []).map(String), d.group !== false) }
        : { ok: true, ...(await removeMyLists()) };
    } catch (e) {
      reply = { ok: false, error: e.message };
    }
    window.postMessage({ type: `${d.type}:result`, nonce: d.nonce, ...reply }, location.origin);
  });

  /* ---------- Layout snapshot (development) ---------- */

  // Outline of the page's structure for styling work: element names, CSS classes and a few
  // structural attributes, through all shadow roots – no texts, field values or other content.
  // Repeated siblings with the same signature are collapsed. Saved as a text file from the popup.
  const SNAP_ATTRS = ['name', 'role', 'slot', 'type', 'data-itemid', 'aria-selected', 'aria-expanded', 'component-id', 'data-sncl-cat'];
  const SNAP_SKIP = /^(SCRIPT|STYLE|LINK|META|NOSCRIPT|TEMPLATE)$/;

  // Child elements via the DOM's own getter – ServiceNow components may define a "children"
  // property of their own (component props), which hides Element.children
  const CHILD_NODES = Object.getOwnPropertyDescriptor(Node.prototype, 'childNodes').get;
  const kids = (node) => Array.prototype.filter.call(CHILD_NODES.call(node), (n) => n.nodeType === 1);

  function layoutSnapshot() {
    const lines = [];
    const MAX = 25000;
    const anonymize = (v) => String(v).replace(/[0-9a-f]{32}/gi, '<id>').slice(0, 60);
    const sig = (el) => {
      const cls = String(el.getAttribute('class') || '').trim().split(/\s+/).filter(Boolean).slice(0, 8).join('.');
      const attrs = SNAP_ATTRS.filter((a) => el.hasAttribute(a)).map((a) => `[${a}=${anonymize(el.getAttribute(a))}]`).join('');
      const id = el.getAttribute('id');
      return `${el.tagName.toLowerCase()}${id ? `#${anonymize(id)}` : ''}${cls ? `.${cls}` : ''}${attrs}`;
    };
    const walkChildren = (children, depth) => {
      let prev = null;
      let run = 0;
      const flush = (indent) => { if (run > 2) lines.push(`${indent}… ×${run - 2} more ${prev}`); };
      for (const el of children) {
        if (lines.length > MAX) return;
        if (SNAP_SKIP.test(el.tagName) || /^ext-/.test(String(el.getAttribute('id') || ''))) continue;
        const s = sig(el);
        if (s === prev) {
          run++;
          if (run > 2) continue;
        } else {
          flush(' '.repeat(depth));
          prev = s;
          run = 1;
        }
        walk(el, depth, s);
      }
      flush(' '.repeat(depth));
    };
    const walk = (el, depth, s) => {
      const styles = el.shadowRoot ? el.shadowRoot.querySelectorAll('style').length : 0;
      lines.push(`${' '.repeat(depth)}${s}${el.shadowRoot ? ` {shadow${styles ? `, ${styles} style` : ''}}` : ''}`);
      if (/^(svg|iframe)$/i.test(el.tagName)) return;
      if (el.shadowRoot) walkChildren(kids(el.shadowRoot), depth + 2);
      walkChildren(kids(el), depth + 1);
    };
    const vars = [];
    try {
      const sheet = document.getElementById('global-theme').sheet;
      const rule = [...sheet.cssRules].find((r) => r.selectorText === ':root');
      for (const name of rule.style) vars.push(`${name}: ${rule.style.getPropertyValue(name).trim()}`);
    } catch (e) { vars.push('(theme variables not readable)'); }
    walkChildren(kids(document.body), 0);
    return [
      '# SN Case Layout – layout snapshot (structure only, no content)',
      `path: ${anonymize(location.pathname).replace(/\/params\/.*$/, '/params/…')}`,
      `viewport: ${window.innerWidth}x${window.innerHeight}`,
      `theme: ${document.documentElement.getAttribute('data-sowcl-theme') || 'servicenow'}`,
      '', '## :root variables (global-theme)', ...vars,
      '', `## DOM${lines.length > MAX ? ' (cut off)' : ''}`, ...lines,
    ].join('\n');
  }

  window.addEventListener('message', (ev) => {
    const d = ev.data;
    if (ev.source !== window || !d || d.type !== 'sncl:snapshot') return;
    let reply;
    try {
      reply = { ok: true, text: layoutSnapshot() };
    } catch (e) {
      reply = { ok: false, error: e.message };
    }
    window.postMessage({ type: 'sncl:snapshot:result', nonce: d.nonce, ...reply }, location.origin);
  });

  /* ---------- Workspace preferences ---------- */

  let prefsState = 'idle'; // idle → running → done

  const SET_PREF = 'mutation($name: String!, $value: String!) { GlideDomain_Mutation { user { ' +
    'setPreference(name: $name, value: $value) { name value } } } }';

  // Make sure the user's workspace preferences (and optionally the UI language) match the
  // recommended values. Runs once per page load; reads via the Table API and writes through
  // ServiceNow's own setPreference mutation (the same one the Preferences dialog uses).
  async function syncWorkspacePrefs() {
    if (prefsState !== 'idle') return;
    // wait until bridge.js has passed in the user's settings, so a disabled option is respected
    if (!document.documentElement.hasAttribute('data-sowcl-config')) return;
    const cfg = userConfig();
    const wanted = {
      ...(cfg.enforcePrefs ? CFG.workspacePrefs : {}),
      ...(cfg.enforceEnglish ? { 'user.language': 'en' } : {}),
    };
    if (!Object.keys(wanted).length) { prefsState = 'done'; return; }
    const token = window.g_ck;
    const userId = window.NOW && window.NOW.user && window.NOW.user.userID;
    if (!token || !userId) return; // session not ready yet – try again on the next tick
    prefsState = 'running';
    const headers = { Accept: 'application/json', 'Content-Type': 'application/json', 'X-UserToken': token };
    const api = '/api/now/table/sys_user_preference';
    const names = Object.keys(wanted);
    let changed = 0;
    try {
      const q = `user=${userId}^nameIN${names.join(',')}`;
      const res = await fetch(`${api}?sysparm_fields=sys_id,name,value&sysparm_query=${encodeURIComponent(q)}`, { headers });
      if (!res.ok) throw new Error(`read ${res.status}`);
      const rows = (await res.json()).result || [];
      for (const name of names) {
        const row = rows.find((r) => r.name === name);
        // a missing preference equals an empty value (ServiceNow default)
        if (row ? row.value === wanted[name] : wanted[name] === '') continue;
        const r = await fetch('/api/now/graphql', {
          method: 'POST',
          headers,
          body: JSON.stringify({ query: SET_PREF, variables: { name, value: wanted[name] } }),
        });
        const body = r.ok ? await r.json() : null;
        if (!body || body.errors) throw new Error(`write ${name} ${r.status}`);
        changed++;
      }
    } catch (e) {
      console.warn('[SN Case Layout] workspace preferences could not be updated:', e);
    }
    prefsState = 'done';
    if (changed) showReloadNotice();
  }

  function showReloadNotice() {
    if (document.getElementById('ext-sowcl-notice')) return;
    const n = document.createElement('div');
    n.id = 'ext-sowcl-notice';
    n.setAttribute('role', 'status');
    const P = PALETTES[currentTheme() || 'macchiato'] || PALETTES.macchiato;
    n.style.cssText = 'position:fixed;right:20px;bottom:20px;z-index:2147483647;max-width:340px;padding:12px 14px;' +
      `border-radius:10px;background:${P.mantle};color:${P.text};border:1px solid ${P.surface1};box-shadow:0 6px 24px rgba(0,0,0,.35);` +
      'font:13px/1.4 Lato,Arial,sans-serif;display:flex;gap:12px;align-items:center;';
    n.innerHTML = '<span>SN Case Layout adjusted your ServiceNow preferences (workspace settings / language). Reload the page to apply them.</span>';
    const btn = (label, primary, fn) => {
      const b = document.createElement('button');
      b.textContent = label;
      b.style.cssText = `font:inherit;cursor:pointer;border-radius:6px;padding:4px 10px;white-space:nowrap;border:1px solid ${primary ? P.mauve : P.surface1};background:${primary ? P.mauve : 'transparent'};color:${primary ? P.onAccent : P.text};`;
      b.addEventListener('click', fn);
      n.appendChild(b);
    };
    btn('Reload', true, () => location.reload());
    btn('Later', false, () => n.remove());
    document.body.appendChild(n);
  }

  /* ---------- Loop ---------- */

  function tick() {
    try {
      deepQueryAll('now-record-form-section-column-layout').forEach(processForm);
      processLists();
      processListMenu();
      syncWorkspacePrefs();
      applyTheme();
    } catch (e) {
      console.warn('[SN Case Layout]', e);
    }
  }

  setInterval(tick, CFG.interval);
  tick();
  // React immediately when the theme changes
  new MutationObserver(applyTheme).observe(document.documentElement, { attributes: true, attributeFilter: ['data-sowcl-theme'] });
})();
