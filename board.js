/*
 * SN Case Layout (IDCI) – Ticket board
 * Shows the user's tickets (Incident, UniBe Case, ID Task) in five columns and changes them when a
 * card is dragged to another column:
 *   Backlog      unassigned, in one of my groups                  → drop: unassign
 *   To-Do        assigned to me, not answered by me yet           → drop: assign to me
 *   In Progress  assigned to me, answered by me                   → drop: assign to me, state "In Progress"
 *   Waiting      assigned to me, on hold / awaiting               → drop: asks for state, hold reason, reply
 *   Done         assigned to me, resolved / closed (last 1–14 days) → drop: asks for state, code and notes
 * A click on a card shows a preview with the latest message on the right; a double click (or "Open
 * ticket") opens the ticket. Pinned cards stay at the top of their column until they are done.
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
    // Journal fields that count as "answered the customer" (In Progress)
    replyFields: ['comments', 'u_comments_html'],
    // Journal fields shown as "latest message" in the preview: reply = visible to the customer
    messageFields: { comments: 'reply', u_comments_html: 'reply', work_notes: 'note', u_work_notes_html: 'note' },
    callerFields: ['caller_id', 'u_affected_user', 'contact'],
    // Done column: period to choose from (days), default; the newest one is loaded
    doneDayOptions: [1, 3, 7, 14],
    doneDaysDefault: 7,
    refreshMs: 60000, // auto refresh while the board is open
    // Reminders: date in the ticket's "Follow up" field; checked every 10 minutes while a workspace
    // tab is open – due tickets of mine on hold are set back to "In Progress" (reminders that are
    // due for longer than reminderAutoDays only get the clock, so old follow-up dates don't reopen
    // a pile of tickets at once)
    reminderField: 'follow_up',
    reminderCheckMs: 600000,
    reminderAutoDays: 30,
    limit: 300,
    // Same thresholds as the list highlighting in content.js
    callerReplyAge: { green: 2, yellow: 10 },
    myGroups: 'assignment_groupDYNAMICd6435e965f510100a9ad2572f2b47744', // "One of my groups"
  };

  const COLUMNS = [
    { id: 'backlog', title: 'Backlog', hint: 'Unassigned in my groups', dot: 'overlay1' },
    { id: 'todo', title: 'To-Do', hint: 'Assigned to me, not answered yet', dot: 'sky' },
    { id: 'progress', title: 'In Progress', hint: 'Answered or taken up by me', dot: 'blue' },
    { id: 'waiting', title: 'Waiting', hint: 'On hold / awaiting', dot: 'yellow' },
    { id: 'done', title: 'Done', hint: 'Resolved or closed in the last', dot: 'green' },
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

  const TICKET_FIELDS = ['sys_id', 'number', 'short_description', 'state', 'priority', 'active', 'assigned_to',
    'assignment_group', 'sys_updated_on', 'u_last_action_from_caller', BOARD.reminderField, 'hold_reason', ...BOARD.callerFields,
    ...BOARD.callerFields.map((f) => `${f}.user_name`)];

  function toTicket(table, r) {
    const stateLabel = dv(r.state) || val(r.state);
    const active = val(r.active) === 'true';
    return {
      table, id: val(r.sys_id), number: dv(r.number), title: dv(r.short_description),
      state: val(r.state), stateLabel, cat: active ? stateCategory(stateLabel) : 'done',
      priority: val(r.priority), priorityLabel: dv(r.priority),
      assignee: val(r.assigned_to), assigneeName: dv(r.assigned_to), group: dv(r.assignment_group), groupId: val(r.assignment_group),
      followUp: utc(val(r[BOARD.reminderField])) || 0, holdReason: val(r.hold_reason),
      caller: BOARD.callerFields.map((f) => dv(r[f])).find(Boolean) || '',
      callerUser: BOARD.callerFields.map((f) => val(r[`${f}.user_name`])).find(Boolean) || '',
      updated: utc(val(r.sys_updated_on)), callerActed: val(r.u_last_action_from_caller) === 'true',
      lastReply: null, // time of my latest reply to the customer; 0 = none, null = unknown
    };
  }

  async function fetchTable(table) {
    const id = me();
    const days = Math.max(...BOARD.doneDayOptions);
    // mine (active) · unassigned in my groups (active) · mine, closed within the last n days
    const q = [
      `active=true^assigned_to=${id}`,
      `active=true^assigned_toISEMPTY^${BOARD.myGroups}`,
      `active=false^assigned_to=${id}^sys_updated_on>=javascript:gs.daysAgoStart(${days})`,
    ].join('^NQ');
    const rows = await api(`/api/now/table/${table}?sysparm_display_value=all&sysparm_exclude_reference_link=true` +
      `&sysparm_limit=${BOARD.limit}&sysparm_fields=${TICKET_FIELDS.join(',')}&sysparm_query=${encodeURIComponent(q)}`);
    return rows.map((r) => toTicket(table, r));
  }

  // My latest reply to the customer per active ticket of mine (To-Do vs. In Progress). The state
  // alone doesn't tell: the service desk sets "In Progress" when it forwards a ticket.
  async function markReplied(tickets) {
    const mine = tickets.filter((t) => t.assignee === me() && (t.cat === 'new' || t.cat === 'progress'));
    if (!mine.length) return;
    try {
      const un = await myUserName();
      if (!un) return;
      const latest = {};
      for (let i = 0; i < mine.length; i += 100) {
        const ids = mine.slice(i, i + 100).map((t) => t.id);
        const q = `elementIN${BOARD.replyFields.join(',')}^element_idIN${ids.join(',')}^sys_created_by=${un}`;
        const rows = await api(`/api/now/table/sys_journal_field?sysparm_fields=element_id,sys_created_on&sysparm_limit=2000&sysparm_query=${encodeURIComponent(q)}`);
        rows.forEach((r) => { latest[r.element_id] = Math.max(latest[r.element_id] || 0, utc(r.sys_created_on) || 1); });
      }
      mine.forEach((t) => { t.lastReply = latest[t.id] || 0; });
    } catch (e) {
      // no read access to the journal → the state decides
      console.warn('[SN Case Layout] board: replies could not be read:', e);
    }
  }

  // Latest message of a ticket for the preview – reply to / from the customer or work note:
  // { kind: 'reply' | 'note', name, user, text, at } or null. Read from the journal
  // (sys_journal_field); without access to it from the ticket's own journal fields.
  async function lastMessage(t) {
    try {
      const q = `elementIN${Object.keys(BOARD.messageFields).join(',')}^element_id=${t.id}^ORDERBYDESCsys_created_on`;
      const rows = await api(`/api/now/table/sys_journal_field?sysparm_fields=element,value,sys_created_by,sys_created_on&sysparm_limit=1&sysparm_query=${encodeURIComponent(q)}`);
      const r = rows && rows[0];
      if (r) {
        return {
          kind: BOARD.messageFields[r.element] || 'reply', user: r.sys_created_by, name: await displayName(r.sys_created_by),
          text: htmlToText(r.value), at: utc(r.sys_created_on),
        };
      }
    } catch (e) {
      console.warn('[SN Case Layout] board: journal could not be read, using the ticket fields:', e);
    }
    return (await lastMessageFromRecord(t)) || request(t);
  }

  // No messages yet (e.g. a new ticket): the customer's request instead
  async function request(t) {
    try {
      const r = await api(`/api/now/table/${t.table}/${t.id}?sysparm_fields=u_description_html,description,opened_at,sys_created_on`);
      const text = htmlToText((r && (r.u_description_html || r.description)) || '');
      if (!text) return null;
      return { kind: 'request', name: t.caller, user: t.callerUser, text, at: utc(r.opened_at || r.sys_created_on) };
    } catch (e) {
      return null;
    }
  }

  // Full names of users (journal entries only carry the user name)
  const names = {};
  async function displayName(user) {
    if (!user) return '';
    if (!(user in names)) {
      names[user] = api(`/api/now/table/sys_user?sysparm_fields=name&sysparm_limit=1&sysparm_query=${encodeURIComponent(`user_name=${user}`)}`)
        .then((rows) => (rows && rows[0] && rows[0].name) || user).catch(() => user);
    }
    return names[user];
  }

  // The display value of a journal field holds all its entries, newest first:
  // "<date time> - <full name> (<field label>)\n<text>\n\n<date time> - …"
  const JOURNAL_HEAD = /^(\S+ \d{1,2}:\d{2}(?::\d{2})?(?: ?[AP]M)?) - (.+) \(([^()]+)\)\s*$/i;
  async function lastMessageFromRecord(t) {
    try {
      const fields = Object.keys(BOARD.messageFields);
      const r = await api(`/api/now/table/${t.table}/${t.id}?sysparm_display_value=true&sysparm_fields=${fields.join(',')}`);
      const entries = fields.map((f) => {
        const lines = String((r && r[f]) || '').split('\n');
        const head = lines.length && lines[0].match(JOURNAL_HEAD);
        if (!head) return null;
        const body = [];
        for (let i = 1; i < lines.length; i++) {
          if (!lines[i - 1].trim() && JOURNAL_HEAD.test(lines[i])) break; // next entry
          body.push(lines[i]);
        }
        return { kind: BOARD.messageFields[f], name: head[2], user: '', text: htmlToText(body.join('\n')), at: parseLocalDate(head[1]) };
      }).filter(Boolean);
      entries.sort((x, y) => (y.at || 0) - (x.at || 0));
      return entries[0] || null;
    } catch (e) {
      return null;
    }
  }

  // Date/time in the user's format: yyyy-mm-dd, dd.mm.yyyy, mm/dd/yyyy or dd-mm-yyyy (local time)
  function parseLocalDate(s) {
    const m = String(s).match(/^(\d{1,4})([./-])(\d{1,2})\2(\d{1,4}) (\d{1,2}):(\d{2})(?::(\d{2}))?(?: ?([AP]M))?$/i);
    if (!m) return NaN;
    const [, a, sep, b, c, h, mi, sec, ap] = m;
    let y, mo, d;
    if (a.length === 4) { y = a; mo = b; d = c; } else if (sep === '/') { mo = a; d = b; y = c; } else { d = a; mo = b; y = c; }
    let hour = Number(h);
    if (ap) hour = hour % 12 + (/pm/i.test(ap) ? 12 : 0);
    return new Date(Number(y), Number(mo) - 1, Number(d), hour, Number(mi), Number(sec || 0)).getTime();
  }

  // Plain text of a journal entry or description. HTML emails arrive either as HTML or – after
  // ServiceNow stripped the tags – as text that still holds the content of their <style> block
  // (Outlook: "<!-- /* Font Definitions */ @font-face {…} p.MsoNormal {…} -->"); both are cleaned up.
  // Quoted earlier messages ("From: … Sent: …", "Am … schrieb …") are cut off.
  const BLOCK_TAGS = /^(P|DIV|BR|LI|TR|H[1-6]|TABLE|BLOCKQUOTE|PRE|UL|OL|HR|SECTION|ARTICLE|HEADER|FOOTER)$/;
  function htmlToText(s) {
    let text = String(s || '').replace(/\[\/?code\]/g, '');
    if (/<[a-z][^>]*>/i.test(text)) {
      const doc = new DOMParser().parseFromString(text, 'text/html');
      doc.querySelectorAll('style, script, head, title, meta, link, xml, template, noscript').forEach((n) => n.remove());
      const out = [];
      const walk = (n) => {
        if (n.nodeType === 3) { out.push(n.nodeValue); return; }
        if (n.nodeType !== 1) return;
        const block = BLOCK_TAGS.test(n.tagName);
        if (block) out.push('\n');
        n.childNodes.forEach(walk);
        if (block) out.push('\n');
      };
      walk(doc.body);
      text = out.join('');
    }
    return cleanText(text);
  }

  const CSS_HINT = /mso-|MsoNormal|@font-face|@page|panose-|WordSection|\/\*\s*(Font|Style) Definitions/i;
  const QUOTE_START = [
    /^\s*-{2,}\s*(Original Message|Ursprüngliche Nachricht|Message d'origine)\s*-{2,}/im,
    /^\s*_{8,}\s*$(?=\s*^\s*(From|Von|De)\s*:)/im,
    /^\s*(From|Von|De)\s*:.*\n(.*\n){0,3}?\s*(Sent|Gesendet|Envoyé|Date|Datum)\s*:/im,
    /^\s*(On|Am) .{6,120}(wrote|schrieb)[^\n]{0,80}:\s*$/im,
  ];
  function cleanText(text) {
    let t = String(text).replace(/\r/g, '').replace(/\u00a0/g, ' ');
    if (CSS_HINT.test(t)) {
      t = t.replace(/<!--[\s\S]*?-->/g, ' ').replace(/<!--|-->/g, ' ').replace(/\/\*[\s\S]*?\*\//g, ' ');
      // CSS rules: selector or @-rule followed by { declarations } (repeated for nested @media)
      for (let i = 0; i < 3; i++) t = t.replace(/(^|[\n;}])\s*[@.#a-zA-Z*][^{}\n]{0,200}\{[^{}]*\}/g, '$1');
    }
    // cut quoted earlier messages – only if there is new text before them
    QUOTE_START.forEach((re) => {
      const m = t.match(re);
      if (m && t.slice(0, m.index).trim()) t = t.slice(0, m.index);
    });
    return t.split('\n').map((l) => l.replace(/[ \t]+/g, ' ').trim()).join('\n').replace(/\n{3,}/g, '\n\n').trim();
  }

  function columnOf(t) {
    const mine = t.assignee === me();
    if (t.cat === 'done') return mine && Date.now() - t.updated <= S.doneDays * 86400000 ? 'done' : null;
    if (!t.assignee) return 'backlog';
    if (!mine) return null;
    if (t.cat === 'waiting') return 'waiting';
    // a card moved to To-Do / In Progress stays there until I reply after that
    const moved = S.moved[t.id];
    if (moved && (moved.col === 'todo' || moved.col === 'progress') && moved.at > (t.lastReply || 0)) return moved.col;
    if (t.lastReply === null) return t.cat === 'progress' ? 'progress' : 'todo'; // replies unknown
    return t.lastReply ? 'progress' : 'todo';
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
    .groupfilter {
      height: 34px; max-width: 260px; padding: 0 8px; font: inherit; color: var(--text); cursor: pointer;
      background: var(--base); border: 1px solid var(--surface1); border-radius: 8px;
    }
    .groupfilter.-on { border-color: var(--mauve); }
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
    .cols { flex: 1; min-width: 0; display: grid; grid-template-columns: repeat(5, minmax(170px, 1fr)); grid-template-rows: minmax(0, 1fr); gap: 12px; padding: 16px 20px; overflow: auto; }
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
    .col > .hint { padding: 2px 12px 8px; font-size: 12px; color: var(--subtext1); display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
    .col > .hint select {
      font: inherit; color: var(--text); background: var(--base); border: 1px solid var(--surface1);
      border-radius: 6px; padding: 1px 4px; cursor: pointer;
    }
    .cards { flex: 1; min-height: 0; overflow-y: auto; padding: 0 8px 8px; display: flex; flex-direction: column; gap: 8px; }
    .empty { padding: 12px 4px; font-size: 12px; text-align: center; color: var(--subtext0); }
    .card {
      flex: none; position: relative; display: flex; flex-direction: column; gap: 5px; text-decoration: none; color: var(--text);
      cursor: grab; padding: 10px 12px 10px 14px; border-radius: 10px; overflow: hidden;
      background: var(--card); border: 1px solid var(--surface1); box-shadow: var(--shadow);
    }
    .card:hover { border-color: var(--overlay0); }
    .card:focus-visible { outline: 2px solid var(--mauve); outline-offset: 1px; }
    .card.-pinned { border-top: 3px solid var(--mauve); padding-top: 8px; }
    .card.-selected.-pinned { border-top-width: 3px; padding-top: 8px; }
    .card.-selected { border: 2px solid var(--mauve); padding: 9px 11px 9px 13px; }
    .card.-done { opacity: .78; }
    .card.-dragging { opacity: .4; }
    .card.-saving { opacity: .55; pointer-events: none; }
    .card.-caller { background: ${onTint('green', 14)}; }
    .card .bar { position: absolute; left: 0; top: 0; bottom: 0; width: 4px; background: var(--bar); }
    .card .top { display: flex; align-items: center; gap: 6px; }
    .num { font-size: 12px; font-weight: 700; color: var(--subtext1); }
    .pin {
      flex: none; width: 24px; height: 24px; padding: 0; border: 0; border-radius: 6px; background: transparent;
      color: var(--subtext0); opacity: 0; display: inline-flex; align-items: center; justify-content: center;
    }
    .pin:hover { background: var(--surface0); color: var(--text); border: 0; }
    .card:hover .pin, .card:focus-within .pin, .pin:focus-visible, .pin.-on { opacity: 1; }
    .pin.-on { color: var(--mauve); }
    .card .top .bubble { margin-right: auto; }
    .prio { font-size: 11px; font-weight: 700; padding: 0 6px; border-radius: 4px; background: var(--surface0); color: var(--subtext1); }
    .prio.p1 { background: var(--red); color: var(--on-accent); }
    .prio.p2 { background: ${tint('peach', 30)}; color: var(--text); }
    .prio.p3 { background: ${tint('yellow', 30)}; color: var(--text); }
    .card .title { font-weight: 700; line-height: 1.35; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden; word-break: break-word; }
    .card .meta, .card .foot { font-size: 12px; color: var(--subtext1); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .card .foot { display: flex; gap: 8px; justify-content: space-between; }
    .card .foot .id { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
    .card .foot .id .num { font-size: inherit; }
    .card .foot .age { flex: none; }
    .remind { flex: none; display: inline-flex; align-items: center; gap: 4px; font-weight: 700; color: var(--subtext1); }
    .remind.-due { color: var(--text); background: ${tint('peach', 30)}; padding: 0 6px; border-radius: 4px; }
    aside .reminder { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; font-size: 13px; }
    aside .reminder .remind { font-weight: 400; flex-basis: 100%; }
    aside .reminder .remind.-due { flex-basis: auto; margin-right: 100%; }
    aside .reminder button { height: 30px; padding: 0 10px; }
    .modal .quick { display: flex; gap: 6px; flex-wrap: wrap; }
    .modal .quick button { height: 28px; padding: 0 10px; font-size: 12px; }
    .modal .field { display: flex; flex-direction: column; gap: 5px; font-size: 13px; font-weight: 700; }
    .picker { display: flex; flex-direction: column; gap: 6px; padding: 10px; border-radius: 8px; background: var(--mantle); border: 1px solid var(--surface1); font-weight: 400; }
    .picker.-invalid { border-color: var(--red); }
    .picker .calhead { display: flex; align-items: center; justify-content: space-between; font-weight: 700; }
    .picker .calhead button { height: 28px; width: 32px; padding: 0; font-size: 16px; }
    .picker .calgrid { display: grid; grid-template-columns: repeat(7, minmax(0, 1fr)); gap: 2px; text-align: center; }
    .picker .dow { font-size: 11px; font-weight: 700; color: var(--subtext1); padding: 2px 0; }
    .picker .day { height: 30px; padding: 0; border: 1px solid transparent; background: transparent; font-size: 13px; }
    .picker .day.-weekend { color: var(--subtext0); }
    .picker .day.-today { border-color: var(--surface2); font-weight: 700; }
    .picker .day.-sel { background: var(--mauve); color: var(--on-accent); font-weight: 700; }
    .picker .day[disabled] { opacity: .35; }
    .picker .day:hover:not([disabled]):not(.-sel) { background: var(--surface0); border-color: transparent; }
    .picker .time { display: flex; align-items: center; gap: 6px; font-size: 13px; }
    .picker .time select { height: 30px; padding: 0 4px; }
    .picker .time .chosen { margin-left: auto; font-weight: 700; }
    aside {
      width: 360px; flex: none; display: flex; flex-direction: column; gap: 14px; padding: 18px 20px; overflow-y: auto;
      background: var(--mantle); border-left: 1px solid var(--surface1);
    }
    aside[hidden] { display: none; }
    aside .head { display: flex; align-items: center; gap: 8px; }
    aside .head .pinbtn { margin-left: auto; }
    aside .head .pinbtn.-on { color: var(--mauve); border-color: var(--mauve); }
    aside .head .x { width: 32px; padding: 0; }
    aside h3 { margin: 0; font-size: 18px; line-height: 1.3; word-break: break-word; }
    aside dl { margin: 0; display: grid; grid-template-columns: 100px minmax(0, 1fr); gap: 6px 10px; font-size: 13px; }
    aside dt { color: var(--subtext1); }
    aside dd { margin: 0; word-break: break-word; }
    .comment { display: flex; flex-direction: column; gap: 6px; padding: 12px; border-radius: 10px; background: var(--base); border: 1px solid var(--surface1); }
    .comment.-caller { background: ${tint('green', 14)}; border-color: ${tint('green', 45)}; }
    .comment.-me, .comment.-reply { background: ${tint('blue', 10)}; border-color: ${tint('blue', 40)}; }
    .comment.-note { background: ${tint('yellow', 14)}; border-color: ${tint('yellow', 50)}; }
    .comment .by { font-size: 12px; font-weight: 700; color: var(--subtext1); }
    .comment .txt { font-size: 13px; line-height: 1.45; white-space: pre-wrap; word-break: break-word; max-height: 260px; overflow-y: auto; }
    aside .actions { margin-top: auto; display: flex; gap: 8px; }
    aside .actions .primary { flex: 1; height: 40px; }
    aside .actions .btn { height: 40px; }
    .dlg {
      position: fixed; inset: 0; z-index: 2147483100; pointer-events: none;
      color: var(--text); font: 14px/1.4 Lato, Arial, sans-serif;
    }
    .dlg > :not([hidden]) { pointer-events: auto; }
    .newmenu {
      position: fixed; z-index: 1; width: 200px; padding: 6px; border-radius: 10px; display: flex; flex-direction: column; gap: 2px;
      background: var(--base); border: 1px solid var(--surface1); box-shadow: 0 8px 28px rgba(0, 0, 0, .35);
    }
    .newmenu[hidden] { display: none; }
    .newmenu .head { padding: 4px 8px 6px; font-size: 12px; font-weight: 700; color: var(--subtext1); }
    .newmenu button { justify-content: flex-start; gap: 10px; height: 36px; border: 0; background: transparent; padding: 0 10px; }
    .newmenu button:hover, .newmenu button:focus-visible { background: var(--surface0); outline: none; }
    .newmenu .dot { width: 8px; height: 8px; border-radius: 50%; }
    .newmenu .sep { height: 1px; margin: 4px 6px; background: var(--surface1); }
    .toast {
      position: absolute; left: 50%; bottom: 24px; transform: translateX(-50%); max-width: 600px;
      display: flex; align-items: center; gap: 10px; padding: 10px 16px; border-radius: 10px;
      background: var(--text); color: var(--base); box-shadow: 0 6px 24px rgba(0, 0, 0, .35);
    }
    .toast svg { flex: none; color: var(--green-strong); }
    .toast.-err { background: var(--red); color: var(--on-accent); }
    .toast.-err svg { display: none; }
    .toast button { flex: none; height: 30px; padding: 0 12px; color: inherit; background: transparent; border: 1px solid currentColor; }
    .toast button:hover { border-color: currentColor; background: rgba(255, 255, 255, .15); }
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
    .modal .hint { font-size: 12px; color: var(--subtext1); margin-top: -6px; }
    .modal .err { font-size: 12px; font-weight: 700; color: var(--red); }
    .modal .err:empty { display: none; }
    .modal .actions { display: flex; gap: 8px; margin-top: 4px; }
    .modal .actions .open { margin-right: auto; }
    .modal .actions button { height: 38px; }
  `;

  const S = {
    root: null, // shadow root of the overlay
    tickets: [],
    hiddenTypes: new Set(readStored('hiddenTypes', [])),
    search: '',
    selected: null,
    loading: false,
    timer: null,
    dragId: null,
    busy: false,
    dlg: null, // shadow root of the dialog layer
    pins: new Set(readStored('pins', [])),
    group: readStored('group', ''), // assignment group filter ('' = all)
    moved: readStored('moved', {}), // sys_id → { col, at }: cards moved to To-Do / In Progress
    doneDays: BOARD.doneDayOptions.includes(readStored('doneDays', 0)) ? readStored('doneDays', 0) : BOARD.doneDaysDefault,
  };

  // Board settings of this browser (hidden types, pinned tickets, Done period)
  function readStored(key, fallback) {
    try {
      const v = JSON.parse(localStorage.getItem(`sncl.board.${key}`));
      return v == null ? fallback : v;
    } catch (e) {
      return fallback;
    }
  }
  function store(key, value) {
    try { localStorage.setItem(`sncl.board.${key}`, JSON.stringify(value)); } catch (e) { /* ignore */ }
  }
  const saveHiddenTypes = () => store('hiddenTypes', [...S.hiddenTypes]);

  function togglePin(id) {
    if (S.pins.has(id)) S.pins.delete(id); else S.pins.add(id);
    store('pins', [...S.pins]);
    render();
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
  const PIN_ICON = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 17v5"></path><path d="M9 3h6l-1 6 4 4v2H6v-2l4-4z"></path></svg>';
  const CLOCK_ICON = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"></circle><path d="M12 7v5l3 2"></path></svg>';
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

  // Date and time, e.g. "12.12., 09:00" (with year: "12.12.2026, 09:00")
  // Swiss format, 24 hours (independent of the browser's language)
  const fmtDate = (ms, year) => new Date(ms).toLocaleString('de-CH', {
    day: '2-digit', month: '2-digit', ...(year ? { year: 'numeric' } : {}), hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
  // Date/time fields are written in ServiceNow's internal format (UTC)
  const toUtcString = (ms) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');

  // 'set' = reminder in the future · 'due' = reached and not dealt with yet (no reply of mine since)
  function reminderState(t) {
    if (!t.followUp || t.cat === 'done') return null;
    if (t.followUp > Date.now()) return 'set';
    return (t.lastReply || 0) > t.followUp ? null : 'due';
  }

  const waitColor = (ms) => {
    const days = Math.floor((Date.now() - ms) / 86400000);
    return days <= BOARD.callerReplyAge.green ? 'var(--green)' : days <= BOARD.callerReplyAge.yellow ? 'var(--yellow)' : 'var(--red)';
  };

  // Palette colours as CSS variables on the overlay and the dialog layer (switch with the theme)
  function applyPalette() {
    const name = boardTheme();
    const targets = [S.root && S.root.querySelector('.ov'), S.dlg && S.dlg.querySelector('.dlg')].filter(Boolean);
    targets.forEach((ov) => {
      if (ov.__theme === name) return;
      ov.__theme = name;
      paletteVars(ov, PALETTES[name]);
    });
  }

  function paletteVars(ov, P) {
    Object.entries(P).forEach(([k, v]) => { if (typeof v === 'string') ov.style.setProperty(`--${k}`, v); });
    ov.style.setProperty('--on-accent', P.onAccent);
    ov.style.setProperty('--card', P.dark ? P.surface0 : P.base);
    ov.style.setProperty('--shadow', P.dark ? '0 1px 2px rgba(0,0,0,.3)' : '0 1px 2px rgba(76,79,105,.12)');
    ov.style.setProperty('--backdrop', P.dark ? 'rgba(17,18,27,.7)' : 'rgba(76,79,105,.45)');
    ov.style.setProperty('--green-strong', P.dark ? PALETTES.latte.green : PALETTES.macchiato.green);
    ov.style.colorScheme = P.dark ? 'dark' : 'light';
  }

  // Layer for dialogs and messages – used by the board and by the reminder button on tickets
  // (content.js), so it exists without the board
  function dlg() {
    if (!S.dlg) {
      const host = document.createElement('div');
      host.id = 'ext-sncl-dialog';
      const root = host.attachShadow({ mode: 'open' });
      root.innerHTML = `<style>${CSS}</style><div class="dlg"><div class="toast" role="status" hidden></div><div class="modal" hidden></div></div>`;
      document.body.appendChild(host);
      S.dlg = root;
    }
    applyPalette();
    return S.dlg;
  }
  const modalOpen = () => !!S.dlg && !S.dlg.querySelector('.modal').hidden;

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
          <select class="groupfilter" aria-label="Assignment group"></select>
          <span class="status" aria-live="polite"></span>
          <span class="spacer"></span>
          <button type="button" class="newticket primary" aria-haspopup="menu">New ticket</button>
          <button type="button" class="refresh">Refresh</button>
          <button type="button" class="close" title="Close (Esc)">Close</button>
        </header>
        <main>
          <div class="cols"></div>
          <aside aria-label="Ticket preview" hidden></aside>
        </main>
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
    root.querySelector('.groupfilter').addEventListener('change', (e) => {
      S.group = e.target.value;
      store('group', S.group);
      render();
    });
    root.querySelector('.search input').addEventListener('input', (e) => { S.search = e.target.value.trim().toLowerCase(); render(); });
    root.querySelector('.refresh').addEventListener('click', () => load());
    root.querySelector('.newticket').addEventListener('click', (e) => newTicketMenu(e.currentTarget, 'below'));
    root.querySelector('.close').addEventListener('click', close);

    const cols = root.querySelector('.cols');
    COLUMNS.forEach((c) => {
      const sec = el('section', 'col');
      sec.dataset.col = c.id;
      const h = el('h2');
      const dot = el('span', 'dot');
      dot.style.setProperty('--dot', `var(--${c.dot})`);
      h.append(dot, el('span', null, c.title), el('span', 'count'));
      const hint = el('div', 'hint', c.hint);
      if (c.id === 'done') {
        const sel = el('select');
        sel.setAttribute('aria-label', 'Show resolved or closed tickets of the last');
        BOARD.doneDayOptions.forEach((d) => sel.appendChild(new Option(`${d} ${d === 1 ? 'day' : 'days'}`, String(d), false, d === S.doneDays)));
        sel.addEventListener('change', () => { S.doneDays = Number(sel.value); store('doneDays', S.doneDays); render(); });
        hint.appendChild(sel);
      }
      sec.append(h, hint, el('div', 'cards'));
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
    if (S.group && t.groupId !== S.group) return false;
    if (!S.search) return true;
    return [t.number, t.title, t.caller, t.group].some((s) => String(s || '').toLowerCase().includes(S.search));
  }

  // Group filter: my assignment groups plus the groups of the tickets on the board, with counts
  function renderGroupFilter() {
    const sel = S.root.querySelector('.groupfilter');
    const count = {};
    const names = {};
    (myGroups || []).forEach((g) => { names[g.id] = g.name; count[g.id] = 0; });
    S.tickets.forEach((t) => {
      if (!t.groupId || !columnOf(t) || S.hiddenTypes.has(t.table)) return;
      names[t.groupId] = names[t.groupId] || t.group;
      count[t.groupId] = (count[t.groupId] || 0) + 1;
    });
    if (S.group && !names[S.group]) { names[S.group] = 'Selected group'; count[S.group] = 0; }
    const ids = Object.keys(names).sort((a, b) => names[a].localeCompare(names[b]));
    const sig = [S.group, ...ids.map((id) => `${id}:${count[id]}`)].join('|');
    if (sel.__sig !== sig) {
      sel.__sig = sig;
      sel.textContent = '';
      sel.appendChild(new Option('All groups', '', false, !S.group));
      ids.forEach((id) => sel.appendChild(new Option(`${names[id]} (${count[id]})`, id, false, id === S.group)));
    }
    sel.classList.toggle('-on', !!S.group);
  }

  function render() {
    if (!S.root) return;
    renderGroupFilter();
    const by = Object.fromEntries(COLUMNS.map((c) => [c.id, []]));
    S.tickets.forEach((t) => { const c = columnOf(t); if (c && visible(t)) by[c].push(t); });
    const prio = (t) => Number(t.priority) || 9;
    COLUMNS.forEach((c) => {
      const order = c.id === 'done' ? (a, b) => b.updated - a.updated : (a, b) => prio(a) - prio(b) || a.updated - b.updated;
      const pinned = (t) => (S.pins.has(t.id) ? 0 : 1);
      const list = by[c.id].sort((a, b) => pinned(a) - pinned(b) || order(a, b));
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

  function pinButton(t, cls) {
    const on = S.pins.has(t.id);
    const b = el('button', `${cls}${on ? ' -on' : ''}`);
    b.type = 'button';
    b.innerHTML = PIN_ICON;
    b.title = on ? 'Unpin' : 'Pin to the top';
    b.setAttribute('aria-label', b.title);
    b.setAttribute('aria-pressed', String(on));
    b.addEventListener('click', (e) => { e.stopPropagation(); togglePin(t.id); });
    b.addEventListener('dblclick', (e) => e.stopPropagation());
    return b;
  }

  function card(t) {
    const a = el('div', 'card');
    a.tabIndex = 0;
    a.draggable = true;
    a.dataset.id = t.id;
    a.title = 'Click: preview · Double click: open · Ctrl+click: new tab';
    a.classList.toggle('-selected', t.id === S.selected);
    a.classList.toggle('-pinned', S.pins.has(t.id));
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
    if (columnOf(t) !== 'done') top.appendChild(pinButton(t, 'pin'));
    const meta = el('div', 'meta', [t.caller, t.group].filter(Boolean).join(' · '));
    meta.title = meta.textContent;
    const foot = el('div', 'foot');
    const id = el('span', 'id');
    id.append(el('span', 'num', t.number), document.createTextNode(` · ${t.stateLabel}`));
    id.title = `${t.number} · ${t.stateLabel}`;
    const rs = reminderState(t);
    if (rs) {
      // reminder instead of the age: clock with the date, "Due" once it is reached
      const r = el('span', `remind -${rs}`);
      r.innerHTML = CLOCK_ICON;
      r.append(rs === 'due' ? 'Due' : fmtDate(t.followUp));
      r.title = `${rs === 'due' ? 'Reminder due since' : 'Reminder'} ${fmtDate(t.followUp, true)}`;
      foot.append(id, r);
    } else {
      foot.append(id, el('span', 'age', ago(t.updated)));
    }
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
    // click: preview · double click: open · Ctrl/Cmd/Shift or middle click: new tab
    a.addEventListener('click', (e) => {
      if (e.ctrlKey || e.metaKey || e.shiftKey) { newTab(t); return; }
      select(t.id === S.selected ? null : t.id);
    });
    a.addEventListener('auxclick', (e) => { if (e.button === 1) { e.preventDefault(); newTab(t); } });
    a.addEventListener('dblclick', () => openTicket(t));
    a.addEventListener('keydown', (e) => {
      if (e.target !== a || (e.key !== 'Enter' && e.key !== ' ')) return;
      e.preventDefault();
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) newTab(t);
      else if (e.key === 'Enter' && t.id === S.selected) openTicket(t);
      else select(t.id);
    });
    return a;
  }

  const newTab = (t) => window.open(recordUrl(t), '_blank', 'noopener');

  function select(id) {
    S.selected = id;
    if (id) myUserName().catch(() => {}); // for "Your reply" in the preview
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
    head.append(bubble(t.table), el('span', 'num', t.number));
    if (columnOf(t) !== 'done') {
      const pin = pinButton(t, 'pinbtn');
      pin.append(document.createTextNode(S.pins.has(t.id) ? 'Pinned' : 'Pin'));
      head.appendChild(pin);
    } else {
      x.style.marginLeft = 'auto';
    }
    head.appendChild(x);
    const dl = el('dl');
    [['Caller', t.caller], ['Group', t.group], ['Assigned to', t.assigneeName || 'Unassigned'], ['State', t.stateLabel],
      ['Priority', t.priorityLabel], ['Updated', ago(t.updated)]].forEach(([k, v]) => {
      if (!v) return;
      dl.append(el('dt', null, k), el('dd', null, v));
    });
    let reminder = null;
    if (columnOf(t) !== 'done' && columnOf(t) !== 'backlog') {
      reminder = el('div', 'reminder');
      const rs = reminderState(t);
      const info = el('span', `remind${rs ? ` -${rs}` : ''}`);
      info.innerHTML = CLOCK_ICON;
      info.append(!t.followUp ? 'No reminder' : `${rs === 'due' ? 'Due since' : 'Reminder'} ${fmtDate(t.followUp, true)}`);
      const setBtn = el('button', null, t.followUp ? 'Change' : 'Set reminder');
      setBtn.type = 'button';
      setBtn.addEventListener('click', () => remind(t));
      reminder.append(info, setBtn);
      if (t.followUp) {
        const clear = el('button', null, 'Clear');
        clear.type = 'button';
        clear.addEventListener('click', () => save(t, { [BOARD.reminderField]: '' }, '', null, `Reminder of ${t.number} cleared.`));
        reminder.appendChild(clear);
      }
    }
    const box = el('div', 'comment');
    box.append(el('span', 'by', 'Loading the latest message…'));
    const actions = el('div', 'actions');
    const openBtn = el('button', 'primary', 'Open ticket');
    openBtn.type = 'button';
    openBtn.addEventListener('click', () => openTicket(t));
    const tab = el('a', 'btn', 'New tab');
    tab.href = recordUrl(t);
    tab.target = '_blank';
    tab.rel = 'noopener';
    actions.append(openBtn, tab);
    aside.append(head, el('h3', null, t.title || '(no short description)'), dl);
    if (reminder) aside.appendChild(reminder);
    aside.append(box, actions);

    const show = (c) => {
      aside.__comment = c;
      box.textContent = '';
      if (!c) { box.append(el('span', 'by', 'No messages yet')); return; }
      const who = messageAuthor(t, c);
      const label = c.kind === 'request' ? 'Customer request' : c.kind === 'note' ? 'Work note'
        : who === 'caller' ? 'Reply from caller' : who === 'me' ? 'Your reply' : 'Reply to customer';
      box.className = `comment -${c.kind === 'note' ? 'note' : c.kind === 'request' || who === 'caller' ? 'caller' : 'reply'}`;
      box.append(el('span', 'by', [label, c.name, ago(c.at)].filter(Boolean).join(' · ')), el('div', 'txt', c.text || '–'));
    };
    if (comment !== undefined) show(comment);
    else lastMessage(t).then((c) => { if (aside.__id === t.id) show(c); });
  }

  const previewSig = (t) => [t.state, t.assignee, t.updated, t.callerActed, S.pins.has(t.id), t.followUp].join('|');

  // Who wrote a message: 'caller', 'me' or '' (someone else)
  function messageAuthor(t, c) {
    if ((c.user && c.user === t.callerUser) || (c.name && c.name === t.caller)) return 'caller';
    if ((c.user && c.user === userName) || (t.assignee === me() && c.name && c.name === t.assigneeName)) return 'me';
    return '';
  }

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

  // ticket: offer "Open ticket" (e.g. when ServiceNow refused a change)
  function toast(text, err, ticket) {
    const t = dlg().querySelector('.toast');
    t.innerHTML = CHECK_ICON;
    t.appendChild(el('span', null, text));
    if (ticket) {
      const b = el('button', null, 'Open ticket');
      b.type = 'button';
      b.addEventListener('click', () => openTicket(ticket));
      t.appendChild(b);
    }
    t.classList.toggle('-err', !!err);
    t.hidden = false;
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => { t.hidden = true; }, ticket ? 15000 : err ? 8000 : 4000);
  }

  // "Operation against file 'incident' was aborted by Business Rule 'X^<sys_id>'. Business Rule Stack: …"
  function readableError(msg) {
    const m = String(msg || '').match(/aborted by Business Rule '([^'^]+)/i);
    return m ? `ServiceNow refused the change (business rule “${m[1].trim()}”). Open the ticket to change it there.` : msg;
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
    await Promise.all([markReplied(all), loadMyGroups().catch(() => [])]);
    S.tickets = all;
    // pins are released when a ticket is done, and forgotten when it is no longer on the board
    // (the latter only after a complete load)
    const colOf = new Map(all.map((t) => [t.id, columnOf(t)]));
    const keep = [...S.pins].filter((id) => colOf.get(id) !== 'done' && (colOf.get(id) || (failed.length && !colOf.has(id))));
    if (keep.length !== S.pins.size) { S.pins = new Set(keep); store('pins', keep); }
    const movedKeep = Object.fromEntries(Object.entries(S.moved).filter(([id]) => colOf.get(id) !== 'done' && colOf.get(id) !== 'backlog'
      && (colOf.get(id) || (failed.length && !colOf.has(id)))));
    if (Object.keys(movedKeep).length !== Object.keys(S.moved).length) { S.moved = movedKeep; store('moved', movedKeep); }
    S.loading = false;
    const time = new Date().toLocaleTimeString('de-CH', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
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
      // choose the queue (assignment group) – a different group moves the ticket there
      const group = await askGroup(t);
      if (!group) return; // cancelled
      if (group.id !== t.groupId) {
        patch.assigned_to = me();
        patch.assignment_group = group.id;
        patch.work_notes = `[moved to ${group.name}]`; // a group change needs a work note
      }
      // the state is never set back to "New" (ServiceNow's state handling refuses that); a ticket on
      // hold is taken up again ("In Progress")
      if (t.cat === 'waiting') {
        const s = targetState(meta, 'progress');
        if (!s) { toast(`${type} has no "In Progress" state.`, true); return; }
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
      if (extra[BOARD.reminderField]) {
        await save(t, patch, '', col, `${t.number} is on hold until ${fmtDate(utc(extra[BOARD.reminderField]), true)}.`);
        return;
      }
    }
    await save(t, patch, COLUMNS.find((c) => c.id === col).title, col);
  }

  // Assignment and the other changes are saved one after the other: if ServiceNow refuses the
  // state change, the ticket is still assigned
  async function save(t, patch, colTitle, col, message) {
    S.busy = true;
    const cardEl = S.root && S.root.querySelector(`.card[data-id="${t.id}"]`);
    if (cardEl) cardEl.classList.add('-saving');
    // assignment (with a group change and its work note – like "Assign to me" on the ticket) first
    const ASSIGN = ['assigned_to', 'assignment_group', 'work_notes'];
    const first = {};
    const rest = {};
    Object.entries(patch).forEach(([k, v]) => { (('assigned_to' in patch && ASSIGN.includes(k)) ? first : rest)[k] = v; });
    const steps = [first, rest].filter((b) => Object.keys(b).length); // none: only the column changes
    let saved = 0;
    let ok = false;
    try {
      for (const body of steps) {
        const r = await api(`/api/now/table/${t.table}/${t.id}?sysparm_fields=state,assigned_to`, {
          method: 'PATCH', body: JSON.stringify(body),
        });
        // business rules may also refuse a change silently
        if (body.state && r && val(r.state) && val(r.state) !== body.state) throw new Error('ServiceNow did not change the state.');
        saved++;
      }
      // remember To-Do / In Progress (the state doesn't tell them apart)
      if (col) {
        if (col === 'todo' || col === 'progress') S.moved[t.id] = { col, at: Date.now() };
        else delete S.moved[t.id];
        store('moved', S.moved);
      }
      toast(message || `${t.number} moved to ${colTitle}.`);
      ok = true;
    } catch (e) {
      console.warn('[SN Case Layout] board: update failed:', e);
      const partial = saved && steps.length > 1 ? ' It is assigned to you, but its state was not changed.' : '';
      toast(`Could not update ${t.number}: ${readableError(e.message)}${partial}`, true, t);
    } finally {
      S.busy = false;
      await load();
    }
    return ok;
  }

  // The user's assignment groups (same rule as "Assign to me" in content.js) – loaded once
  let myGroups = null;
  async function loadMyGroups() {
    if (myGroups) return myGroups;
    const q = encodeURIComponent(`user=${me()}^group.active=true`);
    const rows = await api(`/api/now/table/sys_user_grmember?sysparm_limit=500&sysparm_display_value=all&sysparm_fields=group,group.name,group.type&sysparm_query=${q}`);
    myGroups = rows
      .filter((m) => /Assignment Group/i.test(dv(m['group.type'])))
      .map((m) => ({ id: val(m.group), name: dv(m['group.name']) }))
      .filter((g) => g.id)
      .sort((x, y) => x.name.localeCompare(y.name));
    return myGroups;
  }

  // Dialog for To-Do: the queue (assignment group); resolves to { id, name } or null when cancelled
  async function askGroup(t) {
    let groups = [];
    try {
      groups = await loadMyGroups();
    } catch (e) {
      console.warn('[SN Case Layout] board: groups could not be read:', e);
    }
    const current = { id: t.groupId, name: t.group || 'Current group' };
    const list = [current, ...groups.filter((g) => g.id !== t.groupId)];
    const member = new Set(groups.map((g) => g.id));
    return new Promise((resolve) => {
      const mine = t.assignee === me();
      const { form, err, finish } = openModal(t, 'Dropped on: To-Do', mine ? 'Move' : 'Assign to me', resolve, mine ? 'Move to To-Do' : 'Take the ticket');
      const l = el('label');
      const sel = el('select');
      list.filter((g) => g.id).forEach((g) => {
        const tag = g.id === t.groupId ? (member.has(g.id) ? ' (current)' : ' (current, not a member)') : '';
        sel.appendChild(new Option(g.name + tag, g.id, false, g.id === t.groupId));
      });
      l.append(el('span', null, 'Queue (assignment group)'), sel);
      const hint = el('div', 'hint', 'Another group moves the ticket there; the work note “[moved to …]” is added.');
      form.insertBefore(l, err);
      form.insertBefore(hint, err);
      form.addEventListener('submit', (e) => {
        e.preventDefault();
        const g = list.find((x) => x.id === sel.value);
        finish(g || current);
      });
      sel.focus();
    });
  }

  // Modal with the ticket header and the buttons Open ticket / Cancel / <okLabel>; the caller adds
  // the fields before ".err" and handles "submit". finish(result) closes it and resolves.
  // opts.noOpen: no "Open ticket" (the ticket is open already); opts.extra: [label, result] buttons
  function openModal(t, kicker, okLabel, resolve, title, opts = {}) {
    const modal = dlg().querySelector('.modal');
    modal.textContent = '';
    const form = el('form');
    form.noValidate = true;
    const sub = el('div', 'sub');
    sub.append(bubble(t.table), el('span', null, `${t.number} – ${t.title}`));
    form.append(el('div', 'kicker', kicker));
    if (title) form.appendChild(el('h3', null, title));
    form.appendChild(sub);
    const err = el('div', 'err');
    const actions = el('div', 'actions');
    const openBtn = el('button', 'open', 'Open ticket');
    openBtn.type = 'button';
    const cancel = el('button', null, 'Cancel');
    cancel.type = 'button';
    const ok = el('button', 'primary', okLabel);
    ok.type = 'submit';
    actions.appendChild(openBtn);
    if (opts.noOpen) openBtn.hidden = true;
    (opts.extra || []).forEach(([label, result], i) => {
      const b = el('button', i || !opts.noOpen ? null : 'open', label);
      b.type = 'button';
      b.addEventListener('click', () => finish(result));
      actions.appendChild(b);
    });
    actions.append(cancel, ok);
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
    modal.onmousedown = (e) => { if (e.target === modal) finish(null); };
    return { form, err, finish };
  }

  // Set, change or clear the reminder of a ticket: the Waiting dialog with the reminder required.
  // fromRecord: called from the ticket itself (no "Open ticket"). Resolves to true if it was saved.
  async function remind(t, fromRecord) {
    let meta;
    try {
      meta = await loadMeta(t.table);
    } catch (e) {
      toast(`Could not read the states of ${BOARD.tables[t.table].label}: ${e.message}`, true);
      return false;
    }
    const extra = await askDetails(t, 'waiting', meta, { reminder: true, noOpen: fromRecord });
    if (!extra) return false;
    if (extra.clear) return save(t, { [BOARD.reminderField]: '' }, '', null, `Reminder of ${t.number} cleared.`);
    const patch = { ...extra };
    if (t.assignee !== me()) patch.assigned_to = me();
    return save(t, patch, '', 'waiting', `${t.number} is on hold until ${fmtDate(utc(extra[BOARD.reminderField]), true)}.`);
  }

  // Reminder from the ticket form (button next to "Assigned to", content.js)
  window.__snclRemind = async (table, id) => {
    if (!BOARD.tables[table] || !id) return false;
    let t;
    try {
      const r = await api(`/api/now/table/${table}/${id}?sysparm_display_value=all&sysparm_exclude_reference_link=true&sysparm_fields=${TICKET_FIELDS.join(',')}`);
      t = toTicket(table, r);
    } catch (e) {
      toast(`Could not read the ticket: ${e.message}`, true);
      return false;
    }
    return remind(t, true);
  };

  // Quick picks for the reminder: tomorrow / in 3 days / next Monday at 08:00, in a week (same time)
  function reminderPicks() {
    const at8 = (d) => { d.setHours(8, 0, 0, 0); return d; };
    const day = (n) => { const d = new Date(); d.setDate(d.getDate() + n); return d; };
    const monday = day(((8 - new Date().getDay()) % 7) || 7);
    const week = day(7);
    week.setMinutes(Math.ceil(week.getMinutes() / 15) * 15, 0, 0); // same time, next quarter hour
    return [['Tomorrow 08:00', at8(day(1))], ['In 3 days', at8(day(3))], ['Next Monday', at8(monday)], ['In 1 week', week]];
  }

  // Date/time picker for reminders (the browser's own picker follows the browser language: Sunday
  // first, AM/PM): month calendar starting on Monday, past days disabled, hours 00–23, minutes in
  // 15-minute steps. Returns { el, get() → ms or NaN, set(Date), invalid(flag) }.
  function reminderPicker(initial) {
    const p2 = (n) => String(n).padStart(2, '0');
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    let day = null; // selected day (midnight)
    let month = new Date(today.getFullYear(), today.getMonth(), 1);
    const box = el('div', 'picker');
    const head = el('div', 'calhead');
    const prev = el('button', null, '‹');
    const next = el('button', null, '›');
    const title = el('span');
    [prev, next].forEach((b) => { b.type = 'button'; });
    prev.setAttribute('aria-label', 'Previous month');
    next.setAttribute('aria-label', 'Next month');
    head.append(prev, title, next);
    const grid = el('div', 'calgrid');
    const time = el('div', 'time');
    const hour = el('select');
    const minute = el('select');
    hour.setAttribute('aria-label', 'Hour');
    minute.setAttribute('aria-label', 'Minute');
    for (let h = 0; h < 24; h++) hour.appendChild(new Option(p2(h), String(h)));
    [0, 15, 30, 45].forEach((m) => minute.appendChild(new Option(p2(m), String(m))));
    hour.value = '8';
    const chosen = el('span', 'chosen');
    time.append(el('span', null, 'Time'), hour, el('span', null, ':'), minute, chosen);
    box.append(head, grid, time);

    const value = () => (day ? new Date(day.getFullYear(), day.getMonth(), day.getDate(), Number(hour.value), Number(minute.value)).getTime() : NaN);
    const update = () => {
      const v = value();
      chosen.textContent = Number.isFinite(v)
        ? `${['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][new Date(v).getDay()]} ${fmtDate(v, true)}`
        : 'Pick a day';
    };
    const draw = () => {
      title.textContent = month.toLocaleString('en', { month: 'long', year: 'numeric' });
      prev.disabled = month <= new Date(today.getFullYear(), today.getMonth(), 1);
      grid.textContent = '';
      ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su'].forEach((d) => grid.appendChild(el('span', 'dow', d)));
      const offset = (month.getDay() + 6) % 7; // Monday = 0
      for (let i = 0; i < offset; i++) grid.appendChild(el('span'));
      const days = new Date(month.getFullYear(), month.getMonth() + 1, 0).getDate();
      for (let d = 1; d <= days; d++) {
        const date = new Date(month.getFullYear(), month.getMonth(), d);
        const b = el('button', 'day', String(d));
        b.type = 'button';
        b.disabled = date < today;
        b.classList.toggle('-today', +date === +today);
        b.classList.toggle('-sel', !!day && +date === +day);
        b.classList.toggle('-weekend', date.getDay() === 0 || date.getDay() === 6);
        b.addEventListener('click', () => { day = date; box.classList.remove('-invalid'); draw(); });
        grid.appendChild(b);
      }
      update();
    };
    const set = (d) => {
      day = new Date(d.getFullYear(), d.getMonth(), d.getDate());
      month = new Date(d.getFullYear(), d.getMonth(), 1);
      hour.value = String(d.getHours());
      minute.value = String(Math.floor(d.getMinutes() / 15) * 15);
      box.classList.remove('-invalid');
      draw();
    };
    prev.addEventListener('click', () => { month = new Date(month.getFullYear(), month.getMonth() - 1, 1); draw(); });
    next.addEventListener('click', () => { month = new Date(month.getFullYear(), month.getMonth() + 1, 1); draw(); });
    hour.addEventListener('change', update);
    minute.addEventListener('change', update);
    if (initial) set(initial); else draw();
    return { el: box, get: value, set, has: () => !!day, invalid: (f) => box.classList.toggle('-invalid', !!f), focus: () => (grid.querySelector('.day.-sel') || grid.querySelector('.day:not([disabled])')).focus() };
  }

  // Dialog for Waiting / Done: target state and the fields ServiceNow asks for on the form (hold
  // reason; resolution code and notes), on Waiting a reminder and an optional reply to the customer.
  // opts.reminder: the reminder is required. Resolves to the fields to patch, or null when cancelled.
  function askDetails(t, col, meta, opts = {}) {
    const states = meta.states.filter((s) => s.cat === col);
    if (!states.length) {
      toast(`${BOARD.tables[t.table].label} has no matching state for ${col === 'done' ? 'Done' : 'Waiting'}.`, true);
      return Promise.resolve(null);
    }
    // a ticket that is already on hold keeps its state and hold reason as default
    const preferred = (t.cat === col && states.find((s) => s.value === t.state)) || targetState(meta, col);
    const LABELS = { hold: 'On hold reason', code: 'Resolution code', notes: 'Resolution notes', reply: 'Reply to customer' };
    const keys = col === 'waiting' ? ['hold', 'reply'] : ['code', 'notes'];
    const fields = keys.map((k) => meta.fields[k] && { key: k, ...meta.fields[k] }).filter(Boolean)
      .filter((f) => f.key === 'notes' || f.key === 'reply' || f.choices.length);

    return new Promise((resolve) => {
      const { form, err, finish } = openModal(t, opts.reminder ? 'Reminder' : `Dropped on: ${col === 'done' ? 'Done' : 'Waiting'}`,
        col === 'done' ? 'Resolve' : opts.reminder ? 'Set reminder' : 'Put on hold', resolve,
        col === 'done' ? 'Resolve ticket' : opts.reminder ? 'Put on hold until …' : 'Put ticket on hold',
        { noOpen: opts.noOpen, extra: opts.reminder && t.followUp ? [['Clear reminder', { clear: true }]] : [] });
      const inputs = {};
      const addField = (key, label, control, required, tag = 'label') => {
        const l = el(tag, 'field');
        const span = el('span', null, label);
        span.appendChild(required ? el('span', 'req', ' *') : el('span', 'opt', ' (optional)'));
        l.append(span, control);
        form.insertBefore(l, err);
        inputs[key] = control;
      };
      const select = (choices, selected, withNone) => {
        const s = el('select');
        if (withNone) s.appendChild(new Option('-- None --', ''));
        choices.forEach((c) => s.appendChild(new Option(c.label, c.value, false, c.value === selected)));
        return s;
      };
      // reminder: date/time with quick picks; the ticket comes back to "In Progress" then
      let picker = null;
      const addReminder = () => {
        const wrap = el('div');
        picker = reminderPicker(t.followUp > Date.now() ? new Date(t.followUp) : null);
        const quick = el('div', 'quick');
        reminderPicks().forEach(([label, d]) => {
          const b = el('button', null, label);
          b.type = 'button';
          b.addEventListener('click', () => picker.set(d));
          quick.appendChild(b);
        });
        wrap.style.cssText = 'display:flex;flex-direction:column;gap:8px';
        wrap.append(quick, picker.el);
        addField('reminder', 'Remind me on', wrap, !!opts.reminder, 'div'); // div: clicks in a label would hit its first button
      };
      if (col === 'waiting' && opts.reminder) addReminder(); // first when setting a reminder
      addField('state', 'State', select(states, preferred && preferred.value), true);
      fields.forEach((f) => {
        if (f.key === 'reply' && col === 'waiting' && !picker) addReminder(); // else before the reply
        const text = f.key === 'notes' || f.key === 'reply';
        const control = text ? el('textarea') : select(f.choices, f.key === 'hold' ? t.holdReason : '', true);
        addField(f.key, f.key === 'reply' ? LABELS.reply : f.label || LABELS[f.key], control, f.key !== 'reply');
      });
      if (col === 'waiting' && !picker) addReminder();
      // codes / notes are only needed when resolving or closing, not when cancelling
      const needed = () => col === 'waiting' ||
        !CANCEL_RE.test((states.find((s) => s.value === inputs.state.value) || {}).label || '');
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
        if (picker) {
          const at = picker.get();
          const invalid = (opts.reminder || picker.has()) && !(at > Date.now());
          picker.invalid(invalid);
          if (invalid) missing.unshift(picker.has() ? 'a reminder in the future' : 'Remind me on');
          else if (at) {
            out[BOARD.reminderField] = toUtcString(at);
            out.work_notes = `[Reminder: ${fmtDate(at, true)}]`;
          }
        }
        if (missing.length) { err.textContent = `Please fill in: ${missing.join(', ')}`; return; }
        finish(out);
      });
      if (opts.reminder && picker) picker.focus();
      else {
        const first = form.querySelector('select, textarea');
        if (first) first.focus();
      }
    });
  }

  /* ---------- Reminders ---------- */

  // Every BOARD.reminderCheckMs (and shortly after the workspace opens): my tickets on hold whose
  // reminder is due are set back to "In Progress" with a work note, and a notice lists them.
  // Only one workspace tab checks (timestamp in localStorage). A ticket whose update fails is not
  // retried in this tab.
  const reminderFailed = new Set();
  async function checkReminders() {
    if (!me() || !window.g_ck || location.pathname.startsWith('/now/nav/ui/classic/')) return;
    const last = readStored('reminderCheck', 0);
    if (Date.now() - last < BOARD.reminderCheckMs - 30000) return; // another tab checked
    store('reminderCheck', Date.now());
    const now = Date.now();
    const back = [];
    for (const table of Object.keys(BOARD.tables)) {
      let rows;
      try {
        const q = `active=true^assigned_to=${me()}^${BOARD.reminderField}ISNOTEMPTY`;
        rows = await api(`/api/now/table/${table}?sysparm_display_value=all&sysparm_exclude_reference_link=true&sysparm_limit=200` +
          `&sysparm_fields=sys_id,number,short_description,state,${BOARD.reminderField}&sysparm_query=${encodeURIComponent(q)}`);
      } catch (e) {
        continue; // no access to this table
      }
      for (const r of rows) {
        const t = { table, id: val(r.sys_id), number: dv(r.number), title: dv(r.short_description) };
        const due = utc(val(r[BOARD.reminderField]));
        if (!(due <= now) || now - due > BOARD.reminderAutoDays * 86400000 || reminderFailed.has(t.id)) continue;
        if (stateCategory(dv(r.state) || val(r.state)) !== 'waiting') continue;
        try {
          const meta = await loadMeta(table);
          const s = targetState(meta, 'progress');
          if (!s) continue;
          await api(`/api/now/table/${table}/${t.id}?sysparm_fields=state`, {
            method: 'PATCH', body: JSON.stringify({ state: s.value, work_notes: `[Reminder due: ${fmtDate(due, true)} – back to ${s.label}]` }),
          });
          back.push({ ...t, ok: true });
        } catch (e) {
          console.warn('[SN Case Layout] board: reminder could not reopen', t.number, e);
          reminderFailed.add(t.id);
          back.push({ ...t, ok: false, error: readableError(e.message) });
        }
      }
    }
    if (!back.length) return;
    if (isOpen()) {
      const ok = back.filter((x) => x.ok).map((x) => x.number);
      if (ok.length) toast(`Reminder due – back in progress: ${ok.join(', ')}`);
      back.filter((x) => !x.ok).forEach((x) => toast(`Reminder due for ${x.number}, but it could not be reopened: ${x.error}`, true, x));
      load();
    } else {
      reminderNotice(back);
    }
  }

  // Notice in the workspace (bottom right) when the board is closed
  function reminderNotice(items) {
    const P = PALETTES[boardTheme()];
    let n = document.getElementById('ext-sncl-reminders');
    if (!n) {
      n = document.createElement('div');
      n.id = 'ext-sncl-reminders';
      n.setAttribute('role', 'status');
      n.style.cssText = 'position:fixed;right:20px;bottom:20px;z-index:2147482500;width:340px;max-height:60vh;overflow:auto;' +
        `padding:12px 14px;border-radius:10px;background:${P.mantle};color:${P.text};border:1px solid ${P.surface1};` +
        'box-shadow:0 6px 24px rgba(0,0,0,.35);font:13px/1.4 Lato,Arial,sans-serif;display:flex;flex-direction:column;gap:8px;';
      const head = document.createElement('div');
      head.style.cssText = 'display:flex;align-items:center;gap:8px;font-weight:700;';
      head.innerHTML = CLOCK_ICON;
      head.appendChild(document.createTextNode('Reminders due'));
      const x = document.createElement('button');
      x.type = 'button';
      x.textContent = 'Close';
      x.style.cssText = `margin-left:auto;font:inherit;cursor:pointer;border-radius:6px;padding:2px 10px;border:1px solid ${P.surface1};background:transparent;color:${P.text};`;
      x.addEventListener('click', () => n.remove());
      head.appendChild(x);
      n.appendChild(head);
      document.body.appendChild(n);
    }
    items.forEach((it) => {
      const row = document.createElement('a');
      row.href = recordUrl(it);
      row.style.cssText = `display:block;text-decoration:none;color:${P.text};padding:6px 8px;border-radius:6px;background:${P.base};`;
      const b = document.createElement('b');
      b.textContent = it.number;
      row.append(b, document.createTextNode(` ${it.title}`));
      const s = document.createElement('div');
      s.style.cssText = `font-size:12px;color:${it.ok ? P.subtext1 : P.red};`;
      s.textContent = it.ok ? 'Back in progress' : `Could not be reopened: ${it.error}`;
      row.appendChild(s);
      n.appendChild(row);
    });
  }

  setTimeout(checkReminders, 20000);
  setInterval(checkReminders, 60000); // checks itself whether BOARD.reminderCheckMs have passed

  /* ---------- Open / close ---------- */

  function open() {
    if (!S.root) build();
    applyPalette();
    S.root.querySelector('.ov').hidden = false;
    load();
    clearInterval(S.timer);
    // refresh while open – not while a dialog is open or a card is being moved
    S.timer = setInterval(() => {
      if (document.visibilityState === 'visible' && !S.dragId && !S.busy && !modalOpen()) load();
    }, BOARD.refreshMs);
    S.root.querySelector('.search input').focus();
    syncNavButton();
  }

  function close() {
    clearInterval(S.timer);
    if (S.root) S.root.querySelector('.ov').hidden = true;
    syncNavButton();
  }

  // Mouse wheel: ServiceNow handles wheel events on the page itself, so they don't scroll the board.
  // While the board is open, wheel events over it scroll the nearest scrollable area inside it.
  function onWheel(e) {
    if (!isOpen() || !S.root) return;
    const path = e.composedPath();
    if (!path.includes(S.root.host)) return;
    const scale = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? window.innerHeight : 1;
    let dx = e.deltaX * scale;
    let dy = e.deltaY * scale;
    if (e.shiftKey && !dx) { dx = dy; dy = 0; }
    const canScroll = (n, x, y) => {
      if (!(n instanceof Element)) return false;
      const cs = getComputedStyle(n);
      if (y && /auto|scroll/.test(cs.overflowY) && n.scrollHeight > n.clientHeight) {
        if ((y < 0 && n.scrollTop > 0) || (y > 0 && n.scrollTop + n.clientHeight < n.scrollHeight - 1)) return true;
      }
      if (x && /auto|scroll/.test(cs.overflowX) && n.scrollWidth > n.clientWidth) {
        if ((x < 0 && n.scrollLeft > 0) || (x > 0 && n.scrollLeft + n.clientWidth < n.scrollWidth - 1)) return true;
      }
      return false;
    };
    e.preventDefault();
    e.stopPropagation();
    const target = path.slice(0, path.indexOf(S.root.host)).find((n) => canScroll(n, dx, dy));
    if (target) target.scrollBy({ left: dx, top: dy });
  }
  window.addEventListener('wheel', onWheel, { capture: true, passive: false });

  const isOpen = () => !!S.root && !S.root.querySelector('.ov').hidden;
  const toggle = () => (isOpen() ? close() : open());

  document.addEventListener('keydown', (e) => {
    if (e.altKey && e.shiftKey && e.code === 'KeyK') { e.preventDefault(); toggle(); return; }
    if (e.key === 'Escape' && isOpen() && !modalOpen()) close();
  }, true);

  // Popup → page (via bridge.js)
  window.addEventListener('message', (ev) => {
    const d = ev.data;
    if (ev.source !== window || !d || d.type !== 'sncl:open-board') return;
    open();
    window.postMessage({ type: 'sncl:open-board:result', nonce: d.nonce, ok: true }, location.origin);
  });

  /* ---------- New ticket ---------- */

  // Menu "New ticket" (navigation bar and board header): choose the type, then the workspace opens
  // the new record (/now/sow/record/<table>/-1) – through the workspace's own router (history +
  // popstate, opens a workspace tab as usual); if the workspace doesn't react, the page is loaded
  // at that address.
  // Types in the menu; a divider before the first entry with "group: 'itsm'"
  const NEW_TYPES = [
    { label: 'Incident', color: 'red', table: 'incident' },
    { label: 'UniBe Case', color: 'blue', table: 'sn_customerservice_unibe_case' },
    { label: 'ID Task', color: 'teal', table: 'u_id_task' },
    { label: 'Problem', color: 'peach', table: 'problem', group: 'itsm' },
    { label: 'Change', color: 'lavender', url: '/now/sow/create-change-request-page', group: 'itsm' },
    // Demands are UniBe Cases with the category "Idea / Demand" (preset through the record's query)
    { label: 'Demand', color: 'pink', table: 'sn_customerservice_unibe_case', group: 'itsm', preset: { field: 'category', label: /idea\s*\/\s*demand/i } },
  ].map((t) => ({ ...t, url: t.url || `/now/sow/record/${t.table}/-1` }));

  function newTicketMenu(anchor, side) {
    const root = dlg();
    let menu = root.querySelector('.newmenu');
    if (menu && !menu.hidden && menu.__anchor === anchor) { menu.hidden = true; return; }
    if (!menu) {
      menu = el('div', 'newmenu');
      menu.setAttribute('role', 'menu');
      menu.setAttribute('aria-label', 'New ticket');
      root.querySelector('.dlg').appendChild(menu);
      document.addEventListener('mousedown', (e) => {
        if (!menu.hidden && !e.composedPath().some((n) => n === menu || n === menu.__anchor)) menu.hidden = true;
      }, true);
      document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !menu.hidden) { e.stopPropagation(); menu.hidden = true; } }, true);
    }
    menu.__anchor = anchor;
    menu.textContent = '';
    menu.appendChild(el('div', 'head', 'New ticket'));
    NEW_TYPES.forEach((type, i) => {
      if (type.group && type.group !== (NEW_TYPES[i - 1] || {}).group) menu.appendChild(el('div', 'sep'));
      const b = el('button', null);
      b.type = 'button';
      b.setAttribute('role', 'menuitem');
      const dot = el('span', 'dot');
      dot.style.background = `var(--${type.color})`;
      b.append(dot, el('span', null, type.label));
      b.addEventListener('click', () => { menu.hidden = true; newTicket(type); });
      menu.appendChild(b);
    });
    const r = anchor.getBoundingClientRect();
    menu.style.top = `${Math.round(side === 'right' ? r.top : r.bottom + 6)}px`;
    menu.style.left = `${Math.round(side === 'right' ? r.right + 8 : r.right - 200)}px`;
    menu.hidden = false;
    menu.querySelector('button').focus();
  }

  // Choice value of a field by its label (UI metadata, else sys_choice); '' if not found
  async function choiceValue(table, field, labelRe) {
    let choices = [];
    try {
      const r = await api(`/api/now/ui/meta/${encodeURIComponent(table)}`);
      const cols = r && r.columns;
      const col = Array.isArray(cols) ? cols.find((c) => (c.name || c.element) === field) : cols && cols[field];
      choices = normChoices(col && col.choices);
    } catch (e) { /* fall back to sys_choice */ }
    if (!choices.length && BOARD.tables[table]) {
      try { choices = await sysChoices(table, field); } catch (e) { /* none */ }
    }
    const hit = choices.find((c) => labelRe.test(c.label));
    return hit ? hit.value : '';
  }

  async function newTicket(type) {
    const { table } = type;
    let { url } = type;
    close();
    if (type.preset) {
      const value = await choiceValue(table, type.preset.field, type.preset.label);
      if (value) {
        url += `/params/query/${encodeURIComponent(`${type.preset.field}=${value}`)}`;
        if (type.label === 'Demand') store('demandValue', value); // content.js shows "Demand" for these cases
      }
      else toast(`Category for ${type.label} not found – please choose it in the form.`, true);
    }
    const before = location.pathname;
    const forms = () => deepQueryAll('now-record-form-section-column-layout').filter((f) => f.offsetParent);
    const old = new Set(forms());
    const tabs = () => deepQueryAll('.sn-chrome-one-tab');
    const oldTabs = new Set(tabs());
    history.pushState(history.state, '', url);
    window.dispatchEvent(new PopStateEvent('popstate', { state: history.state }));
    // The workspace's router rewrites the address (…/-1_uid_<n>) and shows the new record; if
    // nothing happened after a moment, load the page at that address
    setTimeout(() => {
      // a new form of that table, or a new workspace tab (pages like the change wizard)
      const shown = forms().some((f) => !old.has(f) && (!table || f.table === table)) || tabs().some((t) => !oldTabs.has(t));
      if (!shown && (location.pathname === url || location.pathname === before)) location.assign(url);
    }, 3000);
  }

  /* ---------- Button in the left navigation bar ---------- */

  // The workspace's navigation bar on the left is a ServiceNow component that keeps re-rendering, so
  // the button is not inserted into it: it is placed (position: fixed) right below the bar's first
  // group of icons, in the same size and with the bar's colours. Setting "Board button in the
  // navigation bar" in the popup. Without a recognisable bar there is no button (Alt+Shift+K and the
  // popup still work).
  const NAV_BTN_ID = 'ext-sncl-board-nav';
  const NAV_NEW_ID = 'ext-sncl-new-nav';
  const PLUS_ICON = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"></path></svg>';
  const BOARD_ICON = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="4.5" height="16" rx="1.5"></rect><rect x="9.75" y="4" width="4.5" height="10" rx="1.5"></rect><rect x="16.5" y="4" width="4.5" height="13" rx="1.5"></rect></svg>';
  const v = (name, fb) => `rgb(var(--now-canvas-toolbar-button--${name}, ${fb}))`;
  const NAV_CSS = `
    .ext-sncl-nav {
      position: fixed; z-index: 2147482000; display: flex; align-items: center; justify-content: center;
      padding: 0; margin: 0; border: 0; border-radius: 50%; cursor: pointer; background: transparent;
      color: ${v('color', '255, 255, 255')};
    }
    .ext-sncl-nav:hover { background: ${v('background-color--hover', '60, 70, 80')}; color: ${v('color--focus', '255, 255, 255')}; }
    .ext-sncl-nav:focus-visible { outline: 2px solid ${v('border-color--active', '255, 255, 255')}; outline-offset: 1px; }
    .ext-sncl-nav.-active { background: ${v('background-color--active', '80, 90, 100')}; color: ${v('color--focus', '255, 255, 255')}; }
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
      if (/^ext-sncl/.test(b.id)) return false; // our own buttons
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
    return { left: last.left, top, width: last.width, height: last.height, gap, barRight: Math.max(...rects.map((r) => r.right)) };
  }

  function syncNavButton() {
    let b = document.getElementById(NAV_BTN_ID);
    let nb = document.getElementById(NAV_NEW_ID);
    const slot = boardButtonEnabled() && document.body && !location.pathname.startsWith('/now/nav/ui/classic/') ? navSlot() : null;
    if (!slot) {
      if (b) b.remove();
      if (nb) nb.remove();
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
      b.className = 'ext-sncl-nav';
      b.addEventListener('click', toggle);
      document.body.appendChild(b);
    }
    if (!nb) {
      nb = document.createElement('button');
      nb.id = NAV_NEW_ID;
      nb.type = 'button';
      nb.className = 'ext-sncl-nav';
      nb.innerHTML = PLUS_ICON;
      nb.title = 'New ticket';
      nb.setAttribute('aria-label', 'New ticket');
      nb.setAttribute('aria-haspopup', 'menu');
      nb.addEventListener('click', () => newTicketMenu(nb, 'right'));
      document.body.appendChild(nb);
    }
    const place = (el, top) => {
      const pos = `left:${Math.round(slot.left)}px;top:${Math.round(top)}px;width:${Math.round(slot.width)}px;height:${Math.round(slot.height)}px;`;
      if (el.__pos !== pos) { el.__pos = pos; el.style.cssText = pos; }
    };
    place(b, slot.top);
    place(nb, slot.top + slot.height + slot.gap);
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
