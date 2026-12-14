import './leaflet/leaflet.js';

const L = window.L;
const el = id => document.getElementById(id);
const areas = {
  world: [[-57, -179.9], [81, 179.9]],
  china: [[16.5, 73], [54, 135.5]],
  malaysia: [[.5, 99.3], [7.5, 119.6]]
};
const continents = [
  ['亚洲', 40, 100], ['非洲', 0, 15], ['欧洲', 57, 10],
  ['北美洲', 44, -106], ['南美洲', -20, -62], ['大洋洲', -25, 134]
];
const streetZoom = 8;

// Natural Earth 1:50m land, water and administrative geometry, WGS84.
function inRegion({lat, lng}, area, regions, cities) {
  if (!regions[area]) return true;
  if (!L.latLngBounds(areas[area]).contains([lat, lng])) return false;
  // Keep small islands and coastal towns even when the simplified map omits them.
  if (cities[area].some(([, y, x]) => (lat - y) ** 2 + (lng - x) ** 2 < .055 ** 2)) return true;
  return regions[area].coordinates.some(([ring]) => {
    let inside = false;
    for (let i = 1; i < ring.length; i++) {
      const [x, y] = ring[i - 1];
      const [endX, endY] = ring[i];
      const dx = endX - x;
      const dy = endY - y;
      if ((y > lat) !== (endY > lat) && lng < x + dx * (lat - y) / dy) inside = !inside;
      const ratio = ((lng - x) * dx + (lat - y) * dy) / (dx * dx + dy * dy);
      const t = Math.max(0, Math.min(1, ratio));
      if ((lng - x - t * dx) ** 2 + (lat - y - t * dy) ** 2 < .006 ** 2) return true;
    }
    return inside;
  });
}

async function readMap(name) {
  const response = await fetch(new URL(name, import.meta.url));
  if (!response.ok) throw new Error('Missing map data');
  return response.json();
}

// Labels and searches stay in the album. Only street-level views need remote tiles.
function addPaperMap(map, earth, regions, cities, pins, markPoint) {
  const coast = {interactive: false, weight: 1, color: '#90a991', fillColor: '#f4ebcf', fillOpacity: 1};
  const paper = L.layerGroup([
    L.geoJSON(earth.land, {style: coast}),
    L.geoJSON(regions.borders, {style: {interactive: false, weight: .8, color: '#b0a785'}}),
    L.geoJSON(earth.water, {style: {...coast, fillColor: '#bcd9d7'}}),
    L.geoJSON(earth.rivers, {style: {interactive: false, color: '#93bebd', weight: 1.3, opacity: .9}})
  ]);
  const towns = L.layerGroup().addTo(map);
  const emphasis = L.layerGroup().addTo(map);
  const streets = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    minZoom: streetZoom, maxZoom: 19, noWrap: true, referrerPolicy: 'strict-origin',
    attribution: '© <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">OpenStreetMap</a>'
  });
  streets.on('loading', () => { el('tile-note').hidden = true; });
  streets.on('tileerror', () => { el('tile-note').hidden = !map.hasLayer(streets); });
  el('city-view').onclick = () => map.setZoom(streetZoom - 1, {animate: false});

  function highlight() {
    emphasis.clearLayers();
    const region = regions[el('atlas').dataset.area];
    if (!region || map.getZoom() >= streetZoom) return;
    L.geoJSON(region, {style: {interactive: false, color: '#538063', weight: 1.4,
      fillColor: '#b0cc8b', fillOpacity: .46}}).addTo(emphasis);
  }

  function updateBase() {
    const streetView = map.getZoom() >= streetZoom;
    if (streetView) {
      paper.remove();
      streets.addTo(map);
    } else {
      streets.remove();
      el('tile-note').hidden = true;
      paper.addTo(map);
    }
    el('atlas').classList.toggle('street-view', streetView);
    highlight();
  }

  function drawCities() {
    towns.clearLayers();
    const occupied = pins.getLayers().map(pin => {
      const {x, y} = map.latLngToContainerPoint(pin.getLatLng());
      const radius = Math.min(72, Math.max(21, (pin.options.title || '').length * 8 + 8));
      return {start: x - radius, end: x + radius, top: y - 81, bottom: y + 12};
    });
    const bounds = map.getBounds();
    const size = map.getSize();
    const area = el('atlas').dataset.area;
    const global = map.getZoom() < 2.2;
    const labels = global ? continents : cities[area] || cities.world;
    for (const [name, lat, lng] of labels) {
      const point = [lat, lng];
      if (!bounds.contains(point)) continue;
      const {x, y} = map.latLngToContainerPoint(point);
      const width = name.length * 14 + 13;
      const reverse = x + width > size.x;
      const left = global ? x - width / 2 : reverse ? x - width : x;
      if (left < 4 || left + width > size.x || y < 12 || y > size.y - 15) continue;
      if (left < 96 && y > size.y - 61) continue;
      if (occupied.some(box => y > box.top && y < box.bottom && left < box.end && left + width > box.start)) continue;
      if (!global) occupied.push({start: left - 9, end: left + width + 9, top: y - 28, bottom: y + 28});
      const text = document.createElement('span');
      text.textContent = name;
      const className = global ? 'continent' : reverse ? 'town reverse' : 'town';
      const icon = L.divIcon({html: text, className, iconSize: [width, 24], iconAnchor: [x - left, 12]});
      L.marker(point, {icon, keyboard: false, interactive: !global, pane: 'shadowPane'}).addTo(towns)
        .on('click', () => markPoint({lat, lng}, name));
    }
  }
  map.on('zoomend', updateBase);
  map.on('moveend', drawCities);
  // Street tiles cover the fallback city labels when available.
  map.getPane('tilePane').style.zIndex = '550';
  return {highlight, drawCities};
}

function setupSearch(cities, map, markPoint) {
  const input = el('query');
  const results = el('matches');
  const normalize = name => name.trim().replaceAll('臺', '台').replace(/市$/, '');
  function close() {
    results.hidden = true;
    results.replaceChildren();
  }
  function showMatches() {
    const term = normalize(input.value);
    close();
    if (!term) return;
    const matches = cities.filter(([name]) => normalize(name).includes(term));
    matches.sort(([a], [b]) => a.indexOf(term) - b.indexOf(term) || a.length - b.length);
    if (!matches.length) results.textContent = '试试附近的城市，或在地图上点选位置。';
    for (const [name, lat, lng] of matches.slice(0, 5)) {
      const choice = document.createElement('button');
      choice.type = 'button';
      choice.textContent = name;
      choice.onclick = () => {
        close();
        input.value = '';
        input.blur();
        map.setView([lat, lng], 10, {animate: false});
        markPoint({lat, lng}, name);
      };
      results.append(choice);
    }
    results.hidden = false;
  }
  input.oninput = input.onfocus = showMatches;
  el('search-city').onsubmit = event => {
    event.preventDefault();
    results.querySelector('button')?.click();
  };
  el('search-city').onkeydown = event => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    close();
    input.blur();
  };
  document.addEventListener('pointerdown', event => {
    if (!el('search-city').contains(event.target)) close();
  });
  return () => {
    input.value = '';
    close();
  };
}

function pinIcon(name, active, draft) {
  const content = document.createElement('div');
  content.innerHTML = '<svg viewBox="0 0 32 42" aria-hidden="true"><path d="M16 40C12 32 2 24 2 16a14 14 0 1 1 28 0c0 9-9 17-14 24Z"/><path d="M16 23c-10-6-8-12-4-12 2 0 3 1 4 3 1-2 2-3 4-3 4 0 6 6-4 12Z"/></svg>';
  if (name) {
    const label = document.createElement('span');
    label.textContent = name;
    content.append(label);
  }
  const className = draft ? 'pin draft-pin' : active ? 'pin chosen-pin' : 'pin';
  return L.divIcon({className, html: content, iconSize: [44, 46], iconAnchor: [22, 44]});
}

export async function createAtlas({selectPlace, markPoint, showPlaceList, changeArea}) {
  const [earth, regions, cities] = await Promise.all([readMap('earth.json'), readMap('regions.json'), readMap('cities.json')]);
  cities.world = Object.values(cities).flat();
  const map = L.map('atlas', {
    preferCanvas: true, zoomControl: false, attributionControl: false,
    minZoom: -.25, zoomSnap: .25, maxZoom: 19, maxBounds: [[-85, -180], [85, 180]], maxBoundsViscosity: 1,
    zoomAnimation: false, fadeAnimation: false, doubleClickZoom: false, boxZoom: false
  });
  L.control.zoom({position: 'bottomleft', zoomInTitle: '放大', zoomOutTitle: '缩小'}).addTo(map);
  L.control.attribution({prefix: false}).addTo(map);
  const pins = L.layerGroup().addTo(map);
  const {highlight, drawCities} = addPaperMap(map, earth, regions, cities, pins, markPoint);
  const resetSearch = setupSearch(cities.world, map, pointAt);
  let places = [];
  let inArea = [];
  let selected;
  let pending;
  const areaButtons = el('areas').querySelectorAll('button');

  function displayArea(area) {
    el('atlas').dataset.area = area;
    inArea = places.filter(place => inRegion(place, area, regions, cities));
    for (const button of areaButtons) button.setAttribute('aria-pressed', String(button.dataset.area === area));
    map.invalidateSize({animate: false});
    if (areas[area]) map.fitBounds(areas[area], {padding: [5, 10], animate: false});
    if (map.getZoom() !== undefined) {
      highlight();
      drawPins();
      drawCities();
      listVisible();
    }
  }
  for (const button of areaButtons) {
    button.onclick = () => {
      resetSearch();
      changeArea();
      displayArea(button.dataset.area);
    };
  }
  function listVisible() {
    const bounds = map.getBounds();
    showPlaceList(inArea.filter(place => bounds.contains(place)));
  }
  map.on('moveend', listVisible);

  function pointAt({lat, lng}, name) {
    if (Math.abs(lat) > 85 || Math.abs(lng) > 180) return;
    if (!inRegion({lat, lng}, el('atlas').dataset.area, regions, cities)) displayArea('');
    markPoint({lat, lng}, name);
  }
  map.on('click', event => pointAt(event.latlng));
  el('atlas').addEventListener('keydown', event => {
    if (event.key === 'Enter' && event.target === el('atlas')) pointAt(map.getCenter());
  });
  const resize = new ResizeObserver(() => {
    if (el('atlas').clientWidth) map.invalidateSize({animate: false});
  });
  resize.observe(el('atlas'));

  function overview() {
    resetSearch();
    if (places.length) {
      displayArea('');
      map.fitBounds(places.map(place => [place.lat, place.lng]), {padding: [55, 66], maxZoom: 6, animate: false});
    } else {
      displayArea('china');
    }
  }

  function chooseNearby(group) {
    const list = document.createElement('div');
    list.className = 'nearby-places';
    for (const place of group) {
      const item = document.createElement('button');
      item.textContent = place.name + ' · ' + place.photoIds.length + ' 张';
      item.onclick = () => {
        map.closePopup();
        selectPlace(place.id);
      };
      list.append(item);
    }
    L.popup({closeButton: false, maxWidth: 185, offset: [0, -38]})
      .setLatLng(group[0]).setContent(list).openOn(map);
  }

  function drawPins() {
    map.closePopup();
    pins.clearLayers();
    const groups = [];
    for (const place of inArea) {
      if (pending?.id === place.id) continue;
      const point = map.latLngToLayerPoint(place);
      const group = groups.find(({anchor}) => Math.abs(point.x - anchor.x) < 48 && Math.abs(point.y - anchor.y) < 62);
      if (group) group.items.push(place);
      else groups.push({anchor: point, items: [place]});
    }
    for (const {items} of groups) {
      const chosen = items.find(place => place.id === selected && !pending);
      const place = chosen || items[0];
      const multiple = items.length > 1;
      const label = multiple ? items.length + ' 个地点' : place.name;
      const icon = pinIcon(label, chosen, false);
      const marker = L.marker([place.lat, place.lng], {
        icon, title: label, interactive: !pending, keyboard: !pending,
        zIndexOffset: chosen ? 1000 : 0, riseOnHover: true
      });
      // Leaflet attaches existing pins after the initial zoom has finished.
      marker.on('add', () => {
        marker.getElement().setAttribute('aria-label', multiple ? label : label + '，' + place.photoIds.length + ' 张照片');
      }).addTo(pins);
      const open = () => multiple ? chooseNearby(items) : selectPlace(place.id);
      marker.on('click', open);
      marker.on('keydown', event => {
        if (event.originalEvent.key === 'Enter') open();
      });
    }
    if (pending) {
      L.marker([pending.lat, pending.lng], {
        icon: pinIcon('', false, true), interactive: false, keyboard: false, zIndexOffset: 2000
      }).addTo(pins);
    }
  }
  map.on('zoomend', drawPins);

  function draw(rows, selectedId, draft) {
    places = rows;
    inArea = places.filter(place => inRegion(place, el('atlas').dataset.area, regions, cities));
    selected = selectedId;
    pending = draft;
    map.invalidateSize({animate: false});
    if (map.getZoom() === undefined) overview();
    else {
      drawPins();
      drawCities();
      listVisible();
    }
  }
  function center(place) {
    if (!inArea.some(item => item.id === place.id)) displayArea('');
    map.panTo([place.lat, place.lng], {animate: false});
  }
  return {draw, center, overview};
}
