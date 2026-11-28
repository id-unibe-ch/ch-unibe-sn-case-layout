// Settings popup (also used as the options page). Changes are saved immediately and
// applied to open ServiceNow tabs via chrome.storage.onChanged (see bridge.js).
const $ = (id) => document.getElementById(id);
const typesBox = $('postTypes');

SNCL_POST_TYPES.forEach((t) => {
  const l = document.createElement('label');
  l.innerHTML = '<input type="checkbox"><span></span>';
  l.querySelector('input').value = t;
  l.querySelector('span').textContent = t;
  typesBox.appendChild(l);
});
const typeInputs = () => [...typesBox.querySelectorAll('input')];

function render(s) {
  $('theme').value = s.theme;
  $('boardButton').checked = !!s.boardButton;
  $('makeover').checked = !!s.makeover;
  $('descriptionAtBottom').checked = !!s.descriptionAtBottom;
  $('showEmailTab').checked = !!s.showEmailTab;
  $('startTab').value = s.startTab === 'comments' ? 'comments' : 'work_notes';
  $('markCallerReplies').checked = !!s.markCallerReplies;
  $('plainHighlights').checked = !!s.plainHighlights;
  $('groupLists').checked = !!s.groupLists;
  $('paneWidth').value = s.paneWidth;
  $('filterEnabled').checked = !!s.filterEnabled;
  $('enforcePrefs').checked = !!s.enforcePrefs;
  $('enforceEnglish').checked = !!s.enforceEnglish;
  typeInputs().forEach((i) => { i.checked = s.postTypes.includes(i.value); });
  updateState();
}

function updateState() {
  const on = $('filterEnabled').checked;
  const any = typeInputs().some((i) => i.checked);
  typesBox.classList.toggle('disabled', !on);
  const hint = $('filterHint');
  hint.classList.toggle('warn', on && !any);
  hint.textContent = on && !any ? 'Select at least one post type.' : 'Applied when a record opens.';
}

let timer;
function save() {
  updateState();
  const postTypes = typeInputs().filter((i) => i.checked).map((i) => i.value);
  const filterEnabled = $('filterEnabled').checked;
  if (filterEnabled && !postTypes.length) return; // don't save an empty filter
  let paneWidth = Math.round(Number($('paneWidth').value));
  if (!Number.isFinite(paneWidth) || paneWidth < 0) paneWidth = 0;
  chrome.storage.sync.set({ theme: $('theme').value, boardButton: $('boardButton').checked, makeover: $('makeover').checked, descriptionAtBottom: $('descriptionAtBottom').checked, showEmailTab: $('showEmailTab').checked, startTab: $('startTab').value, markCallerReplies: $('markCallerReplies').checked, plainHighlights: $('plainHighlights').checked, groupLists: $('groupLists').checked, paneWidth, filterEnabled, postTypes, enforcePrefs: $('enforcePrefs').checked, enforceEnglish: $('enforceEnglish').checked }, () => {
    $('status').textContent = 'Saved';
    clearTimeout(timer);
    timer = setTimeout(() => { $('status').textContent = ''; }, 1500);
  });
}

document.addEventListener('change', save);
$('paneWidth').addEventListener('input', () => { clearTimeout(save.t); save.t = setTimeout(save, 400); });
$('reset').addEventListener('click', () => { render(SNCL_DEFAULTS); save(); });

chrome.storage.sync.get(SNCL_STORAGE_QUERY, (s) => {
  const settings = snclSettings(s);
  render(settings);
  // settings from before 1.12: store the theme, drop the old "dark" flag
  if (s.theme == null) chrome.storage.sync.set({ theme: settings.theme }, () => chrome.storage.sync.remove('dark'));
});

// ---- Ticket board ----
$('openBoard').addEventListener('click', async () => {
  const hint = $('boardHint');
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const res = await chrome.tabs.sendMessage(tab.id, { type: 'sncl:open-board' });
    if (!res || !res.ok) throw new Error((res && res.error) || 'No answer');
    window.close();
  } catch (e) {
    hint.textContent = await connectionHint(e);
  }
});

// ---- Predefined lists ----
const listsBox = $('lists');
SNCL_LISTS.forEach((l, i) => {
  if (l.category && l.category !== (SNCL_LISTS[i - 1] || {}).category) {
    const h = document.createElement('div');
    h.className = 'cat';
    h.textContent = l.category;
    listsBox.appendChild(h);
  }
  const lab = document.createElement('label');
  lab.innerHTML = '<input type="checkbox" checked><span></span><span class="state"></span>';
  lab.querySelector('input').value = l.id;
  lab.querySelector('span').textContent = l.title;
  listsBox.appendChild(lab);
});
// list checkboxes must not trigger the settings auto-save
listsBox.addEventListener('change', (e) => e.stopPropagation());

$('addLists').addEventListener('click', async () => {
  const boxes = [...listsBox.querySelectorAll('input')];
  const ids = boxes.filter((b) => b.checked).map((b) => b.value);
  const hint = $('listsHint');
  if (!ids.length) { hint.textContent = 'Select at least one list.'; return; }
  const btn = $('addLists');
  btn.disabled = true;
  hint.textContent = 'Adding…';
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const res = await chrome.tabs.sendMessage(tab.id, { type: 'sncl:add-lists', ids, group: $('groupLists').checked });
    if (!res || !res.ok) throw new Error((res && res.error) || 'No answer');
    boxes.forEach((b) => {
      const st = b.parentElement.querySelector('.state');
      const r = res.results[b.value];
      if (!r) return;
      st.textContent = { added: 'added', exists: 'already there', updated: 'updated' }[r] || r;
      st.className = 'state ' + (['added', 'exists', 'updated'].includes(r) ? 'ok' : 'err');
    });
    // new lists only show up after a reload of the ServiceNow page
    if (Object.values(res.results).some((r) => r === 'added' || r === 'updated')) {
      hint.textContent = 'Done. Reloading the ServiceNow page…';
      chrome.tabs.reload(tab.id);
    } else {
      hint.textContent = 'Done. No lists added or changed.';
    }
  } catch (e) {
    hint.textContent = await connectionHint(e);
  } finally {
    btn.disabled = false;
  }
});

// Delete all imported lists ("SN: …") – needs a second click within 4 s to confirm
$('removeLists').addEventListener('click', async () => {
  const btn = $('removeLists');
  const hint = $('listsHint');
  if (!btn.dataset.armed) {
    btn.dataset.armed = '1';
    btn.textContent = 'Click again to delete';
    setTimeout(() => { delete btn.dataset.armed; btn.textContent = 'Remove SN: lists'; }, 4000);
    return;
  }
  delete btn.dataset.armed;
  btn.textContent = 'Remove SN: lists';
  btn.disabled = true;
  hint.textContent = 'Removing…';
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const res = await chrome.tabs.sendMessage(tab.id, { type: 'sncl:remove-lists' });
    if (!res || !res.ok) throw new Error((res && res.error) || 'No answer');
    listsBox.querySelectorAll('.state').forEach((st) => { st.textContent = ''; st.className = 'state'; });
    const failed = res.failed.length ? ` Could not remove: ${res.failed.join(', ')}.` : '';
    if (res.removed) {
      hint.textContent = `Removed ${res.removed} list(s).${failed} Reloading the ServiceNow page…`;
      chrome.tabs.reload(tab.id);
    } else {
      hint.textContent = `No SN: lists found.${failed}`;
    }
  } catch (e) {
    hint.textContent = await connectionHint(e);
  } finally {
    btn.disabled = false;
  }
});

// ---- Layout snapshot (development) ----
$('snapshot').addEventListener('click', async () => {
  const hint = $('snapshotHint');
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const res = await chrome.tabs.sendMessage(tab.id, { type: 'sncl:snapshot' });
    if (!res || !res.ok) throw new Error((res && res.error) || 'No answer');
    const kind = (res.text.match(/^path: \/now\/[^/]+\/([^/]+)/m) || [])[1] || 'page';
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([res.text], { type: 'text/plain' }));
    a.download = `sn-layout-${kind}-${new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '')}.txt`;
    a.click();
    hint.textContent = `Saved ${a.download} (${Math.round(res.text.length / 1024)} KB).`;
  } catch (e) {
    hint.textContent = await connectionHint(e);
  }
});

// "Receiving end does not exist": no content script in the tab – either it isn't a ServiceNow tab, or
// the tab was opened before the extension was (re)loaded and needs a reload
async function connectionHint(e) {
  if (!/Receiving end does not exist|Could not establish/.test(e.message)) return e.message;
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab && /^https:\/\/serviceportal\.unibe\.ch\/now\//.test(tab.url || '')) {
      return 'Please reload this ServiceNow tab (F5) – the extension was updated after the tab was opened.';
    }
  } catch (x) { /* no tab info */ }
  return 'Please open a ServiceNow workspace tab (serviceportal.unibe.ch) and try again.';
}
