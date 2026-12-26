function normalize(text) {
  return text.normalize('NFKD').toLowerCase().replaceAll('臺', '台')
    .replace(/\p{M}/gu, '').replace(/\band\b/g, '').replace(/[^\p{L}\p{N}]/gu, '');
}

function keywords(text) {
  // Separate mixed-language queries even when the keyboard added no spaces.
  return text.normalize('NFKC').replaceAll('的', ' ').replace(/(\p{Script=Han}+)/gu, ' $1 ')
    .split(/[^\p{L}\p{N}]+/u).map(normalize).filter(Boolean);
}

function samePosition(a, b) {
  return Math.abs(a.lat - b.lat) < .00001 && Math.abs(a.lng - b.lng) < .00001;
}

export async function readMap(name) {
  const response = await fetch(new URL(name, import.meta.url));
  if (!response.ok) throw new Error('Missing map data');
  return response.json();
}

let catalog;

export async function loadCatalog() {
  if (catalog) return catalog;
  const [cities, landmarks] = await Promise.all([
    readMap('cities.json?v=3'), readMap('landmarks.json?v=3').catch(() => [])
  ]);
  cities.world = Object.values(cities).flat();
  const cityNames = new Set(cities.world.map(([name]) => normalize(name)));
  const index = new Map();
  for (const [name, lat, lng, aliases, options] of [...cities.world, ...landmarks]) {
    const zoom = options?.zoom ?? (aliases ? 15 : 10);
    const detail = options?.detail || '';
    const keys = [name, ...(aliases || []), detail].filter(Boolean).map(normalize);
    index.set(normalize(name), {name, lat, lng, zoom, detail, keys});
  }
  function savedLocation(place) {
    const name = normalize(place.name);
    const point = index.get(name);
    if (point && samePosition(point, place)) return {point, keys: point.keys};
    return {keys: [name]};
  }
  const data = {cities, cityNames, index, savedLocation, keywords};
  if (landmarks.length) catalog = data;
  return data;
}

function localMatches({index, savedLocation}, saved, terms, words) {
  const matches = [];
  const marked = new Set();
  function add(point, keys) {
    let rank = Infinity;
    for (const term of terms) {
      for (const key of keys) {
        const start = key.indexOf(term);
        if (start >= 0) rank = Math.min(rank, key === term ? 0 : start + 1);
      }
    }
    if (rank === Infinity && words.length > 1 && words.every(word => keys.some(key => key.includes(word)))) {
      rank = 100;
    }
    if (rank !== Infinity) matches.push({...point, rank});
  }
  for (const place of saved) {
    const {id, name, lat, lng, photoIds} = place;
    const {point, keys} = savedLocation(place);
    if (point) marked.add(point);
    const detail = place.planned ? '想去的地方' : '已标记 · ' + photoIds.length + ' 张照片';
    add({id, name, lat, lng, zoom: 15, detail}, keys);
  }
  for (const point of index.values()) {
    if (!marked.has(point)) add(point, point.keys);
  }
  matches.sort((a, b) => a.rank - b.rank || a.name.length - b.name.length);
  return matches.slice(0, 5);
}

// A lookup is sent only on explicit submission, independently of album requests.
async function onlineMatches(query, signal) {
  const url = new URL('https://photon.komoot.io/api/');
  url.searchParams.set('q', query);
  url.searchParams.set('limit', '5');
  url.searchParams.set('lang', 'default');
  const response = await fetch(url, {signal, credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error'});
  if (!response.ok) throw new Error('Search unavailable');
  const {features} = await response.json();
  const results = [];
  for (const {geometry, properties} of features) {
    if (geometry?.type !== 'Point' || !Array.isArray(geometry.coordinates) || !properties) continue;
    const [lng, lat] = geometry.coordinates;
    if (!Number.isFinite(lng) || !Number.isFinite(lat) || Math.abs(lng) > 180 || Math.abs(lat) > 85) continue;
    const {name, street, housenumber, district, city, state, country, type} = properties;
    const streetAddress = [street, housenumber].filter(Boolean).join(' ');
    const title = name || streetAddress;
    if (typeof title !== 'string' || !title.trim()) continue;
    const address = [streetAddress, district, city, state, country].filter(part => part && part !== title);
    const detail = [...new Set(address)].join(' · ');
    const zoom = ['city', 'state', 'country'].includes(type) ? 10 : 16;
    results.push({name: title.trim().slice(0, 80), lat, lng, detail, zoom});
  }
  return results;
}

export function setupSearch(catalog, getSaved, choose) {
  const form = document.getElementById('search-city');
  const input = document.getElementById('query');
  const results = document.getElementById('matches');
  const cache = new Map();
  let pending;
  let preferred;
  let composing = false;

  function close() {
    pending?.abort();
    pending = null;
    preferred = null;
    results.hidden = true;
    results.replaceChildren();
  }
  function reset() {
    close();
    input.value = '';
    input.blur();
  }

  function offerMapSearch(query) {
    const link = document.createElement('a');
    const url = new URL('https://www.google.com/maps/search/');
    url.searchParams.set('api', '1');
    url.searchParams.set('query', query);
    link.href = url.href;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.className = 'external-search';
    link.textContent = '去 Google 地图找找 ↗';
    results.append(link);
  }

  function addChoice(point) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = point.label || point.name;
    if (point.detail) {
      const detail = document.createElement('small');
      detail.textContent = point.detail;
      button.append(detail);
    }
    button.onclick = () => {
      reset();
      choose(point);
    };
    results.append(button);
  }

  function showLocal() {
    close();
    const query = input.value.trim().normalize('NFKC');
    const coords = query.match(/^([+-]?\d{1,3}(?:\.\d+)?)\s*,\s*([+-]?\d{1,3}(?:\.\d+)?)$/);
    if (coords) {
      const lat = Number(coords[1]);
      const lng = Number(coords[2]);
      results.hidden = false;
      if (Math.abs(lat) > 85 || Math.abs(lng) > 180) {
        results.textContent = '请检查坐标，纬度在前，经度在后。';
        return;
      }
      addChoice({name: '', lat, lng, zoom: 17, label: lat + ', ' + lng});
      preferred = results.firstElementChild;
      return;
    }
    const term = normalize(query);
    if (!term) return;
    const terms = [term];
    const suffix = term.indexOf('市');
    if (suffix > 0 && catalog.cityNames.has(term.slice(0, suffix))) terms.push(term.replace('市', ''));
    const matches = localMatches(catalog, getSaved(), terms, keywords(query));
    matches.forEach(addChoice);
    if (matches.length === 1 || (matches[0]?.rank === 0 && matches[1]?.rank !== 0)) {
      preferred = results.firstElementChild;
    }
    const search = document.createElement('button');
    search.type = 'button';
    search.className = 'search-more';
    search.textContent = matches.length ? '联网搜索更多地点' : '联网搜索「' + input.value.trim() + '」';
    search.onclick = () => searchOnline(matches);
    results.append(search);
    if (!matches.length) preferred = search;
    results.hidden = false;
    results.scrollTop = 0;
  }

  async function searchOnline(local) {
    const query = input.value.trim();
    if (!query || pending) return;
    input.blur();
    const request = new AbortController();
    pending = request;
    preferred = null;
    const timer = setTimeout(() => request.abort(), 9000);
    results.textContent = '正在搜索地点…';
    try {
      const matches = cache.get(query) || await onlineMatches(query, request.signal);
      if (pending !== request) return;
      cache.set(query, matches);
      results.replaceChildren();
      local.forEach(addChoice);
      for (const match of matches) {
        if (!local.some(point => samePosition(point, match) && normalize(point.name) === normalize(match.name))) {
          addChoice(match);
        }
      }
      if (!matches.length) results.append(local.length ? '没有更多结果。' : '没搜到，试试加上城市名，或粘贴经纬度。');
      const credit = document.createElement('a');
      credit.href = 'https://www.openstreetmap.org/copyright';
      credit.target = '_blank';
      credit.rel = 'noopener noreferrer';
      credit.textContent = 'Photon · © OpenStreetMap';
      results.append(credit);
      offerMapSearch(query);
      results.scrollTop = 0;
    } catch {
      if (pending !== request) return;
      showLocal();
      results.prepend('暂时连不上，稍后再试，或在地图上点选。');
      offerMapSearch(query);
    } finally {
      clearTimeout(timer);
      if (pending === request) pending = null;
    }
  }

  input.addEventListener('compositionstart', () => { composing = true; });
  input.addEventListener('compositionend', () => { composing = false; });
  input.oninput = input.onfocus = showLocal;
  form.onsubmit = event => {
    event.preventDefault();
    if (composing || pending) return;
    if (preferred) preferred.click();
    else results.querySelector('button')?.focus();
  };
  form.onkeydown = event => {
    if (event.key !== 'Escape' || event.isComposing) return;
    event.preventDefault();
    close();
    input.blur();
  };
  document.addEventListener('pointerdown', event => {
    if (!form.contains(event.target)) close();
  });
  return reset;
}
