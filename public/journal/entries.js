'use strict';

const albumStore = sharedAlbum();
const query = new URLSearchParams(location.search);
const entryDialog = el('entry-dialog');
const form = el('entry-form');
let entries = [];
let places = [];
let contextPlace = null;
let editingEntry = null;
let requestId;
let page;
let busy = false;
let pendingAction;
let loaded = false;

function node(tag, text, className) {
  const item = document.createElement(tag);
  if (text) item.textContent = text;
  if (className) item.className = className;
  return item;
}

function button(text, handler, className) {
  const item = node('button', text, className);
  item.type = 'button';
  item.onclick = handler;
  return item;
}

function placeLink(entry) {
  const link = node(entry.placeId ? 'a' : 'span', entry.location, 'location-name');
  if (entry.placeId) link.href = '../places/?place=' + entry.placeId;
  return link;
}

function today() {
  const date = new Date();
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
}

function setBusy(value, {reading = false} = {}) {
  busy = value;
  // Navigation and the local album catalog can be used while the journal loads.
  for (const section of document.querySelector('main').children) {
    section.inert = value && !(reading && section.matches('#journal-tools, [data-readable]'));
  }
  el('access').disabled = value;
  el('refresh').setAttribute('aria-busy', String(value && reading));
  form.inert = value;
  if (!value && lockPending) lockAlbum();
}

function lockAlbum() {
  if (busy) {
    lockPending = true;
    return;
  }
  lockPending = false;
  pendingAction = null;
  setSession('');
  entryDialog.close();
  form.reset();
  if (loaded) paint();
}

function asEditor(action) {
  if (busy) return;
  if (canEdit()) return action();
  pendingAction = action;
  el('access').click();
}

unlock.addEventListener('close', () => { pendingAction = null; });
function afterLogin() {
  const action = pendingAction;
  pendingAction = null;
  if (loaded) paint();
  action?.();
}

function paint() {
  let visible = entries;
  const context = el('context');
  context.replaceChildren();
  context.hidden = !contextPlace;
  if (contextPlace) {
    visible = entries.filter(entry => entry.placeId === contextPlace.id);
    const all = node('a', pageName === 'coffee' ? '全部印章' : '全部歌曲');
    all.href = './';
    context.append(placeLink({placeId: contextPlace.id, location: contextPlace.name}), all);
  }
  el('empty').hidden = visible.length > 0;
  page.render(visible);
}

async function refreshEntries() {
  if (busy) return;
  setBusy(true, {reading: true});
  message('error', '');
  if (!loaded) message('status', '正在翻开这一页…');
  try {
    const [result, locations] = await Promise.all([albumStore.request(pageName), albumStore.places()]);
    entries = result.entries;
    places = locations;
    page.refreshed?.();
    contextPlace = places.find(place => place.id === query.get('place'));
    if (query.has('place') && !contextPlace) message('error', '这个地点已经移走了。');
    loaded = true;
    paint();
  } catch (reason) {
    message('error', reason.message);
  } finally {
    message('status', '');
    el('new-entry').disabled = !loaded;
    setBusy(false);
  }
}

function updateLocation() {
  const name = el('location').value.trim();
  const matches = places.filter(place => place.name === name);
  if (!matches.some(place => place.id === el('place').value)) {
    el('place').value = matches.length === 1 ? matches[0].id : '';
  }
  page.locationChanged?.();
}

el('place').onchange = () => {
  const place = places.find(item => item.id === el('place').value);
  el('location').value = place?.name || '';
  page.locationChanged?.();
};
el('location').oninput = updateLocation;

function openEntry(entry = null, defaults = {}) {
  asEditor(() => {
    editingEntry = entry;
    requestId = entry?.id || crypto.randomUUID();
    const item = entry || {
      date: today(), location: contextPlace?.name || '', placeId: contextPlace?.id, ...defaults
    };
    form.reset();
    message('form-error', '');
    el('delete-entry').hidden = !entry;
    el('entry-title').textContent = entry ? page.editTitle : el('new-entry').textContent;
    el('save-entry').textContent = entry ? '保存修改' : page.saveTitle;
    el('places-label').hidden = !places.length;
    el('place').replaceChildren(new Option('手写地点', ''), ...places.map(p => new Option(p.name, p.id)));
    el('place').value = item.placeId || '';
    for (const name of ['date', 'location', 'note']) el(name).value = item[name] || '';
    page.populate(item);
    updateLocation();
    entryDialog.showModal();
    entryDialog.scrollTop = 0;
    el(page.focus).focus({preventScroll: true});
  });
}

async function changeEntry(method, data, entry = editingEntry, submit = el('save-entry')) {
  if (busy || !canEdit()) return;
  const errorId = entryDialog.open ? 'form-error' : 'error';
  submit.setAttribute('aria-busy', 'true');
  setBusy(true);
  message(errorId, '');
  try {
    const path = entry ? pageName + '/' + entry.id : pageName;
    const payload = entry ? {...data, revision: entry.revision} : {...data, id: requestId};
    const {entry: saved} = await albumStore.request(path, method, payload);
    const id = entry?.id || requestId;
    entries = entries.filter(row => row.id !== id);
    if (saved) {
      entries.unshift(saved);
      entries.sort((a, b) => (b.date || today()).localeCompare(a.date || today()));
    }
    if (entryDialog.open) entryDialog.close();
    if (saved && contextPlace && saved.placeId !== contextPlace.id) {
      contextPlace = null;
      query.delete('place');
      history.replaceState(null, '', location.pathname);
      journalFrame?.dispatchEvent(new Event('journal-location'));
    }
    page.changed(saved, entry);
    paint();
  } catch (reason) {
    message(errorId, reason.message);
    el(errorId).scrollIntoView({block: 'nearest'});
  } finally {
    submit.removeAttribute('aria-busy');
    setBusy(false);
  }
}

form.onsubmit = event => {
  event.preventDefault();
  for (const field of form.querySelectorAll('input[required]')) {
    if (!field.value.trim()) {
      field.value = '';
      field.reportValidity();
      return;
    }
  }
  const data = Object.fromEntries(new FormData(form));
  data.placeId = el('place').value || null;
  page.collect(data);
  changeEntry(editingEntry ? 'PATCH' : 'POST', data);
};
el('delete-entry').onclick = () => {
  if (editingEntry && confirm(page.confirmDelete)) changeEntry('DELETE', {}, editingEntry, el('delete-entry'));
};
el('cancel-entry').onclick = () => entryDialog.close();
entryDialog.oncancel = event => { if (busy) event.preventDefault(); };
el('new-entry').onclick = () => openEntry();
el('refresh').onclick = refreshEntries;
document.addEventListener('visibilitychange', () => {
  if (editorToken && sessionExpiry(editorToken) <= Date.now()) lockAlbum();
});
window.addEventListener('pageshow', event => {
  if (!event.persisted) return;
  try {
    if ((sessionStorage.getItem(sessionName) || '') !== editorToken) return location.reload();
  } catch {}
  if (!entryDialog.open) refreshEntries();
});

async function startJournal(section) {
  page = section;
  await restoreSession();
  await refreshEntries();
}
