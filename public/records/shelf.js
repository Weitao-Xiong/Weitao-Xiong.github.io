'use strict';

const exile = {
  title: 'exile', artist: 'Taylor Swift',
  url: 'https://music.apple.com/my/album/exile-feat-bon-iver/1524801260?i=1524801587'
};
const inks = ['#994334', '#416253', '#386275', '#7b4e59', '#9a5828'];
const shelf = el('shelf');
const listening = el('listening');
const photoId = query.get('photo');
let selectedSong = query.get('song');
let photos;
let selectedPhotos;
let pickerVersion = 0;
let photoRequest;
let pairingVersion = 0;

function photoList() {
  if (photos) return Promise.resolve(photos);
  photoRequest ??= albumStore.list().then(rows => {
    photos = rows;
    return rows;
  }).finally(() => { photoRequest = null; });
  return photoRequest;
}

function picture(id, caption = '') {
  const image = node('img');
  image.alt = caption || '那天的照片';
  image.width = image.height = 120;
  image.loading = 'lazy';
  image.draggable = false;
  image.src = (ALBUM_GATEWAY || ALBUM_API_BASE) + '/api/photos/' + id + '/preview';
  image.onerror = () => {
    image.onerror = null;
    if (ALBUM_GATEWAY) image.src = ALBUM_API_BASE + '/api/photos/' + id + '/preview';
  };
  return image;
}

function external(text, href) {
  const link = node('a', text + ' ↗');
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  link.href = href;
  return link;
}

function isExile(item) {
  return item.title.toLowerCase() === 'exile' && /taylor swift/i.test(item.artist);
}

function recordArt(entry) {
  const outer = node('span', '', 'record-art');
  outer.setAttribute('aria-hidden', 'true');
  const disc = node('span', '', 'vinyl');
  const color = inks[parseInt(entry.id.slice(0, 4), 16) % inks.length];
  outer.style.setProperty('--label-ink', color);
  const sleeve = node('span', '', 'sleeve');
  if (isExile(entry)) {
    const cover = node('img');
    cover.src = 'folklore.webp';
    cover.alt = '';
    sleeve.append(cover);
  } else if (entry.photoIds.length) {
    sleeve.append(picture(entry.photoIds[0]));
  } else {
    const cover = node('img');
    const artwork = ['case.webp', '../coffee/flower.webp', '../coffee/lake.webp', '../coffee/cat.webp', '../coffee/cup.webp'];
    cover.src = artwork[parseInt(entry.id.slice(4, 8), 16) % artwork.length];
    cover.alt = '';
    sleeve.classList.add('illustrated');
    sleeve.append(cover);
  }
  outer.append(disc, sleeve);
  return outer;
}

function showRecord(entry) {
  listening.hidden = false;
  const header = node('div', '', 'row');
  header.append(button('回到唱片架', () => {
    selectedSong = null;
    query.delete('song');
    history.replaceState(null, '', './' + (query.size ? '?' + query : ''));
    paint();
    document.getElementById('song-' + entry.id)?.focus();
  }));
  if (canEdit()) header.append(button('编辑歌曲', () => openEntry(entry), 'edit-note'));
  const layout = node('div', '', 'playing');
  const album = node('div', '', 'record-info');
  const heading = node('h2', entry.title);
  heading.tabIndex = -1;
  album.append(heading);
  if (entry.artist) album.append(node('p', entry.artist, 'artist'));
  const detail = node('div', '', 'metadata');
  if (entry.date) detail.append(node('time', entry.date.replaceAll('-', '.')));
  if (entry.location) detail.append(placeLink(entry));
  album.append(detail);
  if (entry.note) album.append(node('p', entry.note, 'story'));
  const links = node('div', '', 'listen-on');
  const terms = encodeURIComponent([entry.title, entry.artist].filter(Boolean).join(' '));
  if (entry.url) links.append(external('去听这首歌', entry.url));
  else if (isExile(entry)) links.append(external('Apple Music', exile.url));
  else links.append(external('Apple Music', 'https://music.apple.com/my/search?term=' + terms));
  if (!entry.url.includes('spotify.com/')) links.append(external('Spotify', 'https://open.spotify.com/search/' + terms));
  if (!entry.url.includes('music.163.com/')) links.append(external('网易云音乐', 'https://music.163.com/#/search/m/?s=' + terms));
  album.append(links);
  layout.append(recordArt(entry), album);
  listening.replaceChildren(header, layout);
  if (entry.photoIds.length) {
    const prints = node('div', '', 'linked-photos');
    for (const id of entry.photoIds) {
      const link = node('a');
      link.href = '../photo/?photo=' + id;
      link.append(picture(id));
      prints.append(link);
    }
    listening.append(prints);
  }
}

function openSong(id) {
  selectedSong = id;
  if (!photoId) {
    query.set('song', id);
    history.replaceState(null, '', './?' + query);
  }
  paint();
  listening.querySelector('h2')?.focus({preventScroll: true});
  listening.scrollIntoView({block: 'nearest'});
}

function recordRow(entry) {
  const item = node('div', '', 'record-row');
  const pick = button('', () => openSong(entry.id), 'record-pick');
  pick.id = 'song-' + entry.id;
  const caption = node('span', '', 'song-text');
  caption.append(node('span', entry.title, 'song-title'));
  if (entry.artist) caption.append(node('span', entry.artist, 'artist'));
  const stamp = [entry.date.replaceAll('-', '.'), entry.location].filter(Boolean).join(' · ');
  if (stamp) caption.append(node('span', stamp, 'record-date'));
  pick.append(recordArt(entry), caption);
  item.append(pick);
  if (photoId && canEdit() && photos?.some(photo => photo.id === photoId)) {
    const linked = entry.photoIds.includes(photoId);
    const toggle = button(linked ? '取消配歌' : '选这首', () => {
      const ids = linked ? entry.photoIds.filter(id => id !== photoId) : [...entry.photoIds, photoId];
      changeEntry('PATCH', {...entry, photoIds: ids}, entry, toggle);
    }, 'pair-song');
    toggle.setAttribute('aria-pressed', String(linked));
    item.append(toggle);
  } else if (!photoId) {
    const arrow = node('span', '›', 'next-record');
    arrow.setAttribute('aria-hidden', 'true');
    pick.append(arrow);
  }
  return item;
}

async function showPairing() {
  if (!photoId || !canEdit()) return;
  const version = pairingVersion;
  try {
    const list = await photoList();
    if (version !== pairingVersion || !canEdit() || selectedSong) return;
    if (!list.some(photo => photo.id === photoId)) {
      message('error', '找不到这张照片了，请回到相册再选一次。');
      return;
    }
    const link = el('return-photo');
    link.href = '../photo/?photo=' + photoId;
    link.querySelector('img').replaceWith(picture(photoId));
    el('pairing').hidden = false;
    const count = entries.filter(entry => entry.photoIds.includes(photoId)).length;
    message('paired-count', count ? '已配 ' + count + ' 首歌' : '选架上的歌，或收藏一首新的。');
    if (!shelf.querySelector('.pair-song')) shelf.replaceChildren(...entries.map(recordRow));
  } catch (reason) {
    message('error', reason.message);
  }
}

function renderRecords(visible) {
  pairingVersion++;
  const chosen = visible.find(item => item.id === selectedSong);
  el('pairing').hidden = true;
  el('count').textContent = visible.length ? '共 ' + visible.length + ' 首歌' : '';
  el('empty').querySelector('h2').textContent = contextPlace ? '那天在这里听了什么？' : '第一首，放《exile》吗？';
  listening.hidden = !chosen;
  shelf.hidden = !visible.length || !!chosen;
  el('new-entry').hidden = !!chosen;
  if (chosen) showRecord(chosen);
  else {
    selectedSong = null;
    shelf.replaceChildren(...visible.map(recordRow));
    if (photoId && canEdit()) showPairing();
  }
}

function photoCount() {
  el('selection-label').textContent = selectedPhotos.size ? '已配 ' + selectedPhotos.size + ' 张照片' : '给照片配歌';
}

async function populatePhotos() {
  const version = ++pickerVersion;
  message('picker-status', '正在翻相册…');
  try {
    const list = await photoList();
    if (version !== pickerVersion || !entryDialog.open) return;
    message('picker-status', list.length ? '' : '相册里还没有照片，之后也能再配。');
    for (const [index, photo] of list.entries()) {
      const label = node('label');
      const check = node('input');
      check.type = 'checkbox';
      check.checked = selectedPhotos.has(photo.id);
      check.setAttribute('aria-label', photo.caption || '第 ' + (index + 1) + ' 张照片');
      check.onchange = () => {
        if (check.checked) selectedPhotos.add(photo.id);
        else selectedPhotos.delete(photo.id);
        photoCount();
      };
      label.append(check, picture(photo.id, photo.caption));
      if (photo.date) label.append(node('span', photo.date.replaceAll('-', '.')));
      el('photo-options').append(label);
    }
  } catch (reason) {
    message('picker-status', reason.message + '收起后再试。');
  }
}

el('photo-picker').ontoggle = event => {
  if (event.target.open && !el('photo-options').children.length) populatePhotos();
};
el('start-exile').onclick = () => openEntry(null, exile);
document.addEventListener('contextmenu', event => {
  if (event.target.closest('.linked-photos, .sleeve, #pairing')) event.preventDefault();
});

startJournal({
  editTitle: '编辑歌曲', saveTitle: '放上唱片架', focus: 'title',
  refreshed() { photos = null; },
  confirmDelete: '把这首歌从唱片架上取下吗？配歌会一起解除，照片仍在相册里。',
  render: renderRecords,
  populate(item) {
    for (const field of ['title', 'artist', 'url']) el(field).value = item[field] || '';
    pickerVersion++;
    el('photo-picker').open = false;
    el('photo-options').replaceChildren();
    selectedPhotos = new Set(item.photoIds || []);
    if (!item.id && photoId && photos?.some(p => p.id === photoId)) {
      selectedPhotos.add(photoId);
      const date = photos.find(p => p.id === photoId).date;
      if (date) el('date').value = date;
    }
    photoCount();
  },
  collect(data) {
    data.photoIds = [...selectedPhotos];
  },
  changed(saved) {
    selectedSong = photoId ? null : saved?.id;
    if (!photoId) {
      if (selectedSong) query.set('song', selectedSong);
      else query.delete('song');
      history.replaceState(null, '', './' + (query.size ? '?' + query : ''));
    }
  }
});
