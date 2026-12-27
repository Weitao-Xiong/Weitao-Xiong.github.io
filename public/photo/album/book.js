'use strict';

const localAlbum = (() => {
  // Keep large blobs separate so listing and rearranging only read metadata.
  let connection;
  function openAlbum() {
    return new Promise((resolve, reject) => {
      const open = indexedDB.open('christmas-memories', ALBUM_API_BASE ? undefined : 2);
      open.onupgradeneeded = event => {
        if (!event.oldVersion) {
          const photos = open.result.createObjectStore('photos', { keyPath: 'id' });
          photos.createIndex('position', 'position');
          open.result.createObjectStore('images');
        }
        if (open.result.version === 2) open.result.createObjectStore('places', { keyPath: 'id' });
      };
      open.onblocked = () => reject(error('请关闭其他打开相册的标签页后重试。', 409));
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const db = open.result;
        db.onversionchange = () => { db.close(); connection = null; };
        db.onclose = () => { connection = null; };
        resolve(db);
      };
    });
  }

  // Schedule dependent writes during the read callback, inside the same transaction.
  async function transact(mode, read, apply = value => value) {
    try {
      connection ??= openAlbum();
      const db = await connection;
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(db.objectStoreNames, mode);
        const photos = tx.objectStore('photos');
        const images = tx.objectStore('images');
        const places = db.objectStoreNames.contains('places') && tx.objectStore('places');
        let result;
        tx.oncomplete = () => resolve(result);
        tx.onabort = () => reject(tx.error);
        const query = read(photos, images, places);
        query.onsuccess = () => {
          try {
            result = apply(query.result, photos, images, places);
          } catch (reason) {
            tx.abort();
            reject(reason);
          }
        };
      });
    } catch (reason) {
      if (reason?.status) throw reason;
      if (reason?.name === 'QuotaExceededError') throw error('这台设备空间不足，请腾出一些空间后再试。', 507);
      connection = null;
      throw error('无法读写本机相册，请用允许保存数据的浏览器打开。');
    }
  }

  const readAll = photos => photos.index('position').getAll();
  return {
    shared: false,
    list: () => transact('readonly', readAll),
    finishImport(id) {
      return transact('readwrite', photos => photos.get(id), (photo, photos, images) => {
        if (photo?.staged) {
          photos.delete(id);
          images.delete(id);
        } else if (photo) photos.put({...photo, imported: true});
      });
    },
    image(id) {
      return transact('readonly', (_, images) => images.get(id), blob => {
        if (!blob) throw missing();
        return blob;
      });
    },
    add(file, id, staged = false) {
      return transact('readwrite', readAll, (rows, photos, images) => {
        const saved = rows.find(photo => photo.id === id);
        if (saved) return saved;
        const photo = {
          id, staged, caption: '', date: '', wide: 0, createdAt: new Date().toISOString(),
          position: rows.length ? rows[rows.length - 1].position + 1 : 0
        };
        photos.add(photo);
        images.add(file, id);
        return photo;
      });
    },
    update(id, changes) {
      return transact('readwrite', photos => photos.get(id), (photo, photos) => {
        if (!photo) throw missing();
        if (changes.caption !== undefined) photo.caption = changes.caption;
        if (changes.date !== undefined) photo.date = changes.date;
        if (changes.wide !== undefined) photo.wide = Number(changes.wide);
        photos.put(photo);
        return photo;
      });
    },
    order(ids) {
      return transact('readwrite', readAll, (rows, photos) => {
        const byId = new Map(rows.map(photo => [photo.id, photo]));
        if (ids.length !== rows.length || new Set(ids).size !== ids.length || ids.some(id => !byId.has(id))) {
          throw error('相册刚刚有改动，请刷新后重新排序。', 409);
        }
        return ids.map((id, position) => {
          const photo = byId.get(id);
          photo.position = position;
          photos.put(photo);
          return photo;
        });
      });
    },
    remove(id) {
      return transact('readwrite', (_, __, places) => places.getAll(), (rows, photos, images, places) => {
        for (const place of rows) {
          if (place.photoIds.includes(id)) places.put({...place, photoIds: place.photoIds.filter(value => value !== id)});
        }
        photos.delete(id);
        images.delete(id);
      });
    },
    places() {
      return transact('readonly', (_, __, places) => places.getAll(), rows => rows.sort((a, b) => b.created - a.created));
    },
    addPlace(data) {
      return transact('readwrite', (_, __, places) => places.get(data.id), (saved, photos, images, places) => {
        if (saved) return saved;
        const place = {...data, created: Date.now(), photoIds: []};
        places.add(place);
        return place;
      });
    },
    updatePlace(id, changes) {
      return transact('readwrite', (_, __, places) => places.get(id), (place, photos, images, places) => {
        if (!place) throw error('这个地点已被移除，请刷新地图。', 404);
        const {add = [], remove = [], ...fields} = changes;
        const ids = new Set(place.photoIds);
        for (const photoId of add) ids.add(photoId);
        for (const photoId of remove) ids.delete(photoId);
        const updated = {...place, ...fields, photoIds: [...ids]};
        places.put(updated);
        return updated;
      });
    },
    removePlace(id) {
      return transact('readwrite', (_, __, places) => places.delete(id));
    }
  };
})();

const albumStore = ALBUM_API_BASE ? sharedAlbum() : localAlbum;
const gallery = el('gallery');
const viewer = el('viewer');
const full = el('full');
const photoStrip = el('photo-strip');
const embedded = window.parent !== window && new URLSearchParams(location.search).has('embedded');
const photosById = new Map();
let photos = [];
let waitingForAlbum = false;
let reconnectPending = false;
let choosingLocal = false;
let busy = false;
let uploading = false;
let transferTimer;
let arranging = false;
let selected = null;
let current = null;
let detailPlaces = null;
let deleteSource;
let view = pageName === 'places' ? 'map' : 'all';
let places = [];
let plansOnly = false;
let drawing = false;
let detailMusic = null;
const entryQuery = new URLSearchParams(location.search);
const monthList = el('month-list');
const monthPicker = el('month-picker');
let selectedMonth = entryQuery.get('month');
let calendarMonth;
let dayPhotos = null;
let atlas;
let activePlace = null;
let draft = null;
let picked = null;
let photoToPin = null;
let visiblePhotos = [];
let searchPlaces;
let searchFrame;
let searching = false;

// Never reuse a preview for an original download, or keep an original in a public view.
function clearPrints() {
  for (const print of photosById.values()) removePrint(print);
  photosById.clear();
}

function lockAlbum() {
  if (busy) {
    lockPending = true;
    return;
  }
  lockPending = false;
  setSession('');
  if (viewer.open) viewer.close();
  if (review.open) review.close();
  clearFullImage();
  clearPrints();
  if (!pendingUploads.length) dismissTransfer();
  arranging = false;
  selected = picked = draft = photoToPin = null;
  el('capture-hint').hidden = true;
  el('capture-text').textContent = '';
  el('capture-source').replaceChildren();
  el('nearby-list').replaceChildren();
  plansOnly = drawing = false;
  places = places.filter(place => !place.planned);
  for (const place of places) delete place.note;
  activePlace = places.find(place => place.id === activePlace?.id);
  el('place-editor').reset();
  el('saved-note').textContent = '';
  el('place-title').textContent = '';
  el('place-list').replaceChildren();
  atlas?.clear();
  el('import-local').hidden = true;
  message('local-note', '');
  if (!el('first').hidden) {
    render();
    if (view === 'map' && !activePlace) atlas.overview();
  }
}

document.addEventListener('contextmenu', event => {
  if (!canEdit() && event.target.closest('.snapshot, .photo-day, #image-view')) event.preventDefault();
});

async function afterLogin() {
  clearPrints();
  if (view === 'map') {
    plansOnly = unlock.dataset.action === 'plans';
    if (plansOnly) activePlace = null;
    await refresh('map', photoToPin);
  } else if (el('first').hidden) await refresh();
  else {
    render();
    if (view === 'all') await offerImport();
  }
}

function setBusy(value, {reading = false} = {}) {
  busy = value;
  el('views').inert = value && !reading;
  el('refresh').setAttribute('aria-busy', String(value && reading));
  gallery.inert = value && !uploading;
  el('photo-filter').disabled = value;
  monthPicker.disabled = value;
  for (const button of document.querySelectorAll('button:not(#gallery *)')) {
    const available = uploading && (button.classList.contains('photo-day') ||
      ['close', 'prev', 'next', 'recover', 'retry-places', 'share'].includes(button.id));
    button.disabled = value && !available;
  }
  el('editor').inert = value;
  el('footprints').inert = value;
  if (!value && picked) updatePickCount();
  if (!value && lockPending) lockAlbum();
}

async function showError(reason, retry) {
  message('status', '');
  if (viewer.open) {
    message('edit-error', reason.message);
    el('edit-error').scrollIntoView({block: 'nearest'});
    return;
  }
  waitingForAlbum = albumStore.shared && el('first').hidden && [0, 408, 502, 503, 504].includes(reason.status);
  const offline = waitingForAlbum && !navigator.onLine;
  message('error', offline ? '网络断开了，连上后会自动翻开相册。' : reason.message);
  if (reason.status === 401) retry = null;
  el('retry').hidden = !retry;
  el('retry').onclick = retry;
  el('stage-local').hidden = !waitingForAlbum || !canEdit();
  if (waitingForAlbum && canEdit()) await showLocalNote();
  el('error').scrollIntoView({block: 'nearest'});
}

async function run(action, retry, {allowBrowsing = false, reading = false, submit} = {}) {
  if (busy) return;
  waitingForAlbum = false;
  choosingLocal = false;
  el('stage-local').hidden = true;
  message('local-note', '');
  uploading = allowBrowsing;
  submit?.setAttribute('aria-busy', 'true');
  setBusy(true, {reading});
  message('status', '');
  message('error', '');
  message('edit-error', '');
  el('retry').hidden = true;
  el('retry').onclick = null;
  try {
    await action();
  } catch (reason) {
    await showError(reason, reason.status === 409 ? () => refresh() : retry);
  } finally {
    uploading = false;
    submit?.removeAttribute('aria-busy');
    setBusy(false);
    if (searchPlaces?.dirty && !viewer.open) render();
    if (reconnectPending) reconnect();
  }
}

function refresh(next = view, pin = null, restore = null) {
  return run(async () => {
    message('status', next === 'map' ? '正在展开地图…' : '正在翻开相册…');
    const [rows, locations] = await Promise.all([
      albumStore.list(),
      next === 'all' ? [] : albumStore.places(next === 'map' && canEdit()),
      next === 'map' ? loadAtlas() : null
    ]);
    const ids = new Set(rows.map(photo => photo.id));
    if (pin && pin.ids.some(id => !ids.has(id))) throw missing();
    const switching = view !== next || !!pin;
    if (switching && !pendingUploads.length) dismissTransfer();
    if (switching && !restore) resetSearch();
    photos = rows;
    places = locations;
    if (pin || next !== 'map' || !canEdit()) plansOnly = false;
    drawing = false;
    detailMusic = null;
    activePlace = switching ? null : places.find(place =>
      place.id === activePlace?.id && (!plansOnly || place.planned));
    view = next;
    photoToPin = pin;
    draft = picked = null;
    selected = null;
    if (switching) arranging = false;
    if (restore?.locations && view === 'all') {
      searching = true;
      el('photo-filter').value = restore.query;
      searchPlaces = restore.locations;
    }
    if (restore) picked = new Set(restore.ids);
    if (searching && !restore) findPlaces();
    if (el('first').hidden) {
      const linkedPhoto = photos.find(photo => photo.id === entryQuery.get('photo'));
      if (linkedPhoto && view === 'all') selectedMonth = monthOf(linkedPhoto);
      document.querySelector('main').append(el('feedback'));
      el('first-note').hidden = el('first').hidden = false;
    }
    render();
    if (switching) window.scrollTo(0, 0);
    if (view === 'map' && !activePlace) atlas.overview();
    if (pin && !pin.points && canEdit()) findCapturePoints(pin);
    message('status', '');
    if (albumStore.shared && next === 'all') await offerImport();
  }, () => refresh(next, pin, restore), {reading: true});
}

async function offerImport() {
  const button = el('import-local');
  if (!canEdit()) return;
  const originals = await localAlbum.list().catch(() => []);
  const pending = originals.filter(photo => !photo.imported);
  const staged = pending.filter(photo => photo.staged);
  button.hidden = !pending.length;
  if (staged.length) {
    button.textContent = '查看本机暂存的 ' + staged.length + ' 张照片';
    button.onclick = () => reviewStaged(staged);
    return;
  }
  button.textContent = '将本机的 ' + pending.length + ' 张照片加入共享相册';
  button.onclick = () => {
    if (!confirm('这 ' + pending.length + ' 张照片和说明将对你们两人可见。本机仍会保留一份。确认加入吗？')) return;
    upload(pending.map(original => ({id: original.id, original})));
  };
}

const review = el('staged-review');
const previews = el('staged-photos');
const previewObserver = new IntersectionObserver(entries => {
  for (const entry of entries) {
    if (!entry.isIntersecting) continue;
    const img = entry.target;
    previewObserver.unobserve(img);
    localAlbum.image(img.dataset.id).then(file => {
      if (img.isConnected) img.src = URL.createObjectURL(file);
    }).catch(() => {
      if (!img.isConnected) return;
      img.alt = '照片暂时打不开';
      const input = img.nextElementSibling;
      input.checked = false;
      input.onchange();
    });
  }
}, {root: previews, rootMargin: '150px'});

function reviewStaged(staged) {
  clearStagedReview();
  const selected = new Set(staged);
  function updateSelection() {
    el('share-local').textContent = '加入相册 · ' + selected.size + ' 张';
    el('share-local').disabled = el('discard-local').disabled = !selected.size;
  }
  for (const [index, original] of staged.entries()) {
    const label = document.createElement('label');
    const img = new Image();
    img.alt = '暂存照片 ' + (index + 1);
    img.dataset.id = original.id;
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.checked = true;
    input.onchange = () => {
      if (input.checked) selected.add(original);
      else selected.delete(original);
      updateSelection();
    };
    label.append(img, input);
    previews.append(label);
    previewObserver.observe(img);
  }
  updateSelection();
  el('later').onclick = () => review.close();
  el('share-local').onclick = () => {
    review.close();
    upload(staged.filter(photo => selected.has(photo)).map(original => ({id: original.id, original})));
  };
  el('discard-local').onclick = () => {
    if (!confirm('从这个浏览器移除选中的 ' + selected.size + ' 张暂存照片吗？')) return;
    review.close();
    run(async () => {
      try {
        for (const photo of selected) await localAlbum.finishImport(photo.id);
      } finally {
        await offerImport();
      }
    });
  };
  review.showModal();
  previews.scrollTop = 0;
}
function clearStagedReview() {
  previewObserver.disconnect();
  for (const img of review.querySelectorAll('img[src]')) URL.revokeObjectURL(img.src);
  previews.replaceChildren();
  el('share-local').onclick = el('discard-local').onclick = null;
}
review.onclose = () => { if (!review.open) clearStagedReview(); };

async function showLocalNote(saved = 0, failure = '') {
  let count = saved;
  if (canEdit()) {
    const local = await localAlbum.list().catch(() => null);
    if (local) count = local.filter(photo => photo.staged).length;
  }
  const note = count ? '本机已暂存 ' + count + ' 张，等你确认后再共享。' : '照片只留在这个浏览器里，等你确认后再共享。';
  message('local-note', failure ? failure + ' ' + note : note);
}

el('stage-local').onclick = () => {
  choosingLocal = true;
  el('local-files').click();
};
el('local-files').oncancel = () => {
  choosingLocal = false;
  if (reconnectPending) reconnect();
};
el('local-files').onchange = async event => {
  choosingLocal = false;
  const files = Array.from(event.target.files);
  event.target.value = '';
  if (!files.length || busy || !waitingForAlbum) {
    if (reconnectPending) reconnect();
    return;
  }
  setBusy(true);
  window.addEventListener('beforeunload', guardUpload);
  let saved = 0;
  let failure = '';
  try {
    for (const [index, file] of files.entries()) {
      message('local-note', '正在暂存 ' + (index + 1) + ' / ' + files.length + ' 张…');
      try {
        await localAlbum.add(await photoFile(file), crypto.randomUUID(), true);
        saved++;
      } catch (reason) {
        failure = reason.message;
        if (reason.status !== undefined) break;
      }
    }
    await showLocalNote(saved, failure && (files.length - saved) + ' 张未存入。' + failure);
  } finally {
    window.removeEventListener('beforeunload', guardUpload);
    setBusy(false);
    if (reconnectPending) reconnect();
  }
};

function formattedDate(date) {
  if (!date) return '';
  const [year, month, day] = date.split('-');
  return year + ' 年 ' + Number(month) + ' 月 ' + Number(day) + ' 日';
}

// A print, the viewer and any download share the same in-flight request.
function imageFile(print) {
  if (print.file) return print.file;
  print.fetching ??= albumStore.image(print.node.dataset.id).finally(() => { print.fetching = null; });
  return print.fetching;
}

async function loadImage(id, retry = 0) {
  const print = photosById.get(id);
  if (!print || print.loading || print.url) return;
  print.loading = true;
  const img = print.img;
  img.alt = '正在取照片…';
  try {
    const file = await imageFile(print);
    if (!print.node.isConnected) return;
    print.file = file;
    print.url = URL.createObjectURL(file);
    img.src = print.url;
    await img.decode();
    if (!print.node.isConnected) return;
    if (print.pin && !print.pin.url) print.pin.image.src = print.url;
    img.alt = print.note.textContent || '相册里的照片';
    if (current === id && viewer.open) showFullImage(print);
  } catch (reason) {
    if (!print.node.isConnected) return;
    if (reason.status === 503 && retry < 2) {
      img.alt = '照片正在同步…';
      setTimeout(() => {
        if (print.node.isConnected) loadImage(id, retry + 1);
      }, 31000);
      return;
    }
    URL.revokeObjectURL(print.url);
    print.url = print.file = null;
    img.removeAttribute('src');
    img.alt = '轻点重新加载';
    if (current === id) {
      clearFullImage();
      el('failure').hidden = false;
    }
  } finally {
    print.loading = false;
    if (viewer.open && photoStrip.classList.contains('paging') && current !== id) showNeighbors();
  }
}

// Leave connections free for the opened photo, its notes and page navigation.
// A tap calls loadImage directly, ahead of speculative gallery work.
const queuedPrints = new Set();
const galleryLimit = navigator.connection?.saveData ? 1 : 3;
let activePrints = 0;
function fetchNearby() {
  if (document.hidden) return;
  for (const node of queuedPrints) {
    if (activePrints >= galleryLimit) break;
    queuedPrints.delete(node);
    nearby.unobserve(node);
    if (!node.isConnected || node.closest('[hidden]')) continue;
    activePrints++;
    const request = node.classList.contains('photo-day') ? loadPin(node) : loadImage(node.dataset.id);
    request.finally(() => {
      activePrints--;
      fetchNearby();
    });
  }
}
const nearby = new IntersectionObserver(entries => {
  for (const entry of entries) {
    if (entry.isIntersecting) queuedPrints.add(entry.target);
    else queuedPrints.delete(entry.target);
  }
  fetchNearby();
}, {rootMargin: navigator.connection?.saveData ? '60px' : '280px'});
document.addEventListener('visibilitychange', fetchNearby);

function makePrint(id) {
  const node = document.createElement('figure');
  node.className = 'print';
  node.dataset.id = id;
  const button = document.createElement('button');
  button.className = 'snapshot';
  const img = new Image();
  img.decoding = 'async';
  const note = document.createElement('span');
  note.className = 'note';
  const date = document.createElement('span');
  date.className = 'date';
  button.append(img, note, date);
  const resize = document.createElement('button');
  resize.className = 'resize';
  node.append(button, resize);
  button.onclick = () => {
    if (busy && !uploading) return;
    if (picked) {
      if (picked.has(id)) picked.delete(id);
      else picked.add(id);
      button.setAttribute('aria-pressed', String(picked.has(id)));
      message('batch-error', '');
      updatePickCount();
    } else if (arranging) arrange(id);
    else openPhoto(id);
  };
  resize.onclick = () => run(async () => {
    const photo = photos.find(item => item.id === id);
    Object.assign(photo, await albumStore.update(id, {wide: !photo.wide}));
    render();
    resize.scrollIntoView({block: 'nearest'});
  });
  return {node, button, img, note, date, resize};
}

function monthOf(photo) {
  return photo.date?.slice(0, 7) || 'undated';
}

function selectMonth(key) {
  selectedMonth = key;
  if (pageName !== 'photo' || location.protocol === 'file:') return;
  const url = new URL(location.href);
  url.searchParams.delete('photo');
  url.searchParams.set('month', key);
  history.replaceState(history.state, '', url);
  journalFrame?.dispatchEvent(new Event('journal-location'));
}

function turnToMonth(key) {
  if (!key || busy || key === selectedMonth) return;
  const trigger = document.activeElement;
  selectMonth(key);
  render();
  if (monthList.hidden) return;
  if (trigger.hidden) monthPicker.focus({preventScroll: true});
  if (!reducedMotion.matches) {
    el('month-days').animate([{opacity: .6, transform: 'translateY(3px)'}, {opacity: 1, transform: 'none'}],
      {duration: 150, easing: 'ease-out'});
  }
}

el('calendar-tab').onclick = () => turnToMonth(calendarMonth);
el('all-months').onclick = () => turnToMonth('all');
el('undated').onclick = () => turnToMonth('undated');
monthPicker.onchange = () => turnToMonth(monthPicker.value);
el('older-month').onclick = el('newer-month').onclick = event => turnToMonth(event.currentTarget.value);

function makePin(id) {
  const button = document.createElement('button');
  button.className = 'photo-day';
  button.dataset.id = id;
  button.setAttribute('aria-haspopup', 'dialog');
  const date = document.createElement('time');
  const paper = document.createElement('span');
  paper.className = 'calendar-print';
  const image = new Image();
  image.alt = '';
  image.decoding = 'async';
  image.draggable = false;
  const count = document.createElement('small');
  paper.append(image, count);
  button.append(date, paper);
  return {button, image, date, count};
}

async function loadPin(button) {
  const print = photosById.get(button.dataset.id);
  const pin = print.pin;
  // Reuse the gallery request. Calendar-only thumbnails never need an original.
  if (!albumStore.shared || !canEdit() || print.file || queuedPrints.has(print.node)) {
    return loadImage(button.dataset.id);
  }
  if (pin.loading || print.loading || print.url) return;
  pin.loading = true;
  try {
    const file = await albumStore.request('photos/' + button.dataset.id + '/preview');
    if (print.pin !== pin || print.url) return;
    pin.url = URL.createObjectURL(file);
    pin.image.src = pin.url;
  } catch {
    // The dated button can still open the photo and retry the full request.
  } finally {
    pin.loading = false;
  }
}

function removePin(print) {
  const pin = print.pin;
  if (!pin) return;
  nearby.unobserve(pin.button);
  queuedPrints.delete(pin.button);
  pin.button.remove();
  if (pin.url) URL.revokeObjectURL(pin.url);
  print.pin = null;
}

function monthLabel(key) {
  const [year, month] = key.split('-');
  return year + '年' + Number(month) + '月';
}

function monthLink(button, key) {
  button.hidden = !key;
  if (!key) return;
  button.value = key;
  button.setAttribute('aria-label', '翻到' + monthLabel(key));
  const [year, month] = key.split('-');
  button.textContent = year === calendarMonth.slice(0, 4) ? Number(month) + '月' : year + '.' + month;
}

function renderCalendar(rows) {
  const days = new Map();
  for (const photo of rows) {
    const day = Number(photo.date.slice(8));
    if (!days.has(day)) days.set(day, []);
    days.get(day).push(photo);
  }
  const grid = el('month-days');
  const covers = new Set(Array.from(days.values(), group => group[0].id));
  for (const button of grid.querySelectorAll('.photo-day')) {
    if (!covers.has(button.dataset.id)) removePin(photosById.get(button.dataset.id));
  }

  // ISO dates are calendar days, even when the viewer is west of UTC.
  const month = new Date(calendarMonth + '-01T00:00:00Z');
  const offset = (month.getUTCDay() + 6) % 7;
  month.setUTCMonth(month.getUTCMonth() + 1, 0);
  const length = month.getUTCDate();
  const cells = Math.ceil((offset + length) / 7) * 7;
  const fragment = document.createDocumentFragment();
  for (let index = 0; index < cells; index++) {
    const day = index - offset + 1;
    if (day < 1 || day > length) {
      fragment.append(document.createElement('span'));
      continue;
    }
    const group = days.get(day);
    const date = calendarMonth + '-' + String(day).padStart(2, '0');
    if (!group) {
      const time = document.createElement('time');
      time.dateTime = date;
      time.textContent = day;
      fragment.append(time);
      continue;
    }
    const id = group[0].id;
    const print = photosById.get(id);
    print.pin ??= makePin(id);
    const pin = print.pin;
    pin.date.dateTime = date;
    pin.date.textContent = day;
    pin.count.hidden = group.length === 1;
    pin.count.textContent = group.length;
    pin.button.setAttribute('aria-label', formattedDate(date) + '，星期' + '一二三四五六日'[index % 7] +
      '，' + group.length + ' 张照片');
    pin.button.onclick = () => openPhoto(id, group);
    if (!pin.image.hasAttribute('src') && print.url) pin.image.src = print.url;
    if (!pin.image.hasAttribute('src')) nearby.observe(pin.button);
    fragment.append(pin.button);
  }
  grid.replaceChildren(fragment);
}

function renderMonths(groups) {
  const keys = [...groups.keys()].filter(key => key !== 'undated').sort().reverse();
  if (groups.size && selectedMonth && selectedMonth !== 'all' && !groups.has(selectedMonth)) {
    selectMonth(keys[0] || 'undated');
  }
  if (!selectedMonth) selectedMonth = keys[0];
  const show = keys.length > 0 && !picked;
  const index = keys.indexOf(selectedMonth);
  const undated = groups.get('undated')?.length || 0;
  el('calendar-tab').hidden = el('all-months').hidden = !show;
  el('undated').hidden = !show || !undated;
  monthList.hidden = !show || index < 0;
  if (!show) return;

  if (index >= 0) calendarMonth = selectedMonth;
  else if (!groups.has(calendarMonth)) calendarMonth = keys[0];
  el('all-months').firstElementChild.textContent = photos.length;
  el('undated').firstElementChild.textContent = undated;
  el('calendar-tab').setAttribute('aria-pressed', String(index >= 0));
  el('all-months').setAttribute('aria-pressed', String(selectedMonth === 'all'));
  el('undated').setAttribute('aria-pressed', String(selectedMonth === 'undated'));
  if (monthList.hidden) return;

  el('month-name').textContent = monthLabel(calendarMonth);
  monthPicker.hidden = keys.length === 1;
  monthPicker.replaceChildren(...keys.map(key => new Option(monthLabel(key) + ' · ' + groups.get(key).length + ' 张', key)));
  monthPicker.value = calendarMonth;
  monthLink(el('older-month'), keys[index + 1]);
  monthLink(el('newer-month'), keys[index - 1]);
  renderCalendar(groups.get(calendarMonth));
}

function resetSearch() {
  cancelAnimationFrame(searchFrame);
  searching = false;
  searchPlaces = null;
  el('photo-filter').value = '';
}

function findPlaces() {
  const lookup = {names: new Map(), loading: true};
  searchPlaces = lookup;
  const catalog = import('../map/search.js?v=4').then(module => module.loadCatalog()).catch(() => null);
  Promise.all([albumStore.places(), catalog]).then(([rows, locations]) => {
    lookup.keywords = locations?.keywords;
    for (const place of rows) {
      const aliases = locations?.savedLocation(place).keys || [];
      for (const id of place.photoIds) {
        const names = lookup.names.get(id) || [];
        names.push(place.name, ...aliases);
        lookup.names.set(id, names);
      }
    }
  }).catch(() => {
    lookup.failed = true;
  }).finally(() => {
    lookup.loading = false;
    if (searchPlaces !== lookup) return;
    lookup.dirty = true;
    if (!viewer.open && !busy) render();
  });
}

function filterPhotos() {
  searchPlaces.dirty = false;
  const query = el('photo-filter').value.trim().normalize('NFKC').toLowerCase().replace(/(\d)[./](?=\d)/g, '$1-');
  const words = query.split(/\s+/);
  if (query) {
    const placeWords = searchPlaces.keywords?.(query) || [];
    visiblePhotos = photos.filter(photo => {
      const date = photo.date || '未填日期';
      const names = searchPlaces?.names.get(photo.id) || [];
      const text = [photo.caption, date, formattedDate(photo.date).replaceAll(' ', ''), ...names].join(' ').normalize('NFKC').toLowerCase();
      if (words.every(word => text.includes(word))) return true;
      return placeWords.length > 0 && placeWords.every(word => names.some(name => name.includes(word)));
    });
  }
  let note = query ? (visiblePhotos.length ? '找到 ' + visiblePhotos.length + ' 张照片' : '没找到，换个词试试。') : '';
  if (searchPlaces?.loading) note = '正在读取地点…';
  if (searchPlaces?.failed) note = '暂时只能搜日期和文字。收起后重新打开可重试。';
  message('matches-note', note);
}

function closeSearch() {
  resetSearch();
  render();
  el('find').focus({preventScroll: true});
}
el('find').onclick = () => {
  if (searching) return closeSearch();
  searching = true;
  findPlaces();
  render();
  el('photo-filter').focus();
};
el('photo-filter').oninput = () => {
  cancelAnimationFrame(searchFrame);
  searchFrame = requestAnimationFrame(render);
};
el('close-search').onclick = closeSearch;

function removePrint(print) {
  removePin(print);
  queuedPrints.delete(print.node);
  nearby.unobserve(print.node);
  print.node.remove();
  if (print.url) URL.revokeObjectURL(print.url);
}

function render() {
  const ids = new Set(photos.map(photo => photo.id));
  for (const [id, print] of photosById) {
    if (ids.has(id)) continue;
    removePrint(print);
    photosById.delete(id);
  }
  const onMap = view === 'map';
  const loose = view === 'loose';
  const linked = new Set(places.flatMap(place => place.photoIds));
  const here = new Set(activePlace?.photoIds);
  if (photos.length < 2 || view !== 'all') arranging = false;
  const groups = new Map();
  for (const photo of photos) {
    if (!photosById.has(photo.id)) photosById.set(photo.id, makePrint(photo.id));
    if (view !== 'all' || searching || arranging) continue;
    const key = monthOf(photo);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(photo);
  }
  renderMonths(groups);
  visiblePhotos = groups.get(selectedMonth) || photos;
  if (searching && !photos.length) resetSearch();
  if (searching) filterPhotos();
  else message('matches-note', '');
  if (loose) visiblePhotos = photos.filter(photo => !linked.has(photo.id));
  if (onMap && !picked) visiblePhotos = photos.filter(photo => here.has(photo.id));
  const visibleIds = new Set(visiblePhotos.map(photo => photo.id));
  if (picked && !onMap) {
    for (const id of picked) {
      if (!visibleIds.has(id)) picked.delete(id);
    }
    if (!visiblePhotos.length) picked = null;
  }
  el('views').hidden = !!picked || arranging || !!draft;
  el('loose-tab').setAttribute('aria-pressed', String(loose));
  el('loose-tab').textContent = loose ? '回到相册' : '未标地点';
  el('loose-tab').hidden = onMap || !!picked || arranging || searching;
  const looseTarget = photos.length || loose ? document.querySelector('.album-filters') : el('summary');
  if (el('loose-tab').parentElement !== looseTarget) {
    if (looseTarget === el('summary')) looseTarget.insertBefore(el('loose-tab'), el('refresh'));
    else looseTarget.append(el('loose-tab'));
  }
  for (const tab of el('views').children) {
    if (tab.id === (onMap ? 'map-tab' : 'all-tab')) tab.setAttribute('aria-current', 'page');
    else tab.removeAttribute('aria-current');
  }
  el('cover').hidden = view !== 'all' || photos.length > 0;
  el('book').hidden = onMap || !!picked || (!loose && !photos.length);
  el('book-title').textContent = loose ? '未标地点' : '我们的相册';
  el('find').hidden = view !== 'all' || arranging || (photos.length < 2 && !searching);
  el('find').setAttribute('aria-expanded', String(searching));
  el('photo-search').hidden = !searching;
  message('loose-empty', loose && !visiblePhotos.length ? (photos.length ? '每张照片都有地点啦。' : '没有地点的照片会留在这里。') : '');
  el('summary').hidden = !!picked || !!draft || (!albumStore.shared && !photos.length && !onMap);
  el('gallery').hidden = !visiblePhotos.length || !!draft;
  if (view !== 'all') el('import-local').hidden = true;
  el('footprints').hidden = !onMap || !!picked;
  el('picker').hidden = !picked || !onMap;
  el('selection').hidden = !picked;
  el('keep-selection').hidden = !onMap;
  el('select-all').hidden = el('batch-actions').hidden = onMap;
  if (picked) updatePickCount();
  gallery.classList.toggle('picking', !!picked);
  if (onMap) renderMap();
  el('layout').hidden = loose || photos.length < 2 || searching;
  el('layout').textContent = arranging ? '完成排版' : '排版';
  el('layout').setAttribute('aria-pressed', String(arranging));
  el('manage').hidden = arranging || visiblePhotos.length < 2 || !!searchPlaces?.loading;
  el('book').classList.toggle('compact', el('find').hidden && el('manage').hidden && el('layout').hidden);
  el('add').hidden = arranging;
  if (!onMap || activePlace) message('count', activePlace?.planned ? '想去的地方 · 仅编辑时可见' : '共 ' + visiblePhotos.length + ' 张');
  el('refresh').textContent = onMap ? '刷新地图' : '刷新相册';
  let tip = canEdit() ? '点开照片，写下这一天。' : '';
  if (visiblePhotos.length > 1) tip = matchMedia('(pointer: coarse)').matches ?
    '点开一张，左右滑动翻看。' : '点开一张，用左右方向键翻看。';
  if (loose) tip = canEdit() && visiblePhotos.length ? '点开照片，可以补上地点。' : '';
  if (searching || !el('calendar-tab').hidden) tip = '';
  if (arranging) tip = selected ? '再点一张，交换位置。点原图取消。' : '排版全部照片，依次点两张交换位置。';
  message('tip', tip);
  let halfRow = false;
  let position = 0;
  photos.forEach((photo, index) => {
    const {id, date, caption, wide} = photo;
    const print = photosById.get(id);
    const hidden = !visibleIds.has(id);
    if (hidden !== print.node.hidden) print.node.hidden = hidden;
    if (gallery.children[index] !== print.node) gallery.insertBefore(print.node, gallery.children[index] || null);
    if (hidden) {
      queuedPrints.delete(print.node);
      nearby.unobserve(print.node);
      return;
    }
    if (!print.url && !print.loading) nearby.observe(print.node);
    print.node.classList.toggle('wide', !picked && (!!wide || visiblePhotos.length === 1));
    const solo = !picked && !wide && !halfRow && visiblePhotos.length > 1 &&
      (position === visiblePhotos.length - 1 || !!visiblePhotos[position + 1].wide);
    print.node.classList.toggle('solo', solo);
    print.button.setAttribute('aria-label', '第 ' + (position + 1) + ' 张照片 ' + caption);
    halfRow = !wide && !halfRow && !solo;
    position++;
    if (picked) print.button.setAttribute('aria-pressed', String(picked.has(id)));
    else if (arranging) print.button.setAttribute('aria-pressed', String(selected === id));
    else print.button.removeAttribute('aria-pressed');
    if (print.note.textContent !== caption) print.note.textContent = caption;
    print.note.hidden = !caption;
    const label = formattedDate(date);
    if (print.date.textContent !== label) print.date.textContent = label;
    print.date.hidden = !date;
    print.resize.hidden = !arranging;
    if (arranging) print.resize.textContent = wide ? '恢复半行' : '放大占一行';
  });
}

function toggleLayout() {
  arranging = !arranging;
  selected = null;
  render();
}

function arrange(id) {
  if (!selected || selected === id) {
    selected = selected ? null : id;
    render();
    return;
  }
  run(async () => {
    const ids = photos.map(photo => photo.id);
    const from = ids.indexOf(selected);
    const to = ids.indexOf(id);
    [ids[from], ids[to]] = [ids[to], ids[from]];
    photos = await albumStore.order(ids);
    selected = null;
    render();
  });
}

async function loadAtlas() {
  if (atlas) return;
  try {
    const {createAtlas} = await import('../map/atlas.js?v=5');
    atlas = await createAtlas({
      selectPlace, markPoint, showPlaceList, canEdit,
      changeArea() {
        if (!draft) activePlace = null;
        drawing = false;
        render();
      }
    });
  } catch {
    throw error('地图没能展开，请检查网络后重试。');
  }
}

function showPlaceList(inView) {
  if (view !== 'map' || activePlace || draft || picked) return;
  const rows = inView.map(place => {
    const row = document.createElement('button');
    const name = document.createElement('span');
    const count = document.createElement('span');
    name.textContent = place.name;
    count.textContent = place.planned ? '想去' : place.photoIds.length + ' 张照片';
    row.classList.toggle('next-trip', !!place.planned);
    row.append(name, count);
    row.onclick = () => selectPlace(place.id);
    return row;
  });
  el('place-list').replaceChildren(...rows);
  const hasPins = places.some(place => photoToPin ? !place.planned : !plansOnly || place.planned);
  const invitation = hasPins ? '这片地图上还没有标记。' : plansOnly ?
    '搜一家惦记的小店，或点地图，把它标成想去的地方。' :
    canEdit() ? '搜地点或点地图，记下我们去过的地方。' : '第一枚图钉会落在哪里呢？';
  message('map-empty', rows.length ? '' : invitation);
  message('count', '图内 ' + rows.length + ' 个地点');
}

async function capturePoint(file) {
  if (file.type === 'image/gif') return null;
  try {
    const {reader} = await import('./exif-gps.js?v=1');
    const {gps, exif} = await reader.load(file);
    const lat = gps?.Latitude;
    const lng = gps?.Longitude;
    // The map stops at 85°. Some cameras use 0,0 for a missing GPS fix.
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 85 ||
        Math.abs(lng) > 180 || (lat === 0 && lng === 0)) return null;
    if (!['N', 'S'].includes(exif.GPSLatitudeRef.value[0]) ||
        !['E', 'W'].includes(exif.GPSLongitudeRef.value[0])) return null;
    return {lat, lng};
  } catch {
    // Missing or unreadable metadata should leave the manual picker available.
    return null;
  }
}

async function findCapturePoints(pin) {
  const sources = el('capture-source');
  sources.replaceChildren();
  sources.hidden = pin.ids.length === 1;
  el('capture-text').hidden = !sources.hidden;
  pin.points = [];
  // Reuse the viewer's original. For a selection, read one file at a time.
  for (const id of pin.ids) {
    if (photoToPin !== pin || !canEdit()) return;
    const print = photosById.get(id);
    let point;
    try {
      const file = print.convertedSource || await imageFile(print);
      point = await capturePoint(file);
    } catch {
      continue;
    }
    if (photoToPin !== pin || !canEdit()) return;
    if (!point) continue;
    if (sources.hidden) {
      const nearest = atlas.nearbyPlaces(point)[0]?.place;
      el('capture-text').textContent = nearest ? '拍摄地靠近' + nearest.name : '照片里有拍摄地点';
    } else {
      const number = photos.findIndex(photo => photo.id === id) + 1;
      sources.add(new Option('第 ' + number + ' 张 · 拍摄地', String(pin.points.length)));
    }
    pin.points.push(point);
    if (!activePlace && !draft) el('capture-hint').hidden = false;
  }
}

el('preview-capture').onclick = () => {
  if (!canEdit() || busy || draft) return;
  const point = photoToPin?.points?.[Number(el('capture-source').value)];
  if (!point) return;
  atlas.previewCapture(point);
  const list = el('nearby-list');
  list.replaceChildren();
  for (const {place, distance} of atlas.nearbyPlaces(point)) {
    const button = document.createElement('button');
    const detail = document.createElement('span');
    button.type = 'button';
    const linked = photoToPin.ids.every(id => place.photoIds.includes(id));
    detail.textContent = linked ? '已关联' : '约 ' + Math.max(1, Math.round(distance)) + ' 米';
    button.append(place.name, detail);
    button.onclick = () => {
      draft = null;
      selectPlace(place.id);
    };
    list.append(button);
  }
  markPoint(point, '', {fromPhoto: true});
  el('atlas').focus({preventScroll: true});
};

function renderMap() {
  if (picked) {
    el('picker-title').textContent = '挑照片放进「' + activePlace.name + '」';
    return;
  }
  const wishCount = places.filter(place => place.planned).length;
  el('map-key').hidden = !!photoToPin || !!draft;
  el('map-title').textContent = plansOnly ? '下次一起去' : '我们的足迹';
  el('both-places').setAttribute('aria-pressed', String(!plansOnly));
  el('next-places').setAttribute('aria-pressed', String(plansOnly));
  el('next-places').setAttribute('aria-label', canEdit() ? '下次一起去' : '下次一起去，输入编辑密码查看');
  el('draw-place').hidden = !wishCount;
  el('choose-hint').hidden = !photoToPin || !!draft;
  el('capture-hint').hidden = !canEdit() || !photoToPin?.points?.length || !!activePlace || !!draft;
  el('near-capture').hidden = !draft?.fromPhoto || !el('nearby-list').childElementCount;
  if (photoToPin) {
    el('choose-text').textContent = photoToPin.ids.length === 1 ? '为这张照片选个地点' :
      '为这 ' + photoToPin.ids.length + ' 张照片选个地点';
  }
  el('place-index').hidden = !!activePlace || !!draft;
  el('place-detail').hidden = !activePlace || !!draft;
  el('place-editor').hidden = !draft;
  el('map-home').hidden = !!draft;
  el('map-home').textContent = activePlace ? '回到列表' : '回到全图';
  if (!places.length || (plansOnly && !wishCount)) el('map-home').hidden = true;
  if (draft) {
    el('place-kind').hidden = !!photoToPin || draft.editing;
    el('note-label').hidden = !!photoToPin;
    el('save-place').textContent = draft.fromPhoto ? '确认标记' : draft.planned ? '保存心愿' : '保存地点';
    const privacy = draft.planned ? '想去的地方仅在编辑时可见。' : '';
    const count = photoToPin?.ids.length;
    const confirmNote = count > 1 ? '将关联所选的 ' + count + ' 张照片。' : '';
    message('plan-privacy', draft.fromPhoto ?
      confirmNote + '点地图可调整位置。确认后，持链接的人都能看到这个地点。' : privacy);
    el('forget-place').hidden = !draft.editing;
    el('place-label').textContent = draft.editing ? '修改名字，或点地图移动标记' : '给这个地方起个名字';
  } else if (activePlace) {
    const count = photoToPin ? photosToAttach().length : 0;
    el('place-title').textContent = activePlace.name;
    const planned = !!activePlace.planned;
    el('edit-place').hidden = !!photoToPin;
    el('place-actions').hidden = el('place-links').hidden = !!photoToPin || planned;
    el('plan-actions').hidden = !planned;
    el('another-place').hidden = wishCount < 2;
    el('place-detail').classList.toggle('drawn', drawing && planned);
    message('saved-note', canEdit() && !photoToPin ? activePlace.note || '' : '');
    el('cafe-here').href = '../coffee/?place=' + activePlace.id;
    el('song-here').href = '../records/?place=' + activePlace.id;
    el('cafe-here').textContent = canEdit() ? '在这里喝咖啡' : '咖啡店护照';
    el('song-here').textContent = canEdit() ? '记下当时的歌' : '这里的歌';
    el('attach-here').hidden = !count;
    el('attach-here').textContent = photoToPin?.ids.length === 1 ? '把这张照片放在这里' :
      '放入 ' + count + ' 张照片';
    el('already-here').hidden = !photoToPin || count > 0;
    el('already-here').textContent = photoToPin?.ids.length === 1 ? '这张照片已在这里。' : '选中的照片都在这里了。';
    el('place-empty').hidden = visiblePhotos.length > 0 || !!photoToPin || planned;
    el('pick-photos').hidden = !photos.length;
    el('pick-photos').textContent = visiblePhotos.length ? '挑选照片' : '从相册选';
  }
  let shown = places;
  if (photoToPin) shown = places.filter(place => !place.planned);
  else if (plansOnly) shown = places.filter(place => place.planned);
  atlas.draw(shown, activePlace?.id, draft);
}

function selectPlace(id, drawn = false) {
  if (busy || draft) return;
  activePlace = places.find(place => place.id === id);
  if (!activePlace) return;
  drawing = drawn;
  if (!activePlace.planned) plansOnly = false;
  render();
  atlas.center(activePlace);
  if (drawn && !reducedMotion.matches) {
    el('place-detail').animate([
      {transform: 'translateY(14px) rotate(-3deg)', opacity: .5},
      {transform: 'translateY(0) rotate(0)', opacity: 1}
    ], {duration: 260, easing: 'cubic-bezier(.16,1,.3,1)'});
  }
  el('place-detail').scrollIntoView({block: 'start'});
}

function markPoint({lat, lng}, suggestedName = '', {editing = false, fromPhoto = false} = {}) {
  if (busy || !canEdit()) return;
  if (!draft) {
    const planned = editing ? !!activePlace.planned : plansOnly;
    draft = {id: editing ? activePlace.id : crypto.randomUUID(), editing, suggestedName, planned, fromPhoto};
    el('place-editor').elements.kind.value = planned ? 'planned' : 'visited';
    el('place-note').value = editing ? activePlace.note || '' : '';
    el('place-name').value = suggestedName;
  } else if (suggestedName && !draft.editing && (!el('place-name').value.trim() || el('place-name').value === draft.suggestedName)) {
    el('place-name').value = suggestedName;
    draft.suggestedName = suggestedName;
  }
  draft.lat = lat;
  draft.lng = lng;
  el('place-name').setCustomValidity('');
  render();
  el('place-editor').scrollIntoView({block: 'nearest'});
}

function updatePickCount() {
  message('picked-count', '已选 ' + picked.size + ' 张');
  el('select-all').textContent = picked.size === visiblePhotos.length ? '取消全选' : '全选';
  el('pin-batch').disabled = el('save-batch').disabled = busy || !picked.size;
}

async function linkPhotos(add, remove) {
  const updated = await albumStore.updatePlace(activePlace.id, {add, remove});
  Object.assign(activePlace, updated);
}

function photosToAttach() {
  const linked = new Set(activePlace.photoIds);
  return photoToPin.ids.filter(id => !linked.has(id));
}

function attachPhoto() {
  run(async () => {
    await linkPhotos(photosToAttach(), []);
    photoToPin = null;
    render();
    el('place-detail').scrollIntoView({block: 'nearest'});
  });
}

el('loose-tab').onclick = () => refresh(view === 'loose' ? 'all' : 'loose');
el('place-kind').onchange = () => {
  draft.planned = el('place-editor').elements.kind.value === 'planned';
  renderMap();
};
function filterPlaces(onlyPlans) {
  if (onlyPlans && !canEdit()) {
    el('access').click();
    unlock.dataset.action = 'plans';
    return;
  }
  plansOnly = onlyPlans;
  el('map-home').click();
}
el('both-places').onclick = () => filterPlaces(false);
el('next-places').onclick = () => filterPlaces(true);
el('draw-place').onclick = el('another-place').onclick = () => {
  const wishes = places.filter(place => place.planned);
  const choices = wishes.length > 1 ? wishes.filter(place => place.id !== activePlace?.id) : wishes;
  if (choices.length) selectPlace(choices[Math.floor(Math.random() * choices.length)].id, true);
};
el('visited-place').onclick = () => {
  if (!confirm('把「' + activePlace.name + '」放进公开足迹吗？便签仍然只有输入密码才能看。')) return;
  run(async () => {
    Object.assign(activePlace, await albumStore.updatePlace(activePlace.id, {
      planned: false, revision: activePlace.revision
    }));
    plansOnly = drawing = false;
    render();
    atlas.center(activePlace);
  });
};
el('map-home').onclick = () => {
  activePlace = null;
  drawing = false;
  render();
  atlas.overview();
};
el('edit-place').onclick = () => markPoint(activePlace, activePlace.name, {editing: true});
el('cancel-place').onclick = () => {
  const fromPhoto = draft.fromPhoto;
  draft = null;
  render();
  if (activePlace) atlas.center(activePlace);
  else if (fromPhoto) {
    atlas.overview();
    el('preview-capture').focus();
  }
};
el('place-name').oninput = () => el('place-name').setCustomValidity('');
el('place-editor').onsubmit = event => {
  event.preventDefault();
  const input = el('place-name');
  const name = input.value.trim();
  if (!name) {
    input.setCustomValidity('请填写地点名。');
    input.reportValidity();
    return;
  }
  run(async () => {
    const {id, lat, lng, editing, planned, fromPhoto} = draft;
    const note = el('place-note').value.trim();
    if (editing) {
      const changes = {};
      if (activePlace.name !== name) changes.name = name;
      if ((activePlace.note || '') !== note) changes.note = note;
      if (activePlace.lat !== lat || activePlace.lng !== lng) Object.assign(changes, {lat, lng});
      if (Object.keys(changes).length) {
        changes.revision = activePlace.revision;
        Object.assign(activePlace, await albumStore.updatePlace(id, changes));
      }
    } else {
      activePlace = await albumStore.addPlace({id, name, lat, lng, planned, note});
      places.unshift(activePlace);
      // A previous attempt may have succeeded before its response was lost.
      if (activePlace.name !== name || activePlace.lat !== lat || activePlace.lng !== lng ||
          !!activePlace.planned !== planned || activePlace.note !== note) {
        draft.editing = true;
        render();
        throw error('已找到上次保存的地点。请确认这次的修改，再点保存。');
      }
    }
    if (!activePlace.planned) plansOnly = false;
    drawing = false;
    draft = null;
    if (fromPhoto) {
      try {
        await linkPhotos(photosToAttach(), []);
        photoToPin = null;
      } catch (reason) {
        // A retry should finish linking the photos without creating a second place.
        render();
        atlas.center(activePlace);
        throw error('地点已保存，照片关联还没确认。请在这个地点重试。' + reason.message, reason.status);
      }
    }
    render();
    atlas.center(activePlace);
    el('place-detail').scrollIntoView({block: 'nearest'});
  }, null, {submit: el('save-place')});
};
el('forget-place').onclick = () => {
  if (!confirm('删除「' + activePlace.name + '」这个地点吗？相册里的照片和文字都会保留。')) return;
  run(async () => {
    await albumStore.removePlace(activePlace.id, activePlace.revision);
    places = places.filter(place => place.id !== activePlace.id);
    draft = activePlace = null;
    render();
    atlas.overview();
  });
};
el('pin-this').onclick = () => {
  const pin = {ids: [current], from: view};
  viewer.close();
  refresh('map', pin);
};
el('stop-choosing').onclick = () => refresh(photoToPin.from, null, photoToPin.batch ? photoToPin : null);
el('attach-here').onclick = attachPhoto;
el('unlink-photo').onclick = () => {
  if (!confirm('从「' + activePlace.name + '」移出这张照片吗？照片和文字仍会留在相册里。')) return;
  run(async () => {
    await linkPhotos([], [current]);
    viewer.close();
    render();
  });
};
el('pick-photos').onclick = () => {
  picked = new Set(activePlace.photoIds);
  render();
  window.scrollTo(0, 0);
};
el('manage').onclick = () => {
  picked = new Set();
  message('batch-error', '');
  render();
  window.scrollTo(0, 0);
  el('stop-picking').focus({preventScroll: true});
};
el('select-all').onclick = () => {
  picked = picked.size === visiblePhotos.length ? new Set() : new Set(visiblePhotos.map(photo => photo.id));
  for (const photo of visiblePhotos) {
    photosById.get(photo.id).button.setAttribute('aria-pressed', String(picked.has(photo.id)));
  }
  message('batch-error', '');
  updatePickCount();
};
el('pin-batch').onclick = () => {
  if (picked.size) refresh('map', {
    ids: [...picked], from: view, batch: true, query: el('photo-filter').value, locations: searchPlaces
  });
};
function finishPicking() {
  picked = null;
  render();
  if (view === 'map') el('place-detail').scrollIntoView({block: 'start'});
  else {
    window.scrollTo(0, 0);
    el('manage').focus({preventScroll: true});
  }
}
el('stop-picking').onclick = finishPicking;
el('keep-selection').onclick = () => run(async () => {
  const before = new Set(activePlace.photoIds);
  const add = [...picked].filter(id => !before.has(id));
  const remove = [...before].filter(id => !picked.has(id));
  if (add.length || remove.length) await linkPhotos(add, remove);
  finishPicking();
});

function photoName(photo, file) {
  const type = file.type.split('/')[1];
  const extension = type === 'jpeg' ? 'jpg' : type;
  const day = photo.date || photo.createdAt?.slice(0, 10) || '相册';
  return day + '-' + photo.id.slice(0, 8) + '.' + extension;
}

function saveFile(blob, name) {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(link.href), 60000);
}

el('save-batch').onclick = () => run(async () => {
  const chosen = visiblePhotos.filter(photo => picked.has(photo.id));
  if (!chosen.length) return;
  message('batch-error', '');
  async function* files() {
    for (const [index, photo] of chosen.entries()) {
      message('batch-progress', '正在打包 ' + (index + 1) + ' / ' + chosen.length);
      const file = await imageFile(photosById.get(photo.id));
      const order = String(index + 1).padStart(3, '0');
      yield {name: order + '-' + photoName(photo, file), input: file};
    }
  }
  try {
    if (chosen.length === 1) {
      const file = await imageFile(photosById.get(chosen[0].id));
      saveFile(file, photoName(chosen[0], file));
    } else {
      message('batch-progress', '正在准备照片…');
      const {downloadZip} = await import('./client-zip.js');
      const archive = await downloadZip(files()).blob();
      saveFile(archive, '我们的相册-' + chosen.length + '张.zip');
    }
  } catch (reason) {
    message('batch-error', reason.status === 404 ? '有照片已被移走，请取消多选并刷新相册。' :
      '下载中断了，已保留选择。可以再试一次，或分几次下载。');
  } finally {
    message('batch-progress', '');
  }
});

async function photoFile(file) {
  if (!file.size || file.size > 20 * 1024 * 1024) throw new Error('请选一张大小在 20 MB 以内的照片。');
  const supported = /^image\/(jpeg|png|webp|gif|avif)$/.test(file.type);
  if (!supported && !/\.hei[cf]$/i.test(file.name)) throw new Error('请选 JPG、PNG、WebP、GIF 或 AVIF 照片。');
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    if (supported) return file;
    // Safari can decode HEIC on supported devices. Store a widely readable copy.
    const canvas = document.createElement('canvas');
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    canvas.getContext('2d').drawImage(image, 0, 0);
    const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', .94));
    if (blob && blob.size <= 20 * 1024 * 1024) return new File([blob], 'photo.jpg', {type: blob.type});
  } catch {
    // Offer a usable format when the system cannot decode this image.
  } finally {
    URL.revokeObjectURL(url);
  }
  throw new Error('这张照片打不开，换一张 JPG 或 PNG 试试。');
}

// Keep unsuccessful batches available even when someone keeps browsing or adds more photos.
const pendingUploads = [];

function setPreview(file) {
  const thumb = el('transfer-thumb');
  if (thumb.hasAttribute('src')) URL.revokeObjectURL(thumb.src);
  thumb.removeAttribute('src');
  thumb.hidden = !file;
  if (file) thumb.src = URL.createObjectURL(file);
}

function dismissTransfer() {
  clearTimeout(transferTimer);
  setPreview(null);
  el('transfer').hidden = true;
  el('transfer-progress').hidden = true;
  el('transfer-retry').hidden = true;
  el('stage-failed').hidden = true;
  el('dismiss-transfer').hidden = true;
  el('see-upload').hidden = true;
  el('see-upload').onclick = null;
  message('transfer-error', '');
}

function showPending() {
  dismissTransfer();
  const batch = pendingUploads[0];
  if (!batch) return;
  el('transfer').hidden = false;
  el('transfer-text').textContent = batch.title;
  message('transfer-error', batch.detail);
  el('transfer-retry').hidden = !batch.items.length;
  el('stage-failed').hidden = !albumStore.shared || !!batch.destination || !batch.items.length || !batch.items.every(item => item.file);
  el('dismiss-transfer').textContent = batch.items.length ? '略过' : '收起';
  el('dismiss-transfer').setAttribute('aria-label', batch.items.length ? '放弃这批照片的重试' : '收起保存提示');
  el('dismiss-transfer').hidden = false;
}

el('dismiss-transfer').onclick = () => {
  pendingUploads.shift();
  showPending();
};
el('transfer-retry').onclick = () => {
  const batch = pendingUploads.shift();
  upload(batch.items, batch.destination);
};
el('stage-failed').onclick = () => run(async () => {
  const batch = pendingUploads[0];
  const remaining = [];
  let failure;
  for (const [index, item] of batch.items.entries()) {
    el('transfer-text').textContent = '正在暂存 ' + (index + 1) + ' / ' + batch.items.length + ' 张…';
    try {
      // Keep the original request ID in case the server saved it before the connection dropped.
      await localAlbum.add(await photoFile(item.file), item.id, true);
    } catch (reason) {
      remaining.push(item);
      failure = reason;
    }
  }
  if (remaining.length) {
    batch.items = remaining;
    batch.title = remaining.length + ' 张未暂存';
    batch.detail = failure.message;
  } else pendingUploads.shift();
  showPending();
  if (view === 'all') await offerImport();
  else message('status', '回到「全部照片」查看暂存。');
});

function showSaved(items) {
  dismissTransfer();
  const saved = items[0].saved;
  const first = photosById.get(saved.id);
  el('transfer').hidden = false;
  const undated = !el('undated').hidden && items.every(item => !item.saved.date);
  el('transfer-text').textContent = '已存入 ' + items.length + (undated ? ' 张 · 未填日期' : ' 张照片');
  if (first && (!first.node.hidden || view === 'all') && !viewer.open) {
    el('see-upload').hidden = false;
    el('see-upload').onclick = () => {
      dismissTransfer();
      if (first.node.hidden && view === 'all') {
        resetSearch();
        selectMonth(monthOf(saved));
        render();
      }
      first.node.scrollIntoView({block: 'center'});
      first.button.focus({preventScroll: true});
    };
  }
  transferTimer = setTimeout(dismissTransfer, 4200);
}

function guardUpload(event) {
  event.preventDefault();
  event.returnValue = true;
}

function upload(items, destination = null) {
  return run(async () => {
    dismissTransfer();
    const fromStaging = items[0].original?.staged;
    if (fromStaging) {
      const previous = pendingUploads.findIndex(batch => batch.fromStaging);
      if (previous !== -1) pendingUploads.splice(previous, 1);
    }
    const progress = el('transfer-progress');
    progress.max = items.length;
    progress.value = 0;
    progress.hidden = el('transfer').hidden = false;
    const saved = [];
    const failed = [];
    const failures = [];
    const additions = [];
    window.addEventListener('beforeunload', guardUpload);
    try {
      // Preserve the order from the file picker. Only a confirmed write becomes a print.
      for (const [index, item] of items.entries()) {
        el('transfer-text').textContent = '正在保存 ' + (index + 1) + ' / ' + items.length + ' 张';
        try {
          if (!item.saved) {
            const file = item.original ? await localAlbum.image(item.id) : await photoFile(item.file);
            setPreview(file);
            item.saved = await albumStore.add(file, item.id, item.original);
            if (!photosById.has(item.saved.id)) {
              const print = makePrint(item.saved.id);
              print.file = file;
              // Canvas drops HEIC metadata. Read the selected file only if the editor asks to pin it.
              if (item.file && item.file !== file) print.convertedSource = item.file;
              photosById.set(item.saved.id, print);
              additions.push(item.saved);
            }
            item.file = null;
          }
          if (item.original) await localAlbum.finishImport(item.id);
          saved.push(item);
        } catch (reason) {
          const name = item.file?.name || '第 ' + (index + 1) + ' 张';
          failures.push(name + ' · ' + reason.message);
          if (!fromStaging && reason.status !== undefined && ![400, 413, 415].includes(reason.status)) failed.push(item);
        }
        progress.value = index + 1;
      }
      if (destination && saved.length) {
        el('transfer-text').textContent = '正在标记地点…';
        try {
          const updated = await albumStore.updatePlace(destination.id, {add: saved.map(item => item.saved.id)});
          const place = places.find(place => place.id === destination.id);
          if (place) Object.assign(place, updated);
        } catch (reason) {
          if (reason.status === 404) {
            places = places.filter(place => place.id !== destination.id);
            if (activePlace?.id === destination.id) {
              activePlace = null;
              view = 'loose';
            }
            destination = null;
            failures.push('这个地点已被移除。照片已存进相册，可在「未标地点」里查看。');
          } else {
            failures.push(saved.length + ' 张已存进相册，地点尚未确认。' + reason.message);
            if (reason.status !== 409) failed.push(...saved);
          }
        }
      }
      if (additions.length) photos = photos.concat(additions).sort((a, b) => a.position - b.position);
      render();
      if (viewer.open) {
        if (dayPhotos) dayPhotos = visiblePhotos.filter(photo => photo.date === dayPhotos[0].date);
        if (visiblePhotos.some(photo => photo.id === current)) updateCounter();
        else viewer.close();
      }
      if (items[0].original && view === 'all') await offerImport();
      if (failures.length) {
        const count = items.filter(item => item.saved).length;
        pendingUploads.push({
          title: fromStaging ? '未完成的照片还在本机暂存里' : '已保存 ' + count + ' / ' + items.length + ' 张',
          detail: failures.slice(0, 2).join(' ') + (failures.length > 2 ? ' 还有 ' + (failures.length - 2) + ' 项。' : ''),
          items: failed, destination, fromStaging
        });
      }
      if (pendingUploads.length) showPending();
      else showSaved(items);
    } finally {
      window.removeEventListener('beforeunload', guardUpload);
      setPreview(null);
    }
  }, null, {allowBrowsing: true});
}

function showPart(part) {
  if (part !== 'detail') resetSwipe();
  for (const id of ['detail', 'editor', 'confirm']) el(id).hidden = id !== part;
  el('remove-photo').hidden = part !== 'detail' || view === 'map';
  el('download').hidden = part !== 'detail';
  message('edit-error', '');
}

async function showPhotoMusic(id) {
  const line = el('photo-music');
  line.hidden = true;
  line.replaceChildren();
  const choose = el('choose-record');
  choose.hidden = !albumStore.shared;
  choose.href = '../records/?photo=' + id;
  if (!albumStore.shared) return;
  detailMusic ??= albumStore.request('records');
  const request = detailMusic;
  try {
    const {entries} = await request;
    if (request !== detailMusic || current !== id) return;
    for (const entry of entries.filter(item => item.photoIds.includes(id))) {
      const link = document.createElement('a');
      link.href = '../records/?song=' + entry.id;
      link.textContent = [entry.title, entry.artist].filter(Boolean).join(' — ');
      line.append(link);
    }
    line.hidden = !line.children.length;
    choose.textContent = line.hidden ? '给照片配歌' : '更改配歌';
  } catch {
    if (request !== detailMusic || current !== id) return;
    detailMusic = null;
    const retry = document.createElement('button');
    retry.textContent = '重新读取配歌';
    retry.onclick = () => showPhotoMusic(id);
    line.append(retry);
    line.hidden = false;
  }
}

async function showPhotoPlaces(id) {
  const line = el('photo-places');
  const names = el('place-names');
  line.hidden = view !== 'all';
  el('retry-places').hidden = true;
  names.textContent = '';
  if (line.hidden) return;

  // Share one lookup while paging through photos, independent of image loading.
  names.textContent = '正在读取地点…';
  detailPlaces ??= albumStore.places();
  const request = detailPlaces;
  try {
    const locations = await request;
    if (request !== detailPlaces || current !== id) return;
    names.textContent = locations.filter(place => place.photoIds.includes(id))
      .map(place => place.name).join(' · ');
    line.hidden = !names.textContent;
  } catch {
    if (request !== detailPlaces || current !== id) return;
    detailPlaces = null;
    line.hidden = true;
    el('retry-places').hidden = false;
  }
}

function updateCounter() {
  const items = dayPhotos || visiblePhotos;
  const index = items.findIndex(photo => photo.id === current);
  el('counter').textContent = (index + 1) + ' / ' + items.length;
  el('prev').hidden = el('next').hidden = items.length < 2;
  return index;
}

const imageView = el('image-view');
function showNeighbors() {
  const items = dayPhotos || visiblePhotos;
  const index = items.findIndex(photo => photo.id === current);
  for (const [element, direction] of [[el('before-photo'), -1], [el('after-photo'), 1]]) {
    const photo = items[(index + direction + items.length) % items.length];
    const print = photosById.get(photo?.id);
    if (items.length < 2 || !print?.url || print.loading) element.removeAttribute('src');
    else if (element.src !== print.url) element.src = print.url;
  }
}
function clearFullImage() {
  imageView.setAttribute('aria-busy', 'false');
  photoStrip.classList.remove('paging');
  for (const img of photoStrip.children) img.removeAttribute('src');
  el('download').removeAttribute('href');
  el('share').hidden = true;
  el('share').onclick = null;
}

function showFullImage(print) {
  const items = dayPhotos || visiblePhotos;
  const photo = items.find(photo => photo.id === current);
  imageView.setAttribute('aria-busy', 'false');
  full.src = print.url;
  if (!photoStrip.classList.contains('paging')) {
    photoStrip.classList.toggle('portrait', print.img.naturalHeight > print.img.naturalWidth);
  }
  photoStrip.classList.toggle('paging', items.length > 1);
  showNeighbors();
  if (!canEdit()) return;
  const name = photoName(photo, print.file);
  el('download').href = print.url;
  el('download').download = name;
  el('share').hidden = true;
  if (!navigator.share || !navigator.canShare) return;
  const file = new File([print.file], name, {type: print.file.type});
  const data = {files: [file]};
  try {
    if (!navigator.canShare(data)) return;
  } catch {
    return;
  }
  el('share').hidden = false;
  el('share').onclick = async () => {
    try {
      await navigator.share(data);
    } catch (reason) {
      if (reason.name !== 'AbortError' && current === photo.id) message('edit-error', '分享没能打开，可以先下载照片。');
    }
  };
}

function openPhoto(id, day = null) {
  if (!viewer.open) {
    detailPlaces = null;
    dayPhotos = day;
  }
  current = id;
  const items = dayPhotos || visiblePhotos;
  const index = updateCounter();
  const photo = items[index];
  const print = photosById.get(id);
  showPart('detail');
  el('close').textContent = dayPhotos ? '回到月历' : view === 'map' ? '回到地点' : '回到相册';
  el('pin-this').hidden = view === 'map';
  showPhotoPlaces(id);
  showPhotoMusic(id);
  el('edit').hidden = view === 'map';
  el('unlink-photo').hidden = view !== 'map';
  el('edit').textContent = photo.caption || photo.date ? '编辑照片' : '写下这一天';
  message('description', photo.caption);
  message('when', formattedDate(photo.date));
  el('failure').hidden = true;
  full.alt = photo.caption || '第 ' + (index + 1) + ' 张照片';
  if (print.url && !print.loading) showFullImage(print);
  else {
    clearFullImage();
    imageView.setAttribute('aria-busy', 'true');
    loadImage(id);
  }
  if (!viewer.open) viewer.showModal();
  viewer.scrollTop = 0;
  if (!navigator.connection?.saveData && items.length > 1) {
    loadImage(items[(index + 1) % items.length].id);
    loadImage(items.at(index - 1).id);
  }
}

const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
let swipe;
let slide;
function setPhotoOffset(x) {
  photoStrip.style.transform = x ? 'translate3d(' + x + 'px,0,0)' : '';
}
function settlePhotos(offset, speed = 0) {
  slide?.cancel();
  setPhotoOffset(0);
  if (reducedMotion.matches || Math.abs(offset) < 1 || !full.hasAttribute('src')) return;
  const duration = Math.max(125, Math.min(240, 125 + Math.abs(offset) / (2 + speed * 2)));
  slide = photoStrip.animate([
    {transform: 'translate3d(' + offset + 'px,0,0)'}, {transform: 'none'}
  ], {duration, easing: 'cubic-bezier(.2,.75,.22,1)'});
}
function step(direction, offset = 0, speed = 0) {
  const items = dayPhotos || visiblePhotos;
  if (items.length < 2 || !viewer.open || el('detail').hidden) return;
  const distance = swipe?.distance ?? imageView.clientWidth + 12;
  swipe = null;
  const i = items.findIndex(photo => photo.id === current);
  openPhoto(items[(i + direction + items.length) % items.length].id);
  settlePhotos(direction * distance + offset, speed);
}

function resetSwipe() {
  slide?.cancel();
  swipe = null;
  setPhotoOffset(0);
}
function cancelSwipe(event) {
  if (!swipe || (event?.pointerId !== undefined && swipe.id !== event.pointerId)) return;
  settlePhotos(swipe.offset);
  swipe = null;
}
imageView.onpointerdown = event => {
  if (!event.isPrimary) return cancelSwipe();
  if (event.button || (dayPhotos || visiblePhotos).length < 2 || el('detail').hidden) return;
  const transform = getComputedStyle(photoStrip).transform;
  const start = transform === 'none' ? 0 : new DOMMatrixReadOnly(transform).m41;
  swipe = {
    id: event.pointerId, x: event.clientX, y: event.clientY,
    distance: imageView.clientWidth + 12, start, offset: start,
    sampleX: event.clientX, sampleTime: event.timeStamp, velocity: 0
  };
  slide?.cancel();
  setPhotoOffset(start);
  imageView.setPointerCapture(event.pointerId);
};
imageView.onpointermove = event => {
  if (swipe?.id !== event.pointerId) return;
  const dx = event.clientX - swipe.x;
  const dy = event.clientY - swipe.y;
  if (Math.abs(dy) > 10 && Math.abs(dy) > Math.abs(dx)) return cancelSwipe();
  const elapsed = event.timeStamp - swipe.sampleTime;
  if (elapsed >= 16) {
    swipe.velocity = (event.clientX - swipe.sampleX) / elapsed;
    swipe.sampleTime = event.timeStamp;
    swipe.sampleX = event.clientX;
  }
  swipe.offset = Math.max(-swipe.distance, Math.min(swipe.distance, swipe.start + dx));
  if (!reducedMotion.matches) setPhotoOffset(swipe.offset);
};
// A native fling can swallow the next tap after a fast horizontal swipe.
imageView.addEventListener('touchmove', event => {
  if (!swipe || event.touches.length !== 1 || !event.cancelable) return;
  const touch = event.touches[0];
  const dx = Math.abs(touch.clientX - swipe.x);
  if (dx > 6 && dx > Math.abs(touch.clientY - swipe.y) * 1.5) event.preventDefault();
}, {passive: false});
imageView.onpointerup = event => {
  if (swipe?.id !== event.pointerId) return;
  const dx = event.clientX - swipe.x;
  const dy = event.clientY - swipe.y;
  const velocity = event.timeStamp - swipe.sampleTime < 80 ? swipe.velocity : 0;
  const flick = Math.abs(dx) >= 24 && Math.sign(dx) * velocity > .55;
  const far = Math.abs(dx) >= Math.min(78, swipe.distance * .22);
  if ((!far && !flick) || Math.abs(dx) <= Math.abs(dy) * 1.5) return cancelSwipe();
  step(dx < 0 ? 1 : -1, swipe.offset, Math.abs(velocity));
};
imageView.onpointercancel = imageView.onlostpointercapture = cancelSwipe;
window.addEventListener('blur', resetSwipe);

function closeViewer() {
  if (!el('confirm').hidden) {
    showPart(deleteSource === el('remove') ? 'editor' : 'detail');
    deleteSource.focus();
  } else if (!el('editor').hidden) showPart('detail');
  else viewer.close();
}

el('edit').onclick = () => {
  const photo = photos.find(item => item.id === current);
  el('caption').value = photo.caption;
  el('date').value = photo.date;
  showPart('editor');
  el('caption').focus();
};
el('editor').onsubmit = event => {
  event.preventDefault();
  run(async () => {
    const photo = photos.find(item => item.id === current);
    const changes = {};
    if (photo.caption !== el('caption').value) changes.caption = el('caption').value;
    if (photo.date !== el('date').value) changes.date = el('date').value;
    if (Object.keys(changes).length) {
      Object.assign(photo, await albumStore.update(current, changes));
      if (changes.date !== undefined && view === 'all' && !searching && selectedMonth !== 'all') {
        // Keep a previously ungrouped batch together while its first dates are filled in.
        selectMonth(el('calendar-tab').hidden ? 'all' : monthOf(photo));
      }
    }
    render();
    viewer.close();
    if (changes.date && !monthList.hidden) {
      const day = monthList.querySelector('time[datetime="' + changes.date + '"]');
      day?.closest('button')?.scrollIntoView({block: 'nearest'});
    }
  }, null, {submit: el('editor').querySelector('[type=submit]')});
};
el('remove-photo').onclick = el('remove').onclick = event => {
  deleteSource = event.currentTarget;
  el('question').textContent = albumStore.shared ? '要从两个人的相册里删掉这张照片吗？' : '要从这个浏览器里的相册删掉这张照片吗？';
  showPart('confirm');
  el('keep').focus();
};
el('keep').onclick = closeViewer;
el('delete').onclick = () => run(async () => {
  await albumStore.remove(current);
  photos = photos.filter(photo => photo.id !== current);
  viewer.close();
  render();
});
viewer.onclose = () => {
  if (viewer.open) return;
  current = null;
  dayPhotos = null;
  detailPlaces = null;
  detailMusic = null;
  resetSwipe();
  clearFullImage();
  if (searchPlaces?.dirty && !busy) render();
};
viewer.oncancel = event => {
  event.preventDefault();
  if (!busy || uploading) closeViewer();
};
el('cancel').onclick = () => showPart('detail');
el('close').onclick = () => viewer.close();
el('prev').onclick = () => step(-1);
el('next').onclick = () => step(1);
el('recover').onclick = () => openPhoto(current);
el('retry-places').onclick = () => showPhotoPlaces(current);
el('first').onclick = el('add').onclick = el('upload-here').onclick = () => el('files').click();
el('files').onchange = () => {
  const items = Array.from(el('files').files, file => ({file, id: crypto.randomUUID()}));
  el('files').value = '';
  if (items.length) upload(items, activePlace);
};
el('layout').onclick = toggleLayout;
el('refresh').onclick = () => refresh(view, photoToPin);
function reconnect() {
  if (editorToken && sessionExpiry(editorToken) <= Date.now()) lockAlbum();
  reconnectPending = waitingForAlbum && navigator.onLine && !document.hidden;
  // A phone can report visibility changes before the system picker returns files.
  if (reconnectPending && !busy && !choosingLocal) {
    reconnectPending = false;
    refresh();
  }
}
window.addEventListener('online', reconnect);
document.addEventListener('visibilitychange', reconnect);
window.addEventListener('pageshow', event => {
  if (!event.persisted) return;
  try {
    if ((sessionStorage.getItem(sessionName) || '') !== editorToken) {
      if (editorToken) lockAlbum();
      return location.reload();
    }
  } catch {}
  if (viewer.open && current) {
    detailMusic = null;
    showPhotoMusic(current);
  }
  reconnect();
});
if (embedded) {
  window.addEventListener('message', event => {
    if (event.source !== parent || event.origin !== location.origin || event.data?.type !== 'refresh-memories') return;
    if (waitingForAlbum) reconnect();
    else if (albumStore.shared && !viewer.open && !review.open && !arranging && !draft && !picked && !photoToPin && el('retry').hidden) refresh();
  });
  // Cached versions of the card still open the old link in a same-origin frame.
  const parentOrigin = location.protocol === 'file:' ? '*' : location.origin;
  el('back').hidden = false;
  el('back').onclick = () => parent.postMessage({type: 'close-memories'}, parentOrigin);
  parent.postMessage({type: 'memories-ready'}, parentOrigin);
}
document.addEventListener('keydown', event => {
  if (unlock.open || review.open || event.defaultPrevented || (busy && !(uploading && viewer.open))) return;
  if (viewer.open) {
    if (!el('detail').hidden && event.key === 'ArrowRight') step(1);
    if (!el('detail').hidden && event.key === 'ArrowLeft') step(-1);
  } else if (event.key === 'Escape') {
    if (arranging) toggleLayout();
    else if (picked) el('stop-picking').click();
    else if (draft) el('cancel-place').click();
    else if (photoToPin) el('stop-choosing').click();
    else if (activePlace) el('map-home').click();
    else if (searching) closeSearch();
    else if (view !== 'all') el('all-tab').click();
    else if (embedded) el('back').click();
  }
});
async function openAlbum() {
  if (pageName === 'places') {
    el('cover').hidden = true;
    document.querySelector('main').append(el('feedback'));
    message('status', '正在展开地图…');
  }
  // The original invitation is obsolete. Local drafts still use the same IndexedDB.
  const hash = location.hash.slice(1);
  if (new URLSearchParams(hash).has('album') || /^(?:[A-Za-z0-9_-]{43}|[a-f0-9]{64})$/i.test(hash)) {
    history.replaceState(history.state, '', location.href.split('#')[0]);
  }
  await restoreSession();
  await refresh(pageName === 'places' ? 'map' : 'all');
  const photo = entryQuery.get('photo');
  const place = entryQuery.get('place');
  if (view === 'map' && place) selectPlace(place);
  if (view === 'all' && photo && photosById.has(photo)) openPhoto(photo);
}
openAlbum();
