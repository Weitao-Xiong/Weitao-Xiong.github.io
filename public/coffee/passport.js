'use strict';

const motifs = {cup: '馥芮白', flower: '小花瓶', lake: '湖边帆船', cat: '打盹的小猫', pot: '摩卡壶', pastry: '牛角包'};
const inks = ['#963e2f', '#245648', '#3c5870', '#81542d', '#7c4353'];
const revisit = {yes: '想再来', maybe: '再看看', no: '一次就好'};
let stampNumber = 0;
let selectedShop = '';
let shops = new Map();

function shopKey(item) {
  const name = item.location.trim().normalize('NFKC').toLowerCase().replace(/\s+/g, ' ');
  if (item.placeId) return item.placeId;
  const matches = places.filter(place => place.name.normalize('NFKC').toLowerCase().trim() === name);
  return matches.length === 1 ? matches[0].id : name;
}

function seedFor(key) {
  let value = 17;
  for (const ch of key) value = (Math.imul(value, 31) + ch.codePointAt(0)) >>> 0;
  return value;
}

function stamp(visit) {
  const art = node('span', '', 'stamp');
  art.setAttribute('aria-hidden', 'true');
  const name = visit?.location || 'Coffee Passport';
  const date = visit ? visit.date.replaceAll('-', ' · ') : 'Flat White';
  const seed = visit ? seedFor(shopKey(visit)) : 12;
  art.style.setProperty('--stamp-ink', visit ? inks[seed % inks.length] : inks[0]);
  art.style.setProperty('--tilt', (visit ? seed % 15 - 7 : -9) + 'deg');
  const id = 'stamp-' + (++stampNumber);
  art.innerHTML = `
    <span class="rim"></span>
    <img class="drawing" alt="" width="380" height="300">
    <svg viewBox="0 0 540 540">
      <defs>
        <path id="${id}-top" d="M69 270 A201 201 0 0 1 471 270"/>
        <path id="${id}-bottom" d="M40 270 A230 230 0 0 0 500 270"/>
      </defs>
      <text><textPath href="#${id}-top" startOffset="50%"></textPath></text>
      <text><textPath href="#${id}-bottom" startOffset="50%"></textPath></text>
    </svg>`;
  art.querySelector('img').src = (visit?.motif || 'cup') + '.webp';
  const [top, bottom] = art.querySelectorAll('textPath');
  const letters = Array.from(name);
  let size = 0;
  let label = '';
  for (const letter of letters) {
    size += /[\x00-\x7f]/.test(letter) ? .6 : 1;
    if (size > 19) { label += '…'; break; }
    label += letter;
  }
  top.textContent = label;
  top.parentElement.style.fontSize = Math.min(40, 512 / size) + 'px';
  bottom.textContent = date;
  return art;
}

function showVisits(list) {
  el('visits').hidden = false;
  const first = list.at(-1);
  const heading = node('div');
  const title = node('h2');
  title.append(placeLink(first));
  heading.append(title, node('p', '第一次来 · ' + first.date.replaceAll('-', '.')));
  el('shop-heading').replaceChildren(stamp(first), heading);
  el('again').onclick = () => openEntry(null, {
    location: first.location, placeId: first.placeId, motif: first.motif
  });
  const rows = list.map(visit => {
    const line = node('article');
    const header = node('div', '', 'row');
    header.append(node('time', visit.date.replaceAll('-', '.')));
    if (canEdit()) header.append(button('编辑手记', () => openEntry(visit), 'edit-note'));
    line.append(header);
    if (visit.drink) line.append(node('p', '喝了 ' + visit.drink, 'drink'));
    if (visit.seat) line.append(node('p', '喜欢的座位 · ' + visit.seat));
    if (visit.note) line.append(node('blockquote', visit.note));
    if (visit.revisit) line.append(node('p', revisit[visit.revisit], 'revisit-note'));
    return line;
  });
  el('visit-lines').replaceChildren(...rows);
}

function renderPassport(visible) {
  shops = new Map();
  const ordered = [...visible].sort((a, b) => b.date.localeCompare(a.date));
  for (const entry of ordered) {
    const key = shopKey(entry);
    if (!shops.has(key)) shops.set(key, []);
    shops.get(key).push(entry);
  }
  el('past-shops').replaceChildren(...[...shops.values()].map(list => new Option(list[0].location, list[0].location)));
  const focus = shops.get(selectedShop);
  el('stamps').hidden = !visible.length || !!focus;
  el('visits').hidden = !focus;
  el('new-entry').hidden = !!focus && canEdit();
  el('count').textContent = visible.length ? shops.size + ' 家店 · ' + visible.length + ' 次到访' : '';
  if (!visible.length) {
    el('first-stamp').replaceChildren(stamp());
    el('empty').querySelector('h2').textContent = contextPlace ? '给这家店盖一枚章？' : '第一枚章，留给哪家店？';
  }
  if (focus) return showVisits(focus);
  const collection = [];
  for (const [key, list] of shops) {
    const first = list.at(-1);
    const pick = button('', () => {
      selectedShop = key;
      paint();
      el('back-to-stamps').focus({preventScroll: true});
      el('visits').scrollIntoView({block: 'nearest'});
    }, 'shop');
    pick.append(stamp(first), node('span', first.location, 'shop-name'),
      node('span', first.date.replaceAll('-', '.') + (list.length > 1 ? ' · ' + list.length + ' 次' : ''), 'stamp-date'));
    collection.push(pick);
  }
  el('stamps').replaceChildren(...collection);
}

function locationChanged() {
  const key = shopKey({location: el('location').value, placeId: el('place').value});
  const existing = entries.find(item => item.id !== editingEntry?.id && shopKey(item) === key);
  el('motifs').hidden = !!existing;
  el('same-stamp').hidden = !existing;
  if (existing) form.elements.motif.value = existing.motif;
  else if (!editingEntry && !form.dataset.picked) {
    const choices = Object.keys(motifs);
    const used = new Set(entries.map(entry => entry.motif));
    const unused = choices.filter(motif => !used.has(motif));
    const pool = unused.length ? unused : choices;
    form.elements.motif.value = pool[seedFor(key) % pool.length];
  }
  if (!editingEntry) el('save-entry').textContent = existing ? '记下这一杯' : '盖章';
}

for (const [motif, name] of Object.entries(motifs)) {
  const label = node('label');
  const input = node('input');
  input.type = 'radio';
  input.name = 'motif';
  input.value = motif;
  input.setAttribute('aria-label', name);
  input.onchange = () => { form.dataset.picked = 'yes'; };
  const art = node('img');
  art.src = motif + '.webp';
  art.alt = '';
  art.width = 380;
  art.height = 300;
  label.append(input, art);
  el('motif-list').append(label);
}

el('back-to-stamps').onclick = () => {
  selectedShop = '';
  paint();
  el('stamps').querySelector('button')?.focus();
};
el('first-cup').onclick = () => openEntry();

startJournal({
  editTitle: '编辑手记', saveTitle: '盖章', focus: 'location',
  confirmDelete: '删除这次咖啡手记吗？这家店的最后一次记录删掉后，印章也会收起。',
  render: renderPassport,
  populate(item) {
    delete form.dataset.picked;
    for (const name of ['drink', 'seat']) el(name).value = item[name] || '';
    form.elements.revisit.value = item.revisit || '';
    form.elements.motif.value = item.motif || 'cup';
  },
  locationChanged,
  collect(data) {
    data.revisit ||= '';
  },
  changed(saved) {
    if (saved) selectedShop = shopKey(saved);
    else if (!entries.some(entry => shopKey(entry) === selectedShop)) selectedShop = '';
  }
});
