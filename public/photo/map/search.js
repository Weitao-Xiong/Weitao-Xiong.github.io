function normalize(text) {
  return text.normalize('NFKC').toLowerCase().replaceAll('臺', '台').replace(/[\s·,，-]/g, '');
}

function localMatches(index, saved, terms) {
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
    if (rank !== Infinity) matches.push({...point, rank});
  }
  for (const {id, name, lat, lng, photoIds} of saved) {
    const point = index.get(name);
    const sameLocation = point && Math.abs(point.lat - lat) < .00001 && Math.abs(point.lng - lng) < .00001;
    if (sameLocation) marked.add(point);
    const keys = sameLocation ? point.keys : [normalize(name)];
    add({id, name, lat, lng, zoom: 15, detail: '已标记 · ' + photoIds.length + ' 张照片'}, keys);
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

export function setupSearch(cities, landmarks, getSaved, choose) {
  const form = document.getElementById('search-city');
  const input = document.getElementById('query');
  const results = document.getElementById('matches');
  const cityNames = new Set(cities.map(([name]) => normalize(name)));
  const index = new Map();
  for (const [name, lat, lng, aliases] of [...cities, ...landmarks]) {
    index.set(name, {name, lat, lng, zoom: aliases ? 15 : 10, keys: [name, ...(aliases || [])].map(normalize)});
  }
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
  function addChoice(point) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = point.name;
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
    const term = normalize(input.value);
    if (!term) return;
    const terms = [term];
    const suffix = term.indexOf('市');
    if (suffix > 0 && cityNames.has(term.slice(0, suffix))) terms.push(term.replace('市', ''));
    const matches = localMatches(index, getSaved(), terms);
    matches.forEach(addChoice);
    if (matches.length === 1 || (matches[0]?.rank === 0 && matches[1]?.rank !== 0)) {
      preferred = results.firstElementChild;
    }
    const search = document.createElement('button');
    search.type = 'button';
    search.className = 'search-more';
    search.textContent = matches.length ? '联网搜索更多地点' : '联网搜索「' + input.value.trim() + '」';
    search.onclick = searchOnline;
    results.append(search);
    if (!matches.length) preferred = search;
    results.hidden = false;
    results.scrollTop = 0;
  }

  async function searchOnline() {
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
      matches.forEach(addChoice);
      if (!matches.length) results.textContent = '没搜到，试试加上城市名，或在地图上点选。';
      const credit = document.createElement('a');
      credit.href = 'https://www.openstreetmap.org/copyright';
      credit.target = '_blank';
      credit.rel = 'noopener noreferrer';
      credit.textContent = 'Photon · © OpenStreetMap';
      results.append(credit);
      results.scrollTop = 0;
    } catch {
      if (pending !== request) return;
      showLocal();
      results.prepend('暂时连不上，稍后再试，或在地图上点选。');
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
