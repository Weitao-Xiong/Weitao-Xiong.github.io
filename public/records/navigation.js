'use strict';

// While a record is open, flip the journal page underneath its window. Creating
// a fresh reader per visit leaves history entirely with the top document.
const journalPaths = new Set(Array.from(views.children, tab => tab.pathname));
const recordsPath = el('records-tab').pathname;
let reader;
let readerDocument;
let overlays;

function followJournalLink(event) {
  if ((!activeItem && !reader) || event.defaultPrevented || event.button !== 0 ||
      event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  const link = event.target.closest('a[href]');
  if (!link || link.hasAttribute('download') || link.target || link.origin !== location.origin ||
      !journalPaths.has(link.pathname)) return;
  event.preventDefault();
  if (!activeItem) return location.assign(link.href);
  const url = reader && link.id === 'records-tab' ? activeItem.url : link.href;
  if (url !== location.href) history.pushState(null, '', url);
  showJournalRoute();
  window.scrollTo(0, 0);
}

function connectReader(event) {
  if (event.target !== reader) return;
  const doc = reader.contentDocument;
  if (!doc?.getElementById('views')) {
    history.replaceState(null, '', activeItem?.url || recordsPath);
    showJournalRoute();
    message('error', '这一页暂时打不开，请检查网络再试。');
    return;
  }
  if (doc === readerDocument) return;
  readerDocument = doc;
  overlays?.disconnect();
  document.title = reader.title = doc.title;
  doc.addEventListener('click', followJournalLink);
  doc.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !doc.querySelector('dialog[open]') && collapsePlayer()) {
      event.stopImmediatePropagation();
    }
  });
  function syncOverlays() {
    const covered = !!doc.querySelector('dialog[open], #transfer:not([hidden]), #place-editor:not([hidden]), #selection:not([hidden])');
    player.classList.toggle('covered', covered);
    player.inert = covered;
    doc.body.classList.toggle('has-music-window', !!activeItem);
  }
  overlays = new MutationObserver(syncOverlays);
  for (const element of doc.querySelectorAll('dialog, #transfer, #place-editor, #selection')) {
    overlays.observe(element, {attributes: true, attributeFilter: ['open', 'hidden']});
  }
  overlays.observe(player, {attributes: true, attributeFilter: ['hidden']});
  syncOverlays();
}

function showJournalRoute() {
  // Browser Back can arrive while the uploader has disabled in-page navigation.
  if (readerDocument?.getElementById('views').inert) {
    history.pushState(null, '', readerDocument.URL);
    return;
  }
  const returning = !!reader;
  overlays?.disconnect();
  readerDocument = null;
  reader?.remove();
  reader = null;
  player.classList.remove('covered');
  player.inert = false;
  delete views.dataset.destination;
  shelfPage.hidden = journalPaths.has(location.pathname) && location.pathname !== recordsPath;
  if (!shelfPage.hidden) {
    if (returning) {
      // A reader can enter or leave editing mode on any page in this tab.
      setSession(storedSession());
      photos = null;
    }
    showShelfRoute();
    if (returning) refreshEntries();
    return;
  }

  clearTimeout(expiryTimer);
  syncPlayer(null);
  reader = node('iframe');
  reader.id = 'journal-page';
  reader.title = '生活手帐';
  reader.addEventListener('journal-ready', connectReader);
  reader.addEventListener('load', connectReader);
  reader.addEventListener('journal-location', () => {
    history.replaceState(null, '', reader.contentWindow.location.href);
  });
  reader.src = location.href;
  document.body.append(reader);
  reader.focus({preventScroll: true});
}

document.addEventListener('click', followJournalLink);
window.addEventListener('popstate', showJournalRoute);
