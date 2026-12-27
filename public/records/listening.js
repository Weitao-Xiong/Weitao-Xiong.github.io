'use strict';

const player = el('apple-player');
const playerHost = el('apple-player-host');
const playerRegion = el('apple-account-region');
const shelfPage = document.querySelector('main');
const musicWindow = createMusicWindow(player, el('album-player-dock'), shelfPage);
const regionKey = 'winter-post.apple-region';
let activeItem;
let currentView = '';
let playerOpener;
let connectionTimer;
let searchRequest;

try {
  const region = localStorage.getItem(regionKey);
  if (Array.from(playerRegion.options).some(option => option.value === region)) playerRegion.value = region;
} catch { /* A private tab can keep the choice for this visit. */ }
let storefront = playerRegion.value;

function appleItem(link) {
  if (!link) return;
  let url;
  try { url = new URL(link); } catch { return; }
  if (url.origin !== 'https://music.apple.com') return;
  const match = url.pathname.match(/^\/(?:[a-z]{2}\/)?(album|song)\/(?:([^/]+)\/)?(\d+)\/?$/i);
  if (!match) return;
  const [, kind, slug, id] = match;
  const trackId = kind === 'song' ? id : url.searchParams.get('i');
  if (trackId && !/^\d+$/.test(trackId)) return;
  return {path: kind + '/' + (slug ? slug + '/' : '') + id, trackId};
}

function listenButton(text, album, track, className) {
  const control = button(text, () => listenToAlbum(album, track, control), className);
  control.setAttribute('aria-label', '试听 ' + track.title);
  control.setAttribute('aria-controls', player.id);
  return control;
}

function listenToAlbum(album, track, control) {
  openPlayer({
    path: 'album/' + album.slug + '/' + album.id,
    trackId: track?.id,
    title: track?.title || album.title,
    cover: album.key + '.webp'
  }, control);
}

function updatePlayerControls() {
  const expanded = !player.hidden && !player.classList.contains('compact');
  const albumOpen = expanded && !activeItem.trackId && activeItem.path.endsWith('/' + currentAlbum?.id);
  el('listen-album').textContent = albumOpen ? '查看歌单' : '试听这张';
  el('listen-album').setAttribute('aria-expanded', String(albumOpen));
  el('expand-player').setAttribute('aria-expanded', String(expanded));
  el('fold-label').textContent = expanded ? '收起' : '展开';
  el('player-body').inert = !expanded;
  for (const row of trackList.children) {
    const selected = !player.hidden && row.dataset.track === activeItem.trackId;
    row.querySelector('.track-name').setAttribute('aria-expanded', String(expanded && selected));
    row.classList.toggle('on-deck', selected);
  }
}

function syncPlayer(view) {
  if (view === null || view !== currentView) {
    currentView = view;
    searchRequest?.abort();
    if (activeItem) musicWindow.show(view === activeItem.view ? 'docked' : 'compact');
  }
  updatePlayerControls();
  musicWindow.layout();
}

function focusPlayer() {
  musicWindow.show(shelfPage.hidden ? 'floating' : 'docked');
  updatePlayerControls();
  el('expand-player').focus({preventScroll: true});
  if (shelfPage.hidden) return;
  const block = player.offsetHeight + 24 > window.innerHeight ? 'start' : 'nearest';
  player.scrollIntoView({block, behavior: quietMotion.matches ? 'instant' : 'smooth'});
}

function collapsePlayer() {
  if (player.hidden || player.classList.contains('compact')) return false;
  musicWindow.show('compact');
  updatePlayerControls();
  el('expand-player').focus({preventScroll: true});
  return true;
}

function loadEmbed() {
  clearTimeout(connectionTimer);
  if (!navigator.onLine) {
    playerHost.replaceChildren();
    message('apple-player-status', '网络断开了，连上网后点「重新连接」。');
    return;
  }
  const url = new URL('https://embed.music.apple.com/' + storefront + '/' + activeItem.path);
  if (activeItem.trackId && activeItem.path.startsWith('album/')) url.searchParams.set('i', activeItem.trackId);
  url.searchParams.set('theme', 'light');
  message('apple-player-status', '正在连接 Apple Music…');
  const previous = playerHost.firstElementChild;
  const frame = previous?.src === url.href ? previous : node('iframe');
  frame.title = 'Apple Music · ' + activeItem.title;
  frame.allow = 'autoplay *; encrypted-media *; fullscreen *; clipboard-write';
  frame.referrerPolicy = 'strict-origin';
  frame.height = activeItem.trackId ? 175 : 450;
  frame.onload = () => {
    if (!frame.isConnected) return;
    clearTimeout(connectionTimer);
    message('apple-player-status', '');
  };
  frame.onerror = () => {
    if (!frame.isConnected) return;
    clearTimeout(connectionTimer);
    message('apple-player-status', '播放器没能打开，点「重新连接」再试一次。');
  };
  connectionTimer = setTimeout(() => {
    message('apple-player-status', '连接有些慢，可以点「重新连接」。');
  }, 12000);
  frame.src = url.href;
  if (previous !== frame) playerHost.replaceChildren(frame);
}

function openPlayer(item, control) {
  const same = activeItem?.path === item.path && activeItem.trackId === item.trackId;
  playerOpener = control;
  if (!same || !playerHost.firstElementChild) {
    activeItem = item;
    const [title, credit] = item.title.split(/\s+(?=\(feat\. )/i, 2);
    el('player-title').textContent = title;
    if (credit) el('player-title').append(node('small', ' ' + credit));
    el('player-drag').setAttribute('aria-label', item.title + '，展开播放器');
    el('player-art').src = item.cover || 'case.webp';
    el('login-help').open = false;
    playerRegion.value = storefront;
    loadEmbed();
  }
  activeItem.view = currentView;
  activeItem.url = location.href;
  focusPlayer();
}

el('expand-player').onclick = () => {
  if (!collapsePlayer()) focusPlayer();
};
el('player-drag').onclick = event => {
  if (!event.defaultPrevented) focusPlayer();
};
el('close-player').onclick = () => {
  clearTimeout(connectionTimer);
  playerHost.replaceChildren();
  musicWindow.show(null);
  activeItem = null;
  updatePlayerControls();
  const fallback = currentAlbum ? el('listen-album') : el('shelf-title');
  const target = el('journal-page') || (playerOpener?.getClientRects().length ? playerOpener : fallback);
  target.focus({preventScroll: true});
  playerOpener = null;
};
el('retry-apple-player').onclick = loadEmbed;
el('reconnect-apple-region').onclick = () => {
  storefront = playerRegion.value;
  try { localStorage.setItem(regionKey, storefront); } catch {}
  el('login-help').open = false;
  loadEmbed();
  focusPlayer();
};

function recordListening(entry, catalogMatch) {
  const controls = node('div', '', 'listen-on');
  const item = appleItem(entry.url);
  if (catalogMatch) {
    controls.append(listenButton('试听这首', catalogMatch.album, catalogMatch.track, 'listen'));
  } else if (item) {
    const play = button(item.trackId ? '试听这首' : '试听这张', () => {
      openPlayer({...item, title: entry.title}, play);
    }, 'listen');
    play.setAttribute('aria-controls', player.id);
    controls.append(play);
  } else {
    const results = node('div', '', 'song-matches');
    const find = button('找歌试听', () => findSong(entry, find, results), 'listen');
    results.setAttribute('role', 'status');
    controls.append(find, results);
  }
  return controls;
}

async function findSong(entry, control, results) {
  searchRequest?.abort();
  const request = new AbortController();
  searchRequest = request;
  const timer = setTimeout(() => request.abort(), 10000);
  control.disabled = true;
  results.textContent = '正在找这首歌…';
  const params = new URLSearchParams({
    term: [entry.title, entry.artist].join(' ').trim(),
    country: storefront === 'cn' ? 'my' : storefront,
    entity: 'song', limit: '5'
  });
  try {
    const response = await fetch('https://itunes.apple.com/search?' + params, {
      signal: request.signal, credentials: 'omit', referrerPolicy: 'no-referrer'
    });
    if (!response.ok) throw new Error();
    const data = await response.json();
    if (!control.isConnected || request !== searchRequest) return;
    results.replaceChildren();
    for (const song of data.results) {
      const item = appleItem(song.trackViewUrl);
      if (!item?.trackId) continue;
      const pick = button(song.trackName + ' · ' + song.artistName, () => {
        openPlayer({...item, title: song.trackName}, pick);
      }, 'paper-link');
      results.append(pick);
    }
    if (!results.children.length) results.textContent = '没找到这首歌，可以在编辑时填入 Apple Music 链接。';
  } catch {
    if (request === searchRequest) results.textContent = '暂时没能找到，请再试一次。';
  } finally {
    clearTimeout(timer);
    control.disabled = false;
    if (request === searchRequest) searchRequest = null;
  }
}
