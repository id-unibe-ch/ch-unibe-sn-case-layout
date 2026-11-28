/*
 * SN Case Layout (IDCI) – Kanban board
 * Shows the user's tickets (Incident, UniBe Case, ID Task) in five columns and changes them when a
 * card is moved to another column:
 *   Backlog      unassigned, in one of my groups                  → drop: unassign
 *   To-Do        assigned to me, not answered yet                 → drop: assign to me (state "New")
 *   In Progress  assigned to me, in progress or already answered  → drop: state "In Progress"
 *   Waiting      assigned to me, on hold / awaiting               → drop: asks for state / hold reason
 *   Done         assigned to me, resolved / closed (last 30 days) → drop: asks for state, code and notes
 *
 * Opened with the "Board" button (bottom right), Alt+Shift+K or from the extension popup.
 * Runs in the MAIN world and talks to ServiceNow through the Table API with the user's own session
 * (window.g_ck), exactly like content.js – the board can only see and change what the user can.
 */
(() => {
  'use strict';
  if (window.__snclBoard) return;
  window.__snclBoard = true;

  const BOARD = {
    // Ticket types: label/short = type bubble, parents = tables the choice lists may be defined on.
    // "fallback" = state choices used when ServiceNow's metadata can't be read.
    tables: {
      incident: {
        label: 'Incident', short: 'Incident', color: '220, 38, 38', parents: ['task'],
        fallback: {
          states: [['1', 'New'], ['2', 'In Progress'], ['3', 'On Hold'], ['6', 'Resolved'], ['7', 'Closed'], ['8', 'Canceled']],
          fields: { hold: 'hold_reason', code: 'close_code', notes: 'close_notes' },
        },
      },
      sn_customerservice_unibe_case: {
        label: 'UniBe Case', short: 'Case', color: '37, 99, 235', parents: ['sn_customerservice_case', 'task'],
        fallback: {
          states: [['1', 'New'], ['10', 'Open'], ['18', 'Awaiting Info'], ['6', 'Resolved'], ['3', 'Closed'], ['7', 'Cancelled']],
          fields: { code: 'resolution_code', notes: 'close_notes' },
        },
      },
      u_id_task: {
        label: 'ID Task', short: 'ID Task', color: '147, 51, 234', parents: ['task'],
        fallback: {
          states: [['1', 'New'], ['2', 'In Progress'], ['3', 'On Hold'], ['6', 'Resolved'], ['7', 'Closed']],
          fields: {},
        },
      },
    },
    // Fields asked for in the Waiting / Done dialog – the first one the table has is used
    fieldCandidates: {
      hold: ['hold_reason', 'u_hold_reason', 'u_on_hold_reason'],
      code: ['close_code', 'resolution_code', 'u_close_code', 'u_resolution_code'],
      notes: ['close_notes', 'u_close_notes', 'resolution_notes', 'u_resolution_notes'],
    },
    // Journal fields that count as "answered the customer" (In Progress)
    replyFields: ['comments', 'u_comments_html'],
    callerFields: ['caller_id', 'u_affected_user', 'contact'],
    doneDays: 30,
    refreshMs: 60000,
    limit: 300,
    // Same colours and thresholds as the list highlighting in content.js
    callerReplyAge: { green: 2, yellow: 10 },
    myGroups: 'assignment_groupDYNAMICd6435e965f510100a9ad2572f2b47744', // "One of my groups"
  };

  const COLUMNS = [
    { id: 'backlog', title: 'Backlog', hint: 'Unassigned in my groups' },
    { id: 'todo', title: 'To-Do', hint: 'Assigned to me, not answered yet' },
    { id: 'progress', title: 'In Progress', hint: 'Answered or in progress' },
    { id: 'waiting', title: 'Waiting', hint: 'On hold / awaiting' },
    { id: 'done', title: 'Done', hint: `Resolved or closed, last ${BOARD.doneDays} days` },
  ];

  // State categories by label (English and German labels)
  const DONE_RE = /resolv|clos|cancel|complete|gelöst|geschlossen|erledigt|abgeschlossen|storniert|abgebrochen/i;
  const WAIT_RE = /hold|await|wait|pending|warte|zurückgestellt|rückfrage/i;
  const NEW_RE = /^\s*(new|neu|draft|entwurf)\s*$/i;
  const stateCategory = (label) => (DONE_RE.test(label) ? 'done' : WAIT_RE.test(label) ? 'waiting'
    : NEW_RE.test(label) ? 'new' : 'progress');
  // Preferred target state per category when a card is dropped
  const PREFER = { new: /^\s*(new|neu)/i, progress: /progress|work|bearbeitung/i, waiting: /hold/i, done: /resolv|gelöst/i };

  /* ---------- ServiceNow access ---------- */

  const me = () => (window.NOW && window.NOW.user && window.NOW.user.userID) || '';
  const headers = (json) => ({
    Accept: 'application/json', 'X-UserToken': window.g_ck,
    ...(json ? { 'Content-Type': 'application/json' } : {}),
  });

  async function api(path, opts = {}) {
    if (!window.g_ck) throw new Error('ServiceNow session not ready – reload the page.');
    const res = await fetch(path, { ...opts, headers: headers(!!opts.body) });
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
  // sys_updated_on comes in UTC ("YYYY-MM-DD HH:mm:ss")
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
      fields[key] = { name, label: (cols && cols[name] && cols[name].label) || '', choices: key === 'notes' ? [] : await choices(name) };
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
      const caller = BOARD.callerFields.map((f) => dv(r[f])).find(Boolean) || '';
      return {
        table, id: val(r.sys_id), number: dv(r.number), title: dv(r.short_description),
        state: val(r.state), stateLabel, cat: active ? stateCategory(stateLabel) : 'done',
        priority: val(r.priority), priorityLabel: dv(r.priority),
        assignee: val(r.assigned_to), assigneeName: dv(r.assigned_to), group: dv(r.assignment_group),
        caller, updated: utc(val(r.sys_updated_on)), callerActed: val(r.u_last_action_from_caller) === 'true',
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

  const C = (name, fb) => `rgb(var(--now-color_${name}, ${fb}))`;
  const CSS = `
    :host { all: initial; }
    * { box-sizing: border-box; }
    .ov {
      position: fixed; inset: 0; z-index: 2147483000; display: flex; flex-direction: column;
      background: ${C('background--secondary', '244, 245, 245')}; color: ${C('text--primary', '16, 23, 26')};
      font: 14px/1.4 Lato, Arial, sans-serif;
    }
    header {
      display: flex; align-items: center; gap: 12px; flex-wrap: wrap; padding: 10px 16px;
      background: ${C('background--primary', '255, 255, 255')}; border-bottom: 1px solid ${C('border--secondary', '205, 211, 214')};
    }
    h1 { margin: 0 8px 0 0; font-size: 18px; font-weight: 700; }
    input[type="search"], select, textarea {
      font: inherit; color: inherit; background: ${C('background--primary', '255, 255, 255')};
      border: 1px solid ${C('border--secondary', '205, 211, 214')}; border-radius: 6px; padding: 5px 8px;
    }
    input[type="search"] { width: 240px; }
    .types { display: flex; gap: 6px; }
    .status { font-size: 12px; color: ${C('text--secondary', '82, 95, 102')}; }
    .status.-err { color: ${C('alert--critical-3', '182, 28, 45')}; }
    .spacer { flex: 1; }
    button {
      font: inherit; color: inherit; cursor: pointer; border-radius: 6px; padding: 5px 12px;
      background: ${C('background--primary', '255, 255, 255')}; border: 1px solid ${C('border--secondary', '205, 211, 214')};
    }
    button:hover { border-color: ${C('selection--primary-2', '45, 117, 36')}; }
    button.primary { background: ${C('selection--primary-2', '45, 117, 36')}; border-color: transparent; color: #fff; font-weight: 700; }
    button[disabled] { opacity: .6; cursor: default; }
    .bubble {
      display: inline-flex; align-items: center; padding: 1px 9px; border-radius: 999px; white-space: nowrap;
      font-size: 12px; font-weight: 700; color: rgb(var(--c)); background: rgba(var(--c), .14); border: 1px solid rgba(var(--c), .45);
    }
    button.bubble { padding: 3px 10px; }
    button.bubble.-off { opacity: .4; text-decoration: line-through; }
    .cols { flex: 1; display: grid; grid-template-columns: repeat(5, minmax(220px, 1fr)); gap: 12px; padding: 12px 16px; overflow: auto; min-height: 0; }
    .col {
      display: flex; flex-direction: column; min-height: 0; border-radius: 10px;
      background: ${C('background--tertiary', '233, 236, 237')}; border: 2px solid transparent;
    }
    .col.-over { border-color: ${C('selection--primary-2', '45, 117, 36')}; }
    .col.-blocked { opacity: .5; }
    .col > h2 { margin: 0; padding: 10px 12px 0; font-size: 14px; font-weight: 700; display: flex; gap: 8px; align-items: baseline; }
    .col > h2 .count { font-weight: 400; color: ${C('text--secondary', '82, 95, 102')}; }
    .col > .hint { padding: 0 12px 8px; font-size: 12px; color: ${C('text--secondary', '82, 95, 102')}; }
    .cards { flex: 1; overflow-y: auto; padding: 0 8px 8px; display: flex; flex-direction: column; gap: 8px; }
    .empty { padding: 12px 4px; font-size: 12px; text-align: center; color: ${C('text--tertiary', '110, 118, 122')}; }
    .card {
      position: relative; display: block; text-decoration: none; color: inherit; cursor: grab;
      padding: 8px 10px 8px 12px; border-radius: 8px; overflow: hidden;
      background: ${C('background--primary', '255, 255, 255')}; border: 1px solid ${C('border--tertiary', '225, 229, 231')};
      box-shadow: 0 1px 2px rgba(0, 0, 0, .08);
    }
    .card:hover { border-color: ${C('border--secondary', '205, 211, 214')}; box-shadow: 0 2px 6px rgba(0, 0, 0, .12); }
    .card.-dragging { opacity: .4; }
    .card.-saving { opacity: .6; pointer-events: none; }
    .card.-caller { background: linear-gradient(rgba(34, 197, 94, .12), rgba(34, 197, 94, .12)), ${C('background--primary', '255, 255, 255')}; }
    .card .bar { position: absolute; left: 0; top: 0; bottom: 0; width: 4px; }
    .card .top { display: flex; align-items: center; gap: 6px; }
    .card .num { font-size: 12px; font-weight: 700; color: ${C('text--secondary', '82, 95, 102')}; }
    .card .prio { margin-left: auto; font-size: 11px; font-weight: 700; padding: 0 6px; border-radius: 4px; }
    .card .prio.p1 { background: rgb(220, 38, 38); color: #fff; }
    .card .prio.p2 { background: rgb(234, 88, 12); color: #fff; }
    .card .prio.p3 { background: rgba(234, 179, 8, .25); }
    .card .prio.p4, .card .prio.p5 { background: ${C('background--tertiary', '233, 236, 237')}; }
    .card .title { margin: 4px 0; font-weight: 700; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden; word-break: break-word; }
    .card .meta, .card .foot { font-size: 12px; color: ${C('text--secondary', '82, 95, 102')}; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .card .foot { display: flex; gap: 6px; justify-content: space-between; }
    .toast {
      position: absolute; left: 50%; bottom: 20px; transform: translateX(-50%); max-width: 560px; padding: 10px 14px;
      border-radius: 8px; background: #083344; color: #ecfeff; box-shadow: 0 6px 24px rgba(0, 0, 0, .35);
    }
    .toast.-err { background: rgb(127, 29, 29); }
    .toast[hidden], .modal[hidden] { display: none; }
    .modal { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; background: rgba(0, 0, 0, .35); }
    .modal form {
      width: 440px; max-width: calc(100vw - 32px); display: grid; gap: 10px; padding: 16px 18px; border-radius: 10px;
      background: ${C('background--primary', '255, 255, 255')}; box-shadow: 0 12px 40px rgba(0, 0, 0, .35);
    }
    .modal h3 { margin: 0; font-size: 16px; }
    .modal .sub { font-size: 12px; color: ${C('text--secondary', '82, 95, 102')}; }
    .modal label { display: grid; gap: 4px; font-size: 13px; font-weight: 700; }
    .modal label .req { color: ${C('alert--critical-3', '182, 28, 45')}; }
    .modal textarea { min-height: 90px; resize: vertical; font-weight: 400; }
    .modal select { font-weight: 400; }
    .modal .err { font-size: 12px; color: ${C('alert--critical-3', '182, 28, 45')}; }
    .modal .actions { display: flex; gap: 8px; justify-content: flex-end; margin-top: 4px; }
    .modal .actions .open { margin-right: auto; }
  `;

  const LAUNCHER_ID = 'ext-sncl-board-launcher';
  const LAUNCHER_CSS = `
    #${LAUNCHER_ID} {
      position: fixed; right: 20px; bottom: 20px; z-index: 2147482000; cursor: pointer;
      padding: 7px 14px; border-radius: 999px; border: 1px solid #155e75; background: #083344; color: #ecfeff;
      font: 700 13px/1 Lato, Arial, sans-serif; box-shadow: 0 4px 14px rgba(0, 0, 0, .3); opacity: .85;
    }
    #${LAUNCHER_ID}:hover { opacity: 1; }
  `;

  const S = {
    root: null, // shadow root of the overlay
    tickets: [],
    meta: {},
    hiddenTypes: new Set(readHiddenTypes()),
    search: '',
    loading: false,
    timer: null,
    dragId: null,
    busy: false,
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
    const b = el(tag, 'bubble', cfg.short);
    b.style.setProperty('--c', cfg.color);
    b.title = cfg.label;
    return b;
  };

  function ago(ms) {
    if (!Number.isFinite(ms)) return '';
    const min = Math.max(0, Math.round((Date.now() - ms) / 60000));
    if (min < 60) return `${min} min ago`;
    const h = Math.round(min / 60);
    if (h < 24) return `${h} h ago`;
    const d = Math.round(h / 24);
    return `${d} ${d === 1 ? 'day' : 'days'} ago`;
  }

  function waitLevel(ms) {
    const days = Math.floor((Date.now() - ms) / 86400000);
    return days <= BOARD.callerReplyAge.green ? 'rgb(34, 197, 94)' : days <= BOARD.callerReplyAge.yellow ? 'rgb(234, 179, 8)' : 'rgb(220, 38, 38)';
  }

  function build() {
    const host = document.createElement('div');
    host.id = 'ext-sncl-board';
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = `<style>${CSS}</style>
      <div class="ov" role="dialog" aria-modal="true" aria-label="Ticket board">
        <header>
          <h1>Ticket board</h1>
          <input type="search" placeholder="Filter: number, title, caller, group" aria-label="Filter tickets">
          <div class="types" aria-label="Ticket types"></div>
          <span class="status" aria-live="polite"></span>
          <span class="spacer"></span>
          <button type="button" class="refresh">Refresh</button>
          <button type="button" class="close" title="Close (Esc)">Close</button>
        </header>
        <div class="cols"></div>
        <div class="toast" role="status" hidden></div>
        <div class="modal" hidden></div>
      </div>`;
    const types = root.querySelector('.types');
    Object.keys(BOARD.tables).forEach((table) => {
      const b = bubble(table, 'button');
      b.type = 'button';
      b.classList.toggle('-off', S.hiddenTypes.has(table));
      b.setAttribute('aria-pressed', String(!S.hiddenTypes.has(table)));
      b.addEventListener('click', () => {
        if (S.hiddenTypes.has(table)) S.hiddenTypes.delete(table); else S.hiddenTypes.add(table);
        b.classList.toggle('-off', S.hiddenTypes.has(table));
        b.setAttribute('aria-pressed', String(!S.hiddenTypes.has(table)));
        saveHiddenTypes();
        render();
      });
      types.appendChild(b);
    });
    root.querySelector('input[type="search"]').addEventListener('input', (e) => { S.search = e.target.value.trim().toLowerCase(); render(); });
    root.querySelector('.refresh').addEventListener('click', () => load());
    root.querySelector('.close').addEventListener('click', close);

    const cols = root.querySelector('.cols');
    COLUMNS.forEach((c) => {
      const sec = el('section', 'col');
      sec.dataset.col = c.id;
      const h = el('h2', null, c.title);
      h.appendChild(el('span', 'count'));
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
  }

  function card(t) {
    const a = el('a', 'card');
    a.href = `/now/sow/record/${t.table}/${t.id}`;
    a.draggable = true;
    a.dataset.id = t.id;
    if (t.cat !== 'done' && t.callerActed) {
      a.classList.add('-caller');
      const bar = el('span', 'bar');
      bar.style.background = waitLevel(t.updated);
      bar.title = 'The caller acted last';
      a.appendChild(bar);
    }
    const top = el('div', 'top');
    top.append(bubble(t.table), el('span', 'num', t.number));
    if (t.priority) {
      const p = el('span', `prio p${t.priority}`, `P${t.priority}`);
      p.title = t.priorityLabel;
      top.appendChild(p);
    }
    const meta = el('div', 'meta', [t.caller, t.group].filter(Boolean).join(' · '));
    meta.title = meta.textContent;
    const foot = el('div', 'foot');
    foot.append(el('span', null, t.stateLabel), el('span', null, ago(t.updated)));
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
    // plain click: open the ticket in this tab (Ctrl/Cmd/middle click open a new tab as usual)
    a.addEventListener('click', (e) => {
      if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
      e.preventDefault();
      openTicket(t);
    });
    return a;
  }

  function openTicket(t) {
    close();
    location.assign(`/now/sow/record/${t.table}/${t.id}`);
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
    t.textContent = text;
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
    let meta;
    try {
      meta = await loadMeta(t.table);
    } catch (e) {
      toast(`Could not read the states of ${BOARD.tables[t.table].label}: ${e.message}`, true);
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
        if (!s) { toast(`${BOARD.tables[t.table].label} has no "New" state.`, true); return; }
        patch.state = s.value;
      }
    } else if (col === 'progress') {
      if (t.cat !== 'progress') {
        const s = targetState(meta, 'progress');
        if (!s) { toast(`${BOARD.tables[t.table].label} has no "In Progress" state.`, true); return; }
        patch.state = s.value;
      }
    } else {
      const extra = await askDetails(t, col, meta);
      if (!extra) return; // cancelled
      Object.assign(patch, extra);
    }
    await save(t, patch);
  }

  async function save(t, patch) {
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
        toast(`${t.number} updated.`);
      }
    } catch (e) {
      console.warn('[SN Case Layout] board: update failed:', e);
      toast(`Could not update ${t.number}: ${e.message}`, true);
    } finally {
      S.busy = false;
      await load();
    }
  }

  // Dialog for Waiting / Done: target state (if there are several) and the fields ServiceNow asks
  // for on the form (hold reason; resolution code and notes). Resolves to the fields to patch or null.
  function askDetails(t, col, meta) {
    const cat = col; // 'waiting' or 'done'
    const states = meta.states.filter((s) => s.cat === cat);
    if (!states.length) {
      toast(`${BOARD.tables[t.table].label} has no matching state for ${col === 'done' ? 'Done' : 'Waiting'}.`, true);
      return Promise.resolve(null);
    }
    const preferred = targetState(meta, cat);
    const want = col === 'waiting' ? ['hold'] : ['code', 'notes'];
    const fields = want.map((k) => meta.fields[k] && { key: k, ...meta.fields[k] }).filter(Boolean)
      .filter((f) => f.key === 'notes' || f.choices.length);
    const labels = { hold: 'On hold reason', code: 'Resolution code', notes: 'Resolution notes' };

    return new Promise((resolve) => {
      const modal = S.root.querySelector('.modal');
      modal.textContent = '';
      const form = el('form');
      form.noValidate = true;
      const sub = el('div', 'sub');
      sub.append(bubble(t.table), document.createTextNode(` ${t.number} – ${t.title}`));
      form.append(el('h3', null, col === 'done' ? 'Resolve ticket' : 'Put ticket on hold'), sub);

      const inputs = {};
      const field = (key, label, control, required) => {
        const l = el('label');
        const span = el('span', null, label);
        if (required) span.appendChild(el('span', 'req', ' *'));
        l.append(span, control);
        form.appendChild(l);
        inputs[key] = { control, required };
      };
      const select = (choices, selected, withNone) => {
        const s = el('select');
        if (withNone) s.appendChild(new Option('-- None --', ''));
        choices.forEach((c) => s.appendChild(new Option(c.label, c.value, false, c.value === selected)));
        return s;
      };
      field('state', 'State', select(states, preferred && preferred.value), true);
      // the codes / notes are only needed when resolving or closing, not when cancelling
      const needed = () => col === 'waiting' || !/cancel|storn|abgebrochen/i.test(
        (states.find((s) => s.value === inputs.state.control.value) || {}).label || '');
      fields.forEach((f) => {
        const control = f.key === 'notes' ? el('textarea') : select(f.choices, '', true);
        field(f.key, f.label || labels[f.key], control, true);
      });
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
        const out = { state: inputs.state.control.value };
        const missing = [];
        fields.forEach((f) => {
          const v = inputs[f.key].control.value.trim();
          if (v) out[f.name] = v;
          else if (needed()) missing.push(f.label || labels[f.key]);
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
    S.root.host.hidden = false;
    load();
    clearInterval(S.timer);
    // refresh while open – not while a dialog is open or a card is being moved
    S.timer = setInterval(() => {
      if (document.visibilityState === 'visible' && !S.dragId && !S.busy && S.root.querySelector('.modal').hidden) load();
    }, BOARD.refreshMs);
    const search = S.root.querySelector('input[type="search"]');
    if (search) search.focus();
  }

  function close() {
    clearInterval(S.timer);
    if (S.root) S.root.host.hidden = true;
  }

  const isOpen = () => !!S.root && !S.root.host.hidden;
  const toggle = () => (isOpen() ? close() : open());

  document.addEventListener('keydown', (e) => {
    if (e.altKey && e.shiftKey && (e.key === 'K' || e.key === 'k' || e.code === 'KeyK')) { e.preventDefault(); toggle(); return; }
    if (e.key === 'Escape' && isOpen() && S.root.querySelector('.modal').hidden) close();
  }, true);

  // Popup → page (via bridge.js)
  window.addEventListener('message', (ev) => {
    const d = ev.data;
    if (ev.source !== window || !d || d.type !== 'sncl:open-board') return;
    open();
    window.postMessage({ type: 'sncl:open-board:result', nonce: d.nonce, ok: true }, location.origin);
  });

  // "Board" button bottom right (setting "Show board button" in the popup)
  function boardButtonEnabled() {
    try {
      const c = JSON.parse(document.documentElement.getAttribute('data-sowcl-config') || '{}');
      return c.boardButton !== false;
    } catch (e) {
      return true;
    }
  }

  function syncLauncher() {
    let b = document.getElementById(LAUNCHER_ID);
    const want = boardButtonEnabled() && !!document.body && !location.pathname.startsWith('/now/nav/ui/classic/');
    if (!want) { if (b) b.remove(); return; }
    if (!document.getElementById(`${LAUNCHER_ID}-style`)) {
      const st = document.createElement('style');
      st.id = `${LAUNCHER_ID}-style`;
      st.textContent = LAUNCHER_CSS;
      document.head.appendChild(st);
    }
    if (!b) {
      b = document.createElement('button');
      b.id = LAUNCHER_ID;
      b.type = 'button';
      b.textContent = 'Board';
      b.title = 'Ticket board (Alt+Shift+K)';
      b.addEventListener('click', open);
      document.body.appendChild(b);
    }
  }

  setInterval(syncLauncher, 1000);
  syncLauncher();
})();
