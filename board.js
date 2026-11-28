/*
 * SN Case Layout (IDCI) – Ticket board
 * Shows the user's tickets (Incident, UniBe Case, ID Task) in five columns and changes them when a
 * card is dragged to another column:
 *   Backlog      unassigned, in one of my groups                  → drop: unassign
 *   To-Do        assigned to me, not answered yet                 → drop: assign to me (state "New")
 *   In Progress  assigned to me, in progress or already answered  → drop: state "In Progress"
 *   Waiting      assigned to me, on hold / awaiting               → drop: asks for state, hold reason, reply
 *   Done         assigned to me, resolved / closed (last 30 days) → drop: asks for state, code and notes
 * A click on a card shows a preview on the right; a double click (or "Open ticket") opens the ticket.
 *
 * Opened with the board icon in the workspace's navigation bar, Alt+Shift+K or from the extension popup.
 * Colours: Catppuccin (palette.js) – Macchiato with the dark theme, Latte otherwise.
 * Runs in the MAIN world and talks to ServiceNow through the Table API with the user's own session
 * (window.g_ck), exactly like content.js – the board can only see and change what the user can.
 */
(() => {
  'use strict';
  if (window.__snclBoard) return;
  window.__snclBoard = true;

  const BOARD = {
    // Ticket types: label = type bubble, color = palette colour, parents = tables the choice lists
    // may be defined on, fallback = used when ServiceNow's metadata can't be read
    tables: {
      incident: {
        label: 'Incident', color: 'red', parents: ['task'],
        fallback: {
          states: [['1', 'New'], ['2', 'In Progress'], ['3', 'On Hold'], ['6', 'Resolved'], ['7', 'Closed'], ['8', 'Canceled']],
          fields: { hold: 'hold_reason', code: 'close_code', notes: 'close_notes', reply: 'comments' },
        },
      },
      sn_customerservice_unibe_case: {
        label: 'Case', color: 'blue', parents: ['sn_customerservice_case', 'task'],
        fallback: {
          states: [['1', 'New'], ['10', 'Open'], ['18', 'Awaiting Info'], ['6', 'Resolved'], ['3', 'Closed'], ['7', 'Cancelled']],
          fields: { code: 'resolution_code', notes: 'close_notes', reply: 'comments' },
        },
      },
      u_id_task: {
        label: 'ID Task', color: 'teal', parents: ['task'],
        fallback: {
          states: [['1', 'New'], ['2', 'In Progress'], ['3', 'On Hold'], ['6', 'Resolved'], ['7', 'Closed']],
          fields: { reply: 'u_comments_html' },
        },
      },
    },
    // Fields asked for in the Waiting / Done dialog – the first one the table has is used
    fieldCandidates: {
      hold: ['hold_reason', 'u_hold_reason', 'u_on_hold_reason'],
      code: ['close_code', 'resolution_code', 'u_close_code', 'u_resolution_code'],
      notes: ['close_notes', 'u_close_notes', 'resolution_notes', 'u_resolution_notes'],
      reply: ['comments', 'u_comments_html'],
    },
    // Journal fields that count as "answered the customer" (In Progress) and are shown in the preview
    replyFields: ['comments', 'u_comments_html'],
    callerFields: ['caller_id', 'u_affected_user', 'contact'],
    doneDays: 30,
    refreshMs: 60000,
    limit: 300,
    // Same thresholds as the list highlighting in content.js
    callerReplyAge: { green: 2, yellow: 10 },
    myGroups: 'assignment_groupDYNAMICd6435e965f510100a9ad2572f2b47744', // "One of my groups"
  };

  const COLUMNS = [
    { id: 'backlog', title: 'Backlog', hint: 'Unassigned in my groups', dot: 'overlay1' },
    { id: 'todo', title: 'To-Do', hint: 'Assigned to me, not answered yet', dot: 'sky' },
    { id: 'progress', title: 'In Progress', hint: 'Answered or in progress', dot: 'blue' },
    { id: 'waiting', title: 'Waiting', hint: 'On hold / awaiting', dot: 'yellow' },
    { id: 'done', title: 'Done', hint: `Resolved or closed, last ${BOARD.doneDays} days`, dot: 'green' },
  ];

  // State categories by label (English and German labels)
  const DONE_RE = /resolv|clos|cancel|complete|gelöst|geschlossen|erledigt|abgeschlossen|storniert|abgebrochen/i;
  const WAIT_RE = /hold|await|wait|pending|warte|zurückgestellt|rückfrage/i;
  const NEW_RE = /^\s*(new|neu|draft|entwurf)\s*$/i;
  const CANCEL_RE = /cancel|storn|abgebrochen/i;
  const stateCategory = (label) => (DONE_RE.test(label) ? 'done' : WAIT_RE.test(label) ? 'waiting'
    : NEW_RE.test(label) ? 'new' : 'progress');
  // Preferred target state per category when a card is dropped
  const PREFER = { new: /^\s*(new|neu)/i, progress: /progress|work|bearbeitung/i, waiting: /hold/i, done: /resolv|gelöst/i };

  /* ---------- ServiceNow access ---------- */

  const me = () => (window.NOW && window.NOW.user && window.NOW.user.userID) || '';

  async function api(path, opts = {}) {
    if (!window.g_ck) throw new Error('ServiceNow session not ready – reload the page.');
    const headers = { Accept: 'application/json', 'X-UserToken': window.g_ck };
    if (opts.body) headers['Content-Type'] = 'application/json';
    const res = await fetch(path, { ...opts, headers });
    if (!res.ok) {
      let detail = '';
      try { const err = (await res.json()).error || {}; detail = err.detail || err.message || ''; } catch (e) { /* no JSON */ }
      const error = new Error(detail || `HTTP ${res.status}`);
      error.status = res.status;
      throw error;
    }
    return (await res.json()).result;
  }

  const dv = (f) => (f && typeof f === 'object' ? f.display_value || '' : f || '');
  const val = (f) => (f && typeof f === 'object' ? f.value || '' : f || '');
  // Date/time values come in UTC ("YYYY-MM-DD HH:mm:ss")
  const utc = (s) => Date.parse(String(s || '').replace(' ', 'T') + 'Z');

  const normChoices = (list) => (Array.isArray(list) ? list : [])
    .filter((c) => c && c.value != null && String(c.value) !== '')
    .map((c) => ({ value: String(c.value), label: String(c.label != null ? c.label : c.value) }));

  // Choices from sys_choice; the most specific table (the ticket's own before its parents) wins
  async function sysChoices(table, element) {
    const names = [table, ...BOARD.tables[table].parents];
    const q = `nameIN${names.join(',')}^element=${element}^inactive=false^language=en^ORDERBYsequence`;
    const rows = await api(`/api/now/table/sys_choice?sysparm_fields=name,value,label&sysparm_limit=200&sysparm_query=${encodeURIComponent(q)}`);
    const name = names.find((n) => rows.some((r) => r.name === n));
    return normChoices(rows.filter((r) => r.name === name));
  }

  // Per table: state choices (with category) and the fields asked for in the dialogs.
  // Source: UI metadata API → sys_choice → built-in fallback.
  const metaCache = {};
  function loadMeta(table) {
    if (!metaCache[table]) metaCache[table] = buildMeta(table).catch((e) => { delete metaCache[table]; throw e; });
    return metaCache[table];
  }

  async function buildMeta(table) {
    const cfg = BOARD.tables[table];
    let cols = null;
    try {
      const r = await api(`/api/now/ui/meta/${encodeURIComponent(table)}`);
      cols = r && r.columns;
      if (Array.isArray(cols)) cols = Object.fromEntries(cols.map((c) => [c.name || c.element, c]));
      if (!cols || typeof cols !== 'object' || !cols.state) cols = null;
    } catch (e) {
      console.warn(`[SN Case Layout] board: metadata of ${table} could not be read:`, e);
    }
    const choices = async (name) => {
      const own = cols && cols[name] ? normChoices(cols[name].choices) : [];
      if (own.length) return own;
      try { return await sysChoices(table, name); } catch (e) { return []; }
    };
    let states = await choices('state');
    if (!states.length) states = cfg.fallback.states.map(([value, label]) => ({ value, label }));
    const fields = {};
    for (const [key, candidates] of Object.entries(BOARD.fieldCandidates)) {
      const name = cols ? candidates.find((n) => cols[n]) : cfg.fallback.fields[key];
      if (!name) continue;
      const text = key === 'notes' || key === 'reply';
      fields[key] = { name, label: (cols && cols[name] && cols[name].label) || '', choices: text ? [] : await choices(name) };
    }
    return { states: states.map((s) => ({ ...s, cat: stateCategory(s.label) })), fields };
  }

  let userName = null;
  async function myUserName() {
    if (userName !== null) return userName;
    const r = await api(`/api/now/table/sys_user/${me()}?sysparm_fields=user_name`);
    userName = (r && r.user_name) || '';
    return userName;
  }

  async function fetchTable(table) {
    const id = me();
    const fields = ['sys_id', 'number', 'short_description', 'state', 'priority', 'active', 'assigned_to',
      'assignment_group', 'sys_updated_on', 'u_last_action_from_caller', ...BOARD.callerFields];
    // mine (active) · unassigned in my groups (active) · mine, closed within the last n days
    const q = [
      `active=true^assigned_to=${id}`,
      `active=true^assigned_toISEMPTY^${BOARD.myGroups}`,
      `active=false^assigned_to=${id}^sys_updated_on>=javascript:gs.daysAgoStart(${BOARD.doneDays})`,
    ].join('^NQ');
    const rows = await api(`/api/now/table/${table}?sysparm_display_value=all&sysparm_exclude_reference_link=true` +
      `&sysparm_limit=${BOARD.limit}&sysparm_fields=${fields.join(',')}&sysparm_query=${encodeURIComponent(q)}`);
    return rows.map((r) => {
      const stateLabel = dv(r.state) || val(r.state);
      const active = val(r.active) === 'true';
      return {
        table, id: val(r.sys_id), number: dv(r.number), title: dv(r.short_description),
        state: val(r.state), stateLabel, cat: active ? stateCategory(stateLabel) : 'done',
        priority: val(r.priority), priorityLabel: dv(r.priority),
        assignee: val(r.assigned_to), assigneeName: dv(r.assigned_to), group: dv(r.assignment_group),
        caller: BOARD.callerFields.map((f) => dv(r[f])).find(Boolean) || '',
        updated: utc(val(r.sys_updated_on)), callerActed: val(r.u_last_action_from_caller) === 'true',
        replied: false,
      };
    });
  }

  // New tickets assigned to me that I have already answered (comment by me) count as In Progress
  async function markReplied(tickets) {
    const ids = tickets.filter((t) => t.cat === 'new' && t.assignee === me()).map((t) => t.id);
    if (!ids.length) return;
    try {
      const un = await myUserName();
      if (!un) return;
      for (let i = 0; i < ids.length; i += 100) {
        const q = `elementIN${BOARD.replyFields.join(',')}^element_idIN${ids.slice(i, i + 100).join(',')}^sys_created_by=${un}`;
        const rows = await api(`/api/now/table/sys_journal_field?sysparm_fields=element_id&sysparm_limit=1000&sysparm_query=${encodeURIComponent(q)}`);
        const hit = new Set(rows.map((r) => r.element_id));
        tickets.forEach((t) => { if (hit.has(t.id)) t.replied = true; });
      }
    } catch (e) {
      // no read access to the journal → only the state decides
      console.warn('[SN Case Layout] board: replies could not be read:', e);
    }
  }

  // Latest customer-visible comment of a ticket (preview); null if there is none or no access
  async function lastComment(t) {
    try {
      const q = `elementIN${BOARD.replyFields.join(',')}^element_id=${t.id}^ORDERBYDESCsys_created_on`;
      const rows = await api(`/api/now/table/sys_journal_field?sysparm_fields=value,sys_created_by,sys_created_on&sysparm_limit=1&sysparm_query=${encodeURIComponent(q)}`);
      const r = rows && rows[0];
      return r ? { text: htmlToText(r.value), by: r.sys_created_by, at: utc(r.sys_created_on) } : null;
    } catch (e) {
      return null;
    }
  }

  function htmlToText(s) {
    const raw = String(s || '').replace(/\[code\]|\[\/code\]/g, '');
    if (!/<[a-z][^>]*>/i.test(raw)) return raw.trim();
    const doc = new DOMParser().parseFromString(raw, 'text/html');
    return (doc.body.textContent || '').trim();
  }

  function columnOf(t) {
    const mine = t.assignee === me();
    if (t.cat === 'done') return mine && Date.now() - t.updated <= BOARD.doneDays * 86400000 ? 'done' : null;
    if (!t.assignee) return 'backlog';
    if (!mine) return null;
    if (t.cat === 'waiting') return 'waiting';
    if (t.cat === 'progress' || t.replied) return 'progress';
    return 'todo';
  }

  /* ---------- UI ---------- */

  const PALETTES = window.SNCL_PALETTES || {};
  const boardTheme = () => {
    try {
      const c = JSON.parse(document.documentElement.getAttribute('data-sowcl-config') || '{}');
      return PALETTES[c.boardTheme] ? c.boardTheme : 'latte';
    } catch (e) {
      return 'latte';
    }
  };
  const tint = (v, pct) => `color-mix(in srgb, var(--${v}) ${pct}%, transparent)`;
  const onTint = (v, pct) => `color-mix(in srgb, var(--${v}) ${pct}%, var(--card))`;

  const CSS = `
    :host { all: initial; }
    * { box-sizing: border-box; }
    .ov {
      position: fixed; inset: 0; z-index: 2147483000; display: flex; flex-direction: column;
      background: var(--crust); color: var(--text); font: 14px/1.4 Lato, Arial, sans-serif;
    }
    .ov[hidden] { display: none; }
    header {
      display: flex; align-items: center; gap: 14px; flex-wrap: wrap; padding: 12px 20px;
      background: var(--mantle); border-bottom: 1px solid var(--surface1);
    }
    h1 { margin: 0 8px 0 0; font-size: 19px; font-weight: 700; }
    .search {
      display: flex; align-items: center; gap: 8px; padding: 0 10px; height: 34px; width: 280px;
      border: 1px solid var(--surface1); border-radius: 8px; background: var(--base); color: var(--subtext1);
    }
    .search input { border: 0; outline: 0; font: inherit; width: 100%; background: transparent; color: var(--text); }
    .search:focus-within { border-color: var(--mauve); }
    .types { display: flex; gap: 6px; }
    .status { font-size: 12px; color: var(--subtext1); }
    .status.-err { color: var(--red); font-weight: 700; }
    .spacer { flex: 1; }
    button, .btn {
      font: inherit; color: var(--text); cursor: pointer; border-radius: 8px; height: 34px; padding: 0 14px;
      background: var(--base); border: 1px solid var(--surface1); display: inline-flex; align-items: center;
      justify-content: center; gap: 6px; text-decoration: none;
    }
    button:hover, .btn:hover { border-color: var(--mauve); }
    button:focus-visible, .btn:focus-visible, .card:focus-visible, select:focus-visible, textarea:focus-visible {
      outline: 2px solid var(--mauve); outline-offset: 1px;
    }
    .primary { background: var(--mauve); border-color: transparent; color: var(--on-accent); font-weight: 700; }
    .primary:hover { border-color: transparent; filter: brightness(1.08); }
    button[disabled] { opacity: .6; cursor: default; }
    .bubble {
      display: inline-flex; align-items: center; gap: 5px; padding: 1px 9px 1px 7px; border-radius: 999px;
      white-space: nowrap; font-size: 11px; font-weight: 700; color: var(--text);
      background: ${tint('c', 14)}; border: 1px solid ${tint('c', 45)};
    }
    .bubble::before { content: ""; width: 7px; height: 7px; border-radius: 50%; background: var(--c); }
    button.bubble { height: auto; padding: 5px 12px 5px 10px; font-size: 12px; }
    button.bubble.-off { opacity: .45; text-decoration: line-through; }
    main { flex: 1; min-height: 0; display: flex; }
    .cols { flex: 1; min-width: 0; display: grid; grid-template-columns: repeat(5, minmax(170px, 1fr)); gap: 12px; padding: 16px 20px; overflow: auto; }
    .col {
      display: flex; flex-direction: column; min-height: 0; border-radius: 12px; padding: 12px 0 0;
      background: var(--mantle); border: 2px solid transparent;
    }
    .col.-over { border: 2px dashed var(--mauve); }
    .col > h2 { margin: 0; padding: 0 12px; font-size: 14px; font-weight: 700; display: flex; gap: 8px; align-items: center; }
    .col > h2 .dot { width: 9px; height: 9px; border-radius: 50%; background: var(--dot); }
    .col > h2 .count {
      margin-left: auto; font-size: 12px; padding: 0 8px; border-radius: 999px; background: var(--surface0); color: var(--subtext1);
    }
    .col > .hint { padding: 2px 12px 8px; font-size: 12px; color: var(--subtext1); }
    .cards { flex: 1; overflow-y: auto; padding: 0 8px 8px; display: flex; flex-direction: column; gap: 8px; }
    .empty { padding: 12px 4px; font-size: 12px; text-align: center; color: var(--subtext0); }
    .card {
      position: relative; display: flex; flex-direction: column; gap: 5px; text-decoration: none; color: var(--text);
      cursor: grab; padding: 10px 12px 10px 14px; border-radius: 10px; overflow: hidden;
      background: var(--card); border: 1px solid var(--surface1); box-shadow: var(--shadow);
    }
    .card:hover { border-color: var(--overlay0); }
    .card.-selected { border: 2px solid var(--mauve); padding: 9px 11px 9px 13px; }
    .card.-done { opacity: .78; }
    .card.-dragging { opacity: .4; }
    .card.-saving { opacity: .55; pointer-events: none; }
    .card.-caller { background: ${onTint('green', 14)}; }
    .card .bar { position: absolute; left: 0; top: 0; bottom: 0; width: 4px; background: var(--bar); }
    .card .top { display: flex; align-items: center; gap: 6px; }
    .num { font-size: 12px; font-weight: 700; color: var(--subtext1); }
    .prio { margin-left: auto; font-size: 11px; font-weight: 700; padding: 0 6px; border-radius: 4px; background: var(--surface0); color: var(--subtext1); }
    .prio.p1 { background: var(--red); color: var(--on-accent); }
    .prio.p2 { background: ${tint('peach', 30)}; color: var(--text); }
    .prio.p3 { background: ${tint('yellow', 30)}; color: var(--text); }
    .card .title { font-weight: 700; line-height: 1.35; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden; word-break: break-word; }
    .card .meta, .card .foot { font-size: 12px; color: var(--subtext1); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .card .foot { display: flex; gap: 8px; justify-content: space-between; }
    .card .foot .id { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
    .card .foot .id .num { font-size: inherit; }
    .card .foot .age { flex: none; }
    aside {
      width: 360px; flex: none; display: flex; flex-direction: column; gap: 14px; padding: 18px 20px; overflow-y: auto;
      background: var(--mantle); border-left: 1px solid var(--surface1);
    }
    aside[hidden] { display: none; }
    aside .head { display: flex; align-items: center; gap: 8px; }
    aside .head .x { margin-left: auto; width: 32px; padding: 0; }
    aside h3 { margin: 0; font-size: 18px; line-height: 1.3; word-break: break-word; }
    aside dl { margin: 0; display: grid; grid-template-columns: 100px minmax(0, 1fr); gap: 6px 10px; font-size: 13px; }
    aside dt { color: var(--subtext1); }
    aside dd { margin: 0; word-break: break-word; }
    .comment { display: flex; flex-direction: column; gap: 6px; padding: 12px; border-radius: 10px; background: var(--base); border: 1px solid var(--surface1); }
    .comment.-caller { background: ${tint('green', 14)}; border-color: ${tint('green', 45)}; }
    .comment .by { font-size: 12px; font-weight: 700; color: var(--subtext1); }
    .comment .txt { font-size: 13px; line-height: 1.45; white-space: pre-wrap; word-break: break-word; max-height: 260px; overflow-y: auto; }
    aside .actions { margin-top: auto; display: flex; gap: 8px; }
    aside .actions .primary { flex: 1; height: 40px; }
    aside .actions .btn { height: 40px; }
    .toast {
      position: absolute; left: 50%; bottom: 24px; transform: translateX(-50%); max-width: 600px;
      display: flex; align-items: center; gap: 10px; padding: 10px 16px; border-radius: 10px;
      background: var(--text); color: var(--base); box-shadow: 0 6px 24px rgba(0, 0, 0, .35);
    }
    .toast svg { flex: none; color: var(--green-strong); }
    .toast.-err { background: var(--red); color: var(--on-accent); }
    .toast.-err svg { display: none; }
    .toast[hidden], .modal[hidden] { display: none; }
    .modal { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; background: var(--backdrop); }
    .modal form {
      width: 460px; max-width: calc(100vw - 32px); max-height: calc(100vh - 32px); overflow-y: auto;
      display: flex; flex-direction: column; gap: 14px; padding: 20px 22px; border-radius: 12px;
      background: var(--base); border: 1px solid var(--surface1); box-shadow: 0 12px 40px rgba(0, 0, 0, .35);
    }
    .modal .kicker { font-size: 12px; font-weight: 700; color: var(--subtext1); }
    .modal h3 { margin: 0; font-size: 18px; }
    .modal .sub { display: flex; align-items: center; gap: 8px; font-size: 13px; color: var(--subtext1); }
    .modal label { display: flex; flex-direction: column; gap: 5px; font-size: 13px; font-weight: 700; }
    .modal .req { color: var(--red); }
    .modal .opt { font-weight: 400; color: var(--subtext1); }
    .modal select, .modal textarea {
      font: 400 14px Lato, Arial, sans-serif; color: var(--text); background: var(--mantle);
      border: 1px solid var(--surface1); border-radius: 8px;
    }
    .modal select { height: 36px; padding: 0 8px; }
    .modal textarea { min-height: 84px; padding: 8px; resize: vertical; }
    .modal .-invalid { border-color: var(--red); }
    .modal .err { font-size: 12px; font-weight: 700; color: var(--red); }
    .modal .err:empty { display: none; }
    .modal .actions { display: flex; gap: 8px; margin-top: 4px; }
    .modal .actions .open { margin-right: auto; }
    .modal .actions button { height: 38px; }
  `;

  const S = {
    root: null, // shadow root of the overlay
    tickets: [],
    hiddenTypes: new Set(readHiddenTypes()),
    search: '',
    selected: null,
    loading: false,
    timer: null,
    dragId: null,
    busy: false,
    theme: '',
  };

  function readHiddenTypes() {
    try { return JSON.parse(localStorage.getItem('sncl.board.hiddenTypes') || '[]'); } catch (e) { return []; }
  }
  function saveHiddenTypes() {
    try { localStorage.setItem('sncl.board.hiddenTypes', JSON.stringify([...S.hiddenTypes])); } catch (e) { /* ignore */ }
  }

  const el = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  };

  const bubble = (table, tag = 'span') => {
    const cfg = BOARD.tables[table];
    const b = el(tag, 'bubble', cfg.label);
    b.style.setProperty('--c', `var(--${cfg.color})`);
    return b;
  };

  const SEARCH_ICON = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="7"></circle><path d="M20 20l-3.5-3.5"></path></svg>';
  const CLOSE_ICON = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"></path></svg>';
  const CHECK_ICON = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12l5 5 9-10"></path></svg>';

  function ago(ms) {
    if (!Number.isFinite(ms)) return '';
    const min = Math.max(0, Math.round((Date.now() - ms) / 60000));
    if (min < 60) return `${min} min ago`;
    const h = Math.round(min / 60);
    if (h < 24) return `${h} h ago`;
    const d = Math.round(h / 24);
    return `${d} ${d === 1 ? 'day' : 'days'} ago`;
  }

  const waitColor = (ms) => {
    const days = Math.floor((Date.now() - ms) / 86400000);
    return days <= BOARD.callerReplyAge.green ? 'var(--green)' : days <= BOARD.callerReplyAge.yellow ? 'var(--yellow)' : 'var(--red)';
  };

  // Palette colours as CSS variables on the overlay (switches with the extension's theme)
  function applyPalette() {
    const name = boardTheme();
    if (!S.root || S.theme === name) return;
    S.theme = name;
    const P = PALETTES[name];
    const ov = S.root.querySelector('.ov');
    Object.entries(P).forEach(([k, v]) => { if (typeof v === 'string') ov.style.setProperty(`--${k}`, v); });
    ov.style.setProperty('--on-accent', P.onAccent);
    ov.style.setProperty('--card', P.dark ? P.surface0 : P.base);
    ov.style.setProperty('--shadow', P.dark ? '0 1px 2px rgba(0,0,0,.3)' : '0 1px 2px rgba(76,79,105,.12)');
    ov.style.setProperty('--backdrop', P.dark ? 'rgba(17,18,27,.7)' : 'rgba(76,79,105,.45)');
    ov.style.setProperty('--green-strong', P.dark ? PALETTES.latte.green : PALETTES.macchiato.green);
    ov.style.colorScheme = P.dark ? 'dark' : 'light';
  }

  function build() {
    const host = document.createElement('div');
    host.id = 'ext-sncl-board';
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = `<style>${CSS}</style>
      <div class="ov" role="dialog" aria-modal="true" aria-label="Ticket board" hidden>
        <header>
          <h1>Ticket board</h1>
          <label class="search">${SEARCH_ICON}<input type="search" placeholder="Filter: number, title, caller, group" aria-label="Filter tickets"></label>
          <div class="types" aria-label="Ticket types"></div>
          <span class="status" aria-live="polite"></span>
          <span class="spacer"></span>
          <button type="button" class="refresh">Refresh</button>
          <button type="button" class="close" title="Close (Esc)">Close</button>
        </header>
        <main>
          <div class="cols"></div>
          <aside aria-label="Ticket preview" hidden></aside>
        </main>
        <div class="toast" role="status" hidden></div>
        <div class="modal" hidden></div>
      </div>`;
    const types = root.querySelector('.types');
    Object.keys(BOARD.tables).forEach((table) => {
      const b = bubble(table, 'button');
      b.type = 'button';
      const sync = () => {
        b.classList.toggle('-off', S.hiddenTypes.has(table));
        b.setAttribute('aria-pressed', String(!S.hiddenTypes.has(table)));
      };
      sync();
      b.addEventListener('click', () => {
        if (S.hiddenTypes.has(table)) S.hiddenTypes.delete(table); else S.hiddenTypes.add(table);
        sync();
        saveHiddenTypes();
        render();
      });
      types.appendChild(b);
    });
    root.querySelector('.search input').addEventListener('input', (e) => { S.search = e.target.value.trim().toLowerCase(); render(); });
    root.querySelector('.refresh').addEventListener('click', () => load());
    root.querySelector('.close').addEventListener('click', close);

    const cols = root.querySelector('.cols');
    COLUMNS.forEach((c) => {
      const sec = el('section', 'col');
      sec.dataset.col = c.id;
      const h = el('h2');
      const dot = el('span', 'dot');
      dot.style.setProperty('--dot', `var(--${c.dot})`);
      h.append(dot, el('span', null, c.title), el('span', 'count'));
      sec.append(h, el('div', 'hint', c.hint), el('div', 'cards'));
      sec.addEventListener('dragover', (e) => {
        if (!S.dragId) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
        sec.classList.add('-over');
      });
      sec.addEventListener('dragleave', (e) => { if (!sec.contains(e.relatedTarget)) sec.classList.remove('-over'); });
      sec.addEventListener('drop', (e) => {
        e.preventDefault();
        sec.classList.remove('-over');
        const t = S.tickets.find((x) => x.id === S.dragId);
        S.dragId = null;
        if (t) move(t, c.id);
      });
      cols.appendChild(sec);
    });
    document.body.appendChild(host);
    S.root = root;
    applyPalette();
  }

  function visible(t) {
    if (S.hiddenTypes.has(t.table)) return false;
    if (!S.search) return true;
    return [t.number, t.title, t.caller, t.group].some((s) => String(s || '').toLowerCase().includes(S.search));
  }

  function render() {
    if (!S.root) return;
    const by = Object.fromEntries(COLUMNS.map((c) => [c.id, []]));
    S.tickets.forEach((t) => { const c = columnOf(t); if (c && visible(t)) by[c].push(t); });
    const prio = (t) => Number(t.priority) || 9;
    COLUMNS.forEach((c) => {
      const list = by[c.id].sort(c.id === 'done' ? (a, b) => b.updated - a.updated : (a, b) => prio(a) - prio(b) || a.updated - b.updated);
      const sec = S.root.querySelector(`.col[data-col="${c.id}"]`);
      sec.querySelector('.count').textContent = String(list.length);
      const box = sec.querySelector('.cards');
      box.textContent = '';
      if (!list.length) box.appendChild(el('div', 'empty', S.loading && !S.tickets.length ? 'Loading…' : 'No tickets'));
      list.forEach((t) => box.appendChild(card(t)));
    });
    // keep the preview in sync (or close it when the ticket is gone)
    const sel = S.selected && S.tickets.find((t) => t.id === S.selected);
    if (S.selected && !sel) select(null);
    else if (sel) renderPreview(sel, false);
  }

  const recordUrl = (t) => `/now/sow/record/${t.table}/${t.id}`;

  function card(t) {
    const a = el('a', 'card');
    a.href = recordUrl(t);
    a.draggable = true;
    a.dataset.id = t.id;
    a.classList.toggle('-selected', t.id === S.selected);
    a.classList.toggle('-done', t.cat === 'done');
    if (t.cat !== 'done' && t.callerActed) {
      a.classList.add('-caller');
      const bar = el('span', 'bar');
      bar.style.setProperty('--bar', waitColor(t.updated));
      bar.title = 'The caller acted last';
      a.appendChild(bar);
    }
    const top = el('div', 'top');
    top.appendChild(bubble(t.table));
    if (t.priority) {
      const p = el('span', `prio p${t.priority}`, `P${t.priority}`);
      p.title = t.priorityLabel;
      top.appendChild(p);
    }
    const meta = el('div', 'meta', [t.caller, t.group].filter(Boolean).join(' · '));
    meta.title = meta.textContent;
    const foot = el('div', 'foot');
    const id = el('span', 'id');
    id.append(el('span', 'num', t.number), document.createTextNode(` · ${t.stateLabel}`));
    id.title = `${t.number} · ${t.stateLabel}`;
    foot.append(id, el('span', 'age', ago(t.updated)));
    a.append(top, el('div', 'title', t.title || '(no short description)'), meta, foot);
    a.addEventListener('dragstart', (e) => {
      S.dragId = t.id;
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', t.number);
      a.classList.add('-dragging');
    });
    a.addEventListener('dragend', () => {
      a.classList.remove('-dragging');
      S.dragId = null;
      S.root.querySelectorAll('.col.-over').forEach((c) => c.classList.remove('-over'));
    });
    // click: preview · double click: open · Ctrl/Cmd/middle click: new tab (browser default)
    a.addEventListener('click', (e) => {
      if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
      e.preventDefault();
      select(t.id === S.selected ? null : t.id);
    });
    a.addEventListener('dblclick', (e) => { e.preventDefault(); openTicket(t); });
    return a;
  }

  function select(id) {
    S.selected = id;
    S.root.querySelectorAll('.card').forEach((c) => c.classList.toggle('-selected', c.dataset.id === id));
    const t = id && S.tickets.find((x) => x.id === id);
    if (t) renderPreview(t, true);
    else S.root.querySelector('aside').hidden = true;
  }

  // Preview on the right; the latest comment is loaded when a ticket is selected (fresh = true)
  function renderPreview(t, fresh) {
    const aside = S.root.querySelector('aside');
    if (!fresh && aside.__id === t.id && aside.__sig === previewSig(t)) return;
    const comment = aside.__id === t.id && !fresh ? aside.__comment : undefined;
    aside.__id = t.id;
    aside.__sig = previewSig(t);
    aside.textContent = '';
    aside.hidden = false;
    const head = el('div', 'head');
    const x = el('button', 'x');
    x.type = 'button';
    x.innerHTML = CLOSE_ICON;
    x.setAttribute('aria-label', 'Close preview');
    x.addEventListener('click', () => select(null));
    head.append(bubble(t.table), el('span', 'num', t.number), x);
    const dl = el('dl');
    [['Caller', t.caller], ['Group', t.group], ['Assigned to', t.assigneeName || 'Unassigned'], ['State', t.stateLabel],
      ['Priority', t.priorityLabel], ['Updated', ago(t.updated)]].forEach(([k, v]) => {
      if (!v) return;
      dl.append(el('dt', null, k), el('dd', null, v));
    });
    const box = el('div', 'comment');
    box.append(el('span', 'by', 'Loading the latest comment…'));
    const actions = el('div', 'actions');
    const openBtn = el('button', 'primary', 'Open ticket');
    openBtn.type = 'button';
    openBtn.addEventListener('click', () => openTicket(t));
    const tab = el('a', 'btn', 'New tab');
    tab.href = recordUrl(t);
    tab.target = '_blank';
    tab.rel = 'noopener';
    actions.append(openBtn, tab);
    aside.append(head, el('h3', null, t.title || '(no short description)'), dl, box, actions);

    const show = (c) => {
      aside.__comment = c;
      box.textContent = '';
      if (!c) { box.remove(); return; }
      box.classList.toggle('-caller', t.callerActed);
      box.append(el('span', 'by', `${t.callerActed ? 'Last reply from caller' : 'Latest comment'} · ${c.by} · ${ago(c.at)}`),
        el('div', 'txt', c.text || '–'));
    };
    if (comment !== undefined) show(comment);
    else lastComment(t).then((c) => { if (aside.__id === t.id) show(c); });
  }

  const previewSig = (t) => [t.state, t.assignee, t.updated, t.callerActed].join('|');

  function openTicket(t) {
    close();
    location.assign(recordUrl(t));
  }

  function status(text, err) {
    const s = S.root && S.root.querySelector('.status');
    if (!s) return;
    s.textContent = text;
    s.classList.toggle('-err', !!err);
  }

  function toast(text, err) {
    const t = S.root && S.root.querySelector('.toast');
    if (!t) return;
    t.innerHTML = CHECK_ICON;
    t.appendChild(el('span', null, text));
    t.classList.toggle('-err', !!err);
    t.hidden = false;
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => { t.hidden = true; }, err ? 8000 : 4000);
  }

  async function load() {
    if (S.loading || !S.root) return;
    if (!me() || !window.g_ck) { status('ServiceNow session not ready – reload the page.', true); return; }
    S.loading = true;
    status('Loading…');
    render();
    const failed = [];
    const all = [];
    await Promise.all(Object.keys(BOARD.tables).map(async (table) => {
      try {
        all.push(...await fetchTable(table));
      } catch (e) {
        console.warn(`[SN Case Layout] board: ${table} could not be read:`, e);
        failed.push(BOARD.tables[table].label);
      }
    }));
    await markReplied(all);
    S.tickets = all;
    S.loading = false;
    const time = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    if (failed.length) status(`Could not load: ${failed.join(', ')} · ${time}`, true);
    else status(`Updated ${time}`);
    render();
  }

  /* ---------- Moving cards ---------- */

  function targetState(meta, cat) {
    const list = meta.states.filter((s) => s.cat === cat);
    return list.find((s) => PREFER[cat].test(s.label)) || list[0] || null;
  }

  async function move(t, col) {
    const from = columnOf(t);
    if (col === from || S.busy) return;
    const type = BOARD.tables[t.table].label;
    let meta;
    try {
      meta = await loadMeta(t.table);
    } catch (e) {
      toast(`Could not read the states of ${type}: ${e.message}`, true);
      return;
    }
    const patch = {};
    if (col !== 'backlog' && t.assignee !== me()) patch.assigned_to = me();
    if (col === 'backlog') {
      patch.assigned_to = '';
    } else if (col === 'todo') {
      if (t.replied && t.cat === 'new') {
        toast(`${t.number} has already been answered and stays in In Progress.`);
        return;
      }
      if (t.cat !== 'new') {
        const s = targetState(meta, 'new');
        if (!s) { toast(`${type} has no "New" state.`, true); return; }
        patch.state = s.value;
      }
    } else if (col === 'progress') {
      if (t.cat !== 'progress') {
        const s = targetState(meta, 'progress');
        if (!s) { toast(`${type} has no "In Progress" state.`, true); return; }
        patch.state = s.value;
      }
    } else {
      const extra = await askDetails(t, col, meta);
      if (!extra) return; // cancelled
      Object.assign(patch, extra);
    }
    await save(t, patch, COLUMNS.find((c) => c.id === col).title);
  }

  async function save(t, patch, colTitle) {
    S.busy = true;
    const cardEl = S.root.querySelector(`.card[data-id="${t.id}"]`);
    if (cardEl) cardEl.classList.add('-saving');
    try {
      const r = await api(`/api/now/table/${t.table}/${t.id}?sysparm_fields=state,assigned_to`, {
        method: 'PATCH', body: JSON.stringify(patch),
      });
      // business rules may silently refuse a change
      if (patch.state && r && val(r.state) && val(r.state) !== patch.state) {
        toast(`ServiceNow did not change the state of ${t.number}. Open the ticket to see why.`, true);
      } else {
        toast(`${t.number} moved to ${colTitle}.`);
      }
    } catch (e) {
      console.warn('[SN Case Layout] board: update failed:', e);
      toast(`Could not update ${t.number}: ${e.message}`, true);
    } finally {
      S.busy = false;
      await load();
    }
  }

  // Dialog for Waiting / Done: target state and the fields ServiceNow asks for on the form (hold
  // reason; resolution code and notes) plus an optional reply to the customer (Waiting).
  // Resolves to the fields to patch, or null when cancelled.
  function askDetails(t, col, meta) {
    const states = meta.states.filter((s) => s.cat === col);
    if (!states.length) {
      toast(`${BOARD.tables[t.table].label} has no matching state for ${col === 'done' ? 'Done' : 'Waiting'}.`, true);
      return Promise.resolve(null);
    }
    const preferred = targetState(meta, col);
    const LABELS = { hold: 'On hold reason', code: 'Resolution code', notes: 'Resolution notes', reply: 'Reply to customer' };
    const keys = col === 'waiting' ? ['hold', 'reply'] : ['code', 'notes'];
    const fields = keys.map((k) => meta.fields[k] && { key: k, ...meta.fields[k] }).filter(Boolean)
      .filter((f) => f.key === 'notes' || f.key === 'reply' || f.choices.length);

    return new Promise((resolve) => {
      const modal = S.root.querySelector('.modal');
      modal.textContent = '';
      const form = el('form');
      form.noValidate = true;
      const sub = el('div', 'sub');
      sub.append(bubble(t.table), el('span', null, `${t.number} – ${t.title}`));
      form.append(el('div', 'kicker', `Dropped on: ${col === 'done' ? 'Done' : 'Waiting'}`),
        el('h3', null, col === 'done' ? 'Resolve ticket' : 'Put ticket on hold'), sub);

      const inputs = {};
      const addField = (key, label, control, required) => {
        const l = el('label');
        const span = el('span', null, label);
        span.appendChild(required ? el('span', 'req', ' *') : el('span', 'opt', ' (optional)'));
        l.append(span, control);
        form.appendChild(l);
        inputs[key] = control;
      };
      const select = (choices, selected, withNone) => {
        const s = el('select');
        if (withNone) s.appendChild(new Option('-- None --', ''));
        choices.forEach((c) => s.appendChild(new Option(c.label, c.value, false, c.value === selected)));
        return s;
      };
      addField('state', 'State', select(states, preferred && preferred.value), true);
      fields.forEach((f) => {
        const text = f.key === 'notes' || f.key === 'reply';
        addField(f.key, f.key === 'reply' ? LABELS.reply : f.label || LABELS[f.key], text ? el('textarea') : select(f.choices, '', true), f.key !== 'reply');
      });
      // codes / notes are only needed when resolving or closing, not when cancelling
      const needed = () => col === 'waiting' ||
        !CANCEL_RE.test((states.find((s) => s.value === inputs.state.value) || {}).label || '');
      const err = el('div', 'err');
      const actions = el('div', 'actions');
      const openBtn = el('button', 'open', 'Open ticket');
      openBtn.type = 'button';
      const cancel = el('button', null, 'Cancel');
      cancel.type = 'button';
      const ok = el('button', 'primary', col === 'done' ? 'Resolve' : 'Put on hold');
      ok.type = 'submit';
      actions.append(openBtn, cancel, ok);
      form.append(err, actions);
      modal.appendChild(form);
      modal.hidden = false;

      const finish = (result) => {
        modal.hidden = true;
        modal.textContent = '';
        document.removeEventListener('keydown', onKey, true);
        resolve(result);
      };
      const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); finish(null); } };
      document.addEventListener('keydown', onKey, true);
      cancel.addEventListener('click', () => finish(null));
      openBtn.addEventListener('click', () => { finish(null); openTicket(t); });
      modal.addEventListener('mousedown', (e) => { if (e.target === modal) finish(null); });
      form.addEventListener('submit', (e) => {
        e.preventDefault();
        const out = { state: inputs.state.value };
        const missing = [];
        fields.forEach((f) => {
          const control = inputs[f.key];
          const v = control.value.trim();
          const required = f.key !== 'reply' && needed();
          control.classList.toggle('-invalid', required && !v);
          if (v) out[f.name] = v;
          else if (required) missing.push(f.label || LABELS[f.key]);
        });
        if (missing.length) { err.textContent = `Please fill in: ${missing.join(', ')}`; return; }
        finish(out);
      });
      const first = form.querySelector('select, textarea');
      if (first) first.focus();
    });
  }

  /* ---------- Open / close ---------- */

  function open() {
    if (!S.root) build();
    applyPalette();
    S.root.querySelector('.ov').hidden = false;
    load();
    clearInterval(S.timer);
    // refresh while open – not while a dialog is open or a card is being moved
    S.timer = setInterval(() => {
      if (document.visibilityState === 'visible' && !S.dragId && !S.busy && S.root.querySelector('.modal').hidden) load();
    }, BOARD.refreshMs);
    S.root.querySelector('.search input').focus();
    syncNavButton();
  }

  function close() {
    clearInterval(S.timer);
    if (S.root) S.root.querySelector('.ov').hidden = true;
    syncNavButton();
  }

  const isOpen = () => !!S.root && !S.root.querySelector('.ov').hidden;
  const toggle = () => (isOpen() ? close() : open());

  document.addEventListener('keydown', (e) => {
    if (e.altKey && e.shiftKey && e.code === 'KeyK') { e.preventDefault(); toggle(); return; }
    if (e.key === 'Escape' && isOpen() && S.root.querySelector('.modal').hidden) close();
  }, true);

  // Popup → page (via bridge.js)
  window.addEventListener('message', (ev) => {
    const d = ev.data;
    if (ev.source !== window || !d || d.type !== 'sncl:open-board') return;
    open();
    window.postMessage({ type: 'sncl:open-board:result', nonce: d.nonce, ok: true }, location.origin);
  });

  /* ---------- Button in the left navigation bar ---------- */

  // The workspace's navigation bar on the left is a ServiceNow component that keeps re-rendering, so
  // the button is not inserted into it: it is placed (position: fixed) right below the bar's first
  // group of icons, in the same size and with the bar's colours. Setting "Board button in the
  // navigation bar" in the popup. Without a recognisable bar there is no button (Alt+Shift+K and the
  // popup still work).
  const NAV_BTN_ID = 'ext-sncl-board-nav';
  const BOARD_ICON = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="4.5" height="16" rx="1.5"></rect><rect x="9.75" y="4" width="4.5" height="10" rx="1.5"></rect><rect x="16.5" y="4" width="4.5" height="13" rx="1.5"></rect></svg>';
  const v = (name, fb) => `rgb(var(--now-canvas-toolbar-button--${name}, ${fb}))`;
  const NAV_CSS = `
    #${NAV_BTN_ID} {
      position: fixed; z-index: 2147482000; display: flex; align-items: center; justify-content: center;
      padding: 0; margin: 0; border: 0; border-radius: 50%; cursor: pointer; background: transparent;
      color: ${v('color', '255, 255, 255')};
    }
    #${NAV_BTN_ID}:hover { background: ${v('background-color--hover', '60, 70, 80')}; color: ${v('color--focus', '255, 255, 255')}; }
    #${NAV_BTN_ID}:focus-visible { outline: 2px solid ${v('border-color--active', '255, 255, 255')}; outline-offset: 1px; }
    #${NAV_BTN_ID}.-active { background: ${v('background-color--active', '80, 90, 100')}; color: ${v('color--focus', '255, 255, 255')}; }
  `;

  function deepQueryAll(selector, root = document, out = []) {
    root.querySelectorAll(selector).forEach((e) => out.push(e));
    root.querySelectorAll('*').forEach((e) => { if (e.shadowRoot) deepQueryAll(selector, e.shadowRoot, out); });
    return out;
  }

  // Icons of the navigation bar: small buttons at the very left, below the header
  let navRoot = null;
  function navButtons() {
    const pick = (root) => deepQueryAll('button, a[href], [role="button"]', root).filter((b) => {
      if (b.id === NAV_BTN_ID) return false;
      const r = b.getBoundingClientRect();
      return r.width >= 24 && r.width <= 72 && r.height >= 24 && r.height <= 72 && r.left < 40 && r.right <= 90 && r.top > 40;
    });
    if (navRoot && (navRoot === document || navRoot.isConnected)) {
      const list = pick(navRoot);
      if (list.length >= 2) return list;
    }
    navRoot = null;
    const bars = deepQueryAll('sn-canvas-toolbar');
    for (const root of [...bars.map((b) => b.shadowRoot || b), document]) {
      const list = pick(root);
      if (list.length >= 2) { navRoot = root; return list; }
    }
    return [];
  }

  // Slot below the first group of icons (icons further down, e.g. at the bottom of the bar, are ignored)
  function navSlot() {
    const rects = navButtons().map((b) => b.getBoundingClientRect()).sort((a, b) => a.top - b.top);
    if (rects.length < 2) return null;
    let last = rects[0];
    let gap = 8;
    for (let i = 1; i < rects.length; i++) {
      const g = rects[i].top - last.bottom;
      if (g > last.height * 2) break;
      if (g >= 0) gap = g;
      last = rects[i];
    }
    const top = last.bottom + gap;
    if (top + last.height > window.innerHeight) return null;
    return { left: last.left, top, width: last.width, height: last.height, barRight: Math.max(...rects.map((r) => r.right)) };
  }

  function syncNavButton() {
    let b = document.getElementById(NAV_BTN_ID);
    const slot = boardButtonEnabled() && document.body && !location.pathname.startsWith('/now/nav/ui/classic/') ? navSlot() : null;
    if (!slot) {
      if (b) b.remove();
      setBoardLeft(0);
      return;
    }
    if (!document.getElementById(`${NAV_BTN_ID}-style`)) {
      const st = document.createElement('style');
      st.id = `${NAV_BTN_ID}-style`;
      st.textContent = NAV_CSS;
      document.head.appendChild(st);
    }
    if (!b) {
      b = document.createElement('button');
      b.id = NAV_BTN_ID;
      b.type = 'button';
      b.innerHTML = BOARD_ICON;
      b.title = 'Ticket board (Alt+Shift+K)';
      b.setAttribute('aria-label', 'Ticket board');
      b.addEventListener('click', toggle);
      document.body.appendChild(b);
    }
    const pos = `left:${Math.round(slot.left)}px;top:${Math.round(slot.top)}px;width:${Math.round(slot.width)}px;height:${Math.round(slot.height)}px;`;
    if (b.__pos !== pos) { b.__pos = pos; b.style.cssText = pos; }
    b.classList.toggle('-active', isOpen());
    b.setAttribute('aria-pressed', String(isOpen()));
    // the open board starts right of the navigation bar, so the bar (and this button) stay usable
    setBoardLeft(Math.ceil(slot.barRight));
  }

  function setBoardLeft(px) {
    const ov = S.root && S.root.querySelector('.ov');
    if (ov && ov.__left !== px) { ov.__left = px; ov.style.left = `${px}px`; }
  }

  function boardButtonEnabled() {
    try {
      const c = JSON.parse(document.documentElement.getAttribute('data-sowcl-config') || '{}');
      return c.boardButton !== false;
    } catch (e) {
      return true;
    }
  }

  setInterval(() => { syncNavButton(); if (isOpen()) applyPalette(); }, 1000);
  window.addEventListener('resize', syncNavButton);
  syncNavButton();
})();
