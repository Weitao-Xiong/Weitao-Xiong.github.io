'use strict';
const ALBUM_API_BASE = 'https://christmas-shared-album.album-worker.workers.dev';
const ALBUM_GATEWAY = 'https://winter-album-wx.pages.dev';
const sessionName = 'photo.editor.' + ALBUM_API_BASE;
let editorToken = '';
let expiryTimer;
let lockPending = false;
let loginAttempt = 0;
const canEdit = () => !ALBUM_API_BASE || !!editorToken;
const error = (message, status = 0) => Object.assign(new Error(message), { status });
const missing = () => error('这张照片已经移走了，请刷新相册。', 404);

function sharedAlbum() {
    let activeBase = ALBUM_GATEWAY || ALBUM_API_BASE;

    async function send(base, path, method, data, timeout) {
      const login = path === 'session' && method === 'POST';
      const restricted = !login && (method !== 'GET' || path.endsWith('/image') || path === 'session' || path === 'places/editor');
      const token = restricted ? editorToken : '';
      if (restricted && !token) throw error('请先输入编辑密码。', 401);
      const headers = token ? { Authorization: 'Bearer ' + token } : {};
      const upload = data instanceof FormData;
      if (data && !upload) headers['Content-Type'] = 'application/json';
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeout);
      try {
        const response = await fetch(base + '/api/' + path, {
          method, headers, signal: controller.signal, cache: 'no-store', redirect: 'error',
          body: upload ? data : JSON.stringify(data)
        });
        if (!response.ok) {
          if (response.status === 401 && token && token === editorToken) lockAlbum();
          const result = await response.json().catch(() => null);
          throw error(result?.error || '相册服务暂时打不开，请稍后再试。', response.status);
        }
        if (path.endsWith('/image') || path.endsWith('/preview')) {
          if (!response.headers.get('Content-Type')?.startsWith('image/')) throw error('照片没读完，请再试一次。');
          return await response.blob();
        }
        return await response.json();
      } catch (reason) {
        if (reason.status) throw reason;
        if (!navigator.onLine) throw error('网络断开了，请连接后再试。');
        if (controller.signal.aborted) throw error('连接相册超时了，请换个网络再试。', 408);
        if (reason instanceof SyntaxError) throw error('相册内容没读完，请再试一次。');
        throw error('暂时连不上相册。换个网络试试吧。');
      } finally {
        clearTimeout(timer);
      }
    }

    async function request(path, method = 'GET', data) {
      const base = activeBase;
      const alternate = base === ALBUM_API_BASE ? ALBUM_GATEWAY : ALBUM_API_BASE;
      const listing = method === 'GET' && ['photos', 'places', 'places/editor', 'coffee', 'records'].includes(path);
      const timeout = path === 'session' ? 10000 : data instanceof FormData ? 120000 : 45000;
      // A lost write response can still mean success. Only retry reads automatically.
      const attempts = [[base, listing ? 6000 : timeout]];
      if (method === 'GET' && alternate) attempts.push([alternate, listing ? 3500 : timeout]);
      if (listing) attempts.push([base, 10000]);
      for (const [index, attempt] of attempts.entries()) {
        const [host, limit] = attempt;
        if (index && host === base) await new Promise(resolve => setTimeout(resolve, 650));
        try {
          const result = await send(host, path, method, data, limit);
          if (index) activeBase = host;
          return result;
        } catch (reason) {
          if (!navigator.onLine || ![0, 408, 502, 504].includes(reason.status)) throw reason;
          if (method !== 'GET' && alternate && activeBase === base) activeBase = alternate;
          if (index === attempts.length - 1) throw reason;
        }
      }
    }

    return {
      shared: true,
      request,
      login: password => request('session', 'POST', {password}),
      verify: () => request('session'),
      async list() {
        const { photos } = await request('photos');
        if (!Array.isArray(photos)) throw error('相册内容没读完，请再试一次。');
        return photos;
      },
      image: id => request('photos/' + id + (canEdit() ? '/image' : '/preview')),
      async add(file, requestId, original) {
        const form = new FormData();
        form.set('file', file);
        form.set('requestId', requestId);
        if (original) {
          form.set('caption', original.caption);
          form.set('date', original.date);
          form.set('wide', String(original.wide));
        }
        return (await request('photos', 'POST', form)).photo;
      },
      async update(id, changes) {
        return (await request('photos/' + id, 'PATCH', changes)).photo;
      },
      async order(ids) {
        return (await request('photos/order', 'PATCH', { ids })).photos;
      },
      async remove(id) { await request('photos/' + id, 'DELETE'); },
      async places(privateMap = false) { return (await request(privateMap ? 'places/editor' : 'places')).places; },
      async addPlace(place) { return (await request('places', 'POST', place)).place; },
      async updatePlace(id, changes) { return (await request('places/' + id, 'PATCH', changes)).place; },
      async removePlace(id, revision) { await request('places/' + id + '?revision=' + revision, 'DELETE'); }
    };
}

const el = id => document.getElementById(id);

const pageName = document.body.dataset.page;
document.querySelector('main').insertAdjacentHTML('afterbegin', `
  <div class="row">
    <button id="back" hidden><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 12H4m7-7-7 7 7 7"/></svg>回到贺卡</button>
    <span id="mode" hidden>仅保存在此浏览器</span>
  </div>
  <div id="journal-tools">
    <nav id="views" aria-label="生活手帐">
      <a id="all-tab" data-page="photo" href="../photo/">相册</a>
      <a id="map-tab" data-page="places" href="../places/">足迹</a>
      <a id="coffee-tab" data-page="coffee" href="../coffee/">护照</a>
      <a id="records-tab" data-page="records" href="../records/">唱片</a>
    </nav>
    <button id="access" aria-haspopup="dialog" hidden>
      <span id="access-label">编辑手帐</span>
    </button>
  </div>`);
document.body.insertAdjacentHTML('beforeend', `
<dialog id="unlock" aria-labelledby="unlock-title" aria-describedby="unlock-note">
  <form id="unlock-form">
    <h2 id="unlock-title">一起写手帐</h2>
    <p id="unlock-note">输入编辑密码，就能写手帐、保存原图，也能翻看「下次一起去」。</p>
    <input id="password" type="password" inputmode="numeric" autocomplete="current-password" enterkeyhint="done" aria-label="6 位编辑密码" placeholder="6 位编辑密码" required maxlength="6" pattern="[0-9]{6}" autofocus>
    <p id="password-error" role="alert" hidden></p>
    <div class="row">
      <button id="cancel-unlock" type="button">取消</button>
      <button id="confirm-unlock" class="primary" type="submit">开始编辑</button>
    </div>
  </form>
</dialog>
`);
for (const tab of el('views').children) {
  if (tab.dataset.page === pageName) tab.setAttribute('aria-current', 'page');
}

// Some mobile browsers only set :active after touchend. Keep native click and
// scrolling behavior, and let a short tap finish its press while the action runs.
const quietMotion = matchMedia('(prefers-reduced-motion: reduce)');
let touchPress;
function clearPress() {
  if (!touchPress) return;
  clearTimeout(touchPress.timer);
  touchPress.control.removeAttribute('data-pressed');
  touchPress = null;
}
document.addEventListener('pointerdown', event => {
  clearPress();
  if (event.pointerType === 'mouse' || !event.isPrimary || event.button || quietMotion.matches) return;
  const control = event.target.closest('button:enabled, a[href], summary, #motif-list label, #photo-options label, #staged-photos label');
  if (!control || control.closest('[inert], .leaflet-control-attribution, .leaflet-disabled')) return;
  touchPress = {control, id: event.pointerId, start: performance.now()};
  control.setAttribute('data-pressed', '');
}, {passive: true});
document.addEventListener('pointerup', event => {
  if (touchPress?.id !== event.pointerId) return;
  const left = 65 - (performance.now() - touchPress.start);
  if (left <= 0) clearPress();
  else touchPress.timer = setTimeout(clearPress, left);
}, {passive: true});
document.addEventListener('pointercancel', clearPress, {passive: true});
window.addEventListener('pagehide', clearPress);
window.addEventListener('blur', clearPress);

// The marker travels independently of the four real page links.
const views = el('views');
views.addEventListener('click', event => {
  const tab = event.target.closest('a[data-page]');
  if (!tab || event.defaultPrevented || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  views.dataset.destination = tab.dataset.page;
});
window.addEventListener('pageshow', () => { delete views.dataset.destination; });

// Connect the same-origin reader before photos and map tiles finish loading.
const journalFrame = window.frameElement?.id === 'journal-page' ? window.frameElement : null;
journalFrame?.dispatchEvent(new Event('journal-ready'));

const unlock = el('unlock');
const password = el('password');
const confirmUnlock = el('confirm-unlock');

function sessionExpiry(token) {
  return /^\d{13}\.[a-f0-9]{64}$/.test(token) ? Number(token.split('.')[0]) : 0;
}

function storedSession() {
  let token = '';
  try { token = sessionStorage.getItem(sessionName) || ''; } catch {}
  return sessionExpiry(token) > Date.now() ? token : '';
}

function setSession(token) {
  clearTimeout(expiryTimer);
  editorToken = token;
  if (token) expiryTimer = setTimeout(lockAlbum, sessionExpiry(token) - Date.now());
  try {
    if (token) sessionStorage.setItem(sessionName, token);
    else sessionStorage.removeItem(sessionName);
  } catch {} // Private browsing can restrict storage. The open page still works.
  document.documentElement.classList.toggle('editing', canEdit());
  el('mode').hidden = albumStore.shared;
  el('access').hidden = !albumStore.shared;
  el('access').setAttribute('aria-haspopup', token ? 'false' : 'dialog');
  el('access-label').textContent = token ? '退出编辑' : '编辑手帐';
  el('atlas')?.setAttribute('aria-label', canEdit() ? '点地图标记地点，或移动地图后按回车选取中心点' : '足迹地图，点标记查看照片');
}

el('access').onclick = () => {
  if (canEdit()) return lockAlbum();
  delete unlock.dataset.action;
  message('password-error', '');
  unlock.showModal();
};
el('cancel-unlock').onclick = () => unlock.close();
unlock.onclose = () => {
  loginAttempt++;
  password.value = '';
  confirmUnlock.disabled = false;
  confirmUnlock.removeAttribute('aria-busy');
};
el('unlock-form').onsubmit = async event => {
  event.preventDefault();
  if (confirmUnlock.disabled) return;
  const attempt = ++loginAttempt;
  confirmUnlock.disabled = true;
  confirmUnlock.setAttribute('aria-busy', 'true');
  message('password-error', '');
  try {
    const {token} = await albumStore.login(password.value);
    if (!unlock.open || attempt !== loginAttempt) return;
    if (sessionExpiry(token) <= Date.now()) throw error('请检查设备的日期和时间。');
    unlock.close();
    setSession(token);
    await afterLogin();
  } catch (reason) {
    if (unlock.open && attempt === loginAttempt) {
      message('password-error', reason.message);
      password.focus();
      password.select();
      confirmUnlock.disabled = false;
      confirmUnlock.removeAttribute('aria-busy');
    }
  }
};

function message(id, text) {
  el(id).textContent = text;
  el(id).hidden = !text;
}

async function restoreSession() {
  if (albumStore.shared) {
    try { localStorage.removeItem('christmas.memories.' + ALBUM_API_BASE); } catch {}
    editorToken = storedSession();
    if (editorToken && navigator.onLine) {
      // Retain offline staging during a network outage. The server checks every original and write.
      setBusy(true, {reading: true});
      try { await albumStore.verify(); } catch {} finally { setBusy(false); }
    }
  }
  setSession(editorToken);
}
