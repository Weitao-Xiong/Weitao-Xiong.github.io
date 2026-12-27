'use strict';

// Keep the Apple frame in one place in the DOM. Moving it between containers
// would create a new browsing context and interrupt the current track.
function createMusicWindow(panel, dock, page) {
  const handle = panel.querySelector('#player-drag');
  const body = panel.querySelector('#player-body');
  let position;
  let drag;
  let dragged = false;

  function playerBounds() {
    const viewport = window.visualViewport;
    return {
      left: (viewport?.offsetLeft ?? 0) + 8,
      top: (viewport?.offsetTop ?? 0) + 8,
      width: (viewport?.width ?? innerWidth) - 16,
      height: (viewport?.height ?? innerHeight) - 16
    };
  }

  function boundedPosition(x, y, rect, bounds) {
    return {
      x: Math.max(bounds.left, Math.min(x, bounds.left + bounds.width - rect.width)),
      y: Math.max(bounds.top, Math.min(y, bounds.top + bounds.height - rect.height))
    };
  }

  function placePlayer({x, y}) {
    panel.style.left = x + 'px';
    panel.style.top = y + 'px';
    panel.style.right = 'auto';
    panel.style.bottom = 'auto';
  }

  function finishDrag(event) {
    if (!drag || (event?.pointerId !== undefined && event.pointerId !== drag.id)) return;
    drag = null;
    if (position) placePlayer(position);
    panel.style.transform = '';
    panel.classList.remove('dragging');
  }

  function layout() {
    if (panel.hidden || drag) return;
    if (!dock.hidden) {
      const rect = dock.getBoundingClientRect();
      panel.style.width = rect.width + 'px';
      panel.style.maxWidth = 'none';
      panel.style.maxHeight = 'none';
      dock.style.height = (panel.getBoundingClientRect().height + 1) + 'px';
      placePlayer({x: rect.left + scrollX, y: rect.top + scrollY + 1});
      return;
    }
    const bounds = playerBounds();
    panel.style.maxWidth = bounds.width + 'px';
    panel.style.maxHeight = bounds.height + 'px';
    panel.style.removeProperty('width');
    const moved = position && panel.classList.contains('compact');
    if (!moved) {
      for (const edge of ['left', 'top', 'right', 'bottom']) panel.style.removeProperty(edge);
    }
    const rect = panel.getBoundingClientRect();
    const point = boundedPosition(moved ? position.x : rect.left, moved ? position.y : rect.top, rect, bounds);
    if (moved) position = point;
    placePlayer(point);
  }

  function show(mode) {
    finishDrag();
    const compact = mode === 'compact';
    const docked = mode === 'docked';
    panel.hidden = !mode;
    dock.hidden = !docked;
    panel.classList.toggle('docked', docked);
    panel.classList.toggle('compact', compact);
    document.body.classList.toggle('has-music-window', compact);
    const iframe = panel.querySelector('iframe');
    if (iframe) iframe.tabIndex = compact ? -1 : 0;
    if (compact) body.scrollTop = 0;
    if (!mode) position = null;
    layout();
  }

  handle.addEventListener('pointerdown', event => {
    if (!panel.classList.contains('compact') || !event.isPrimary || event.button !== 0) return;
    dragged = false;
    drag = {
      id: event.pointerId, x: event.clientX, y: event.clientY,
      rect: panel.getBoundingClientRect(), bounds: playerBounds()
    };
    handle.setPointerCapture(event.pointerId);
    panel.classList.add('dragging');
  });
  handle.addEventListener('pointermove', event => {
    if (!drag || drag.id !== event.pointerId) return;
    const {rect, bounds, x, y} = drag;
    if (!dragged && Math.hypot(event.clientX - x, event.clientY - y) < 4) return;
    dragged = true;
    position = boundedPosition(rect.left + event.clientX - x, rect.top + event.clientY - y, rect, bounds);
    panel.style.transform = 'translate3d(' + (position.x - rect.left) + 'px,' + (position.y - rect.top) + 'px,0)';
  });
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
    handle.addEventListener(type, finishDrag);
  }
  handle.addEventListener('click', event => {
    if (dragged && event.detail) event.preventDefault();
  });
  window.addEventListener('blur', finishDrag);
  handle.addEventListener('keydown', event => {
    const moves = {ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1]};
    const move = moves[event.key];
    if (!move || !panel.classList.contains('compact')) return;
    event.preventDefault();
    finishDrag();
    const rect = panel.getBoundingClientRect();
    const step = event.shiftKey ? 40 : 12;
    position = {x: rect.left + move[0] * step, y: rect.top + move[1] * step};
    layout();
  });

  window.addEventListener('resize', layout);
  window.visualViewport?.addEventListener('resize', layout);
  window.visualViewport?.addEventListener('scroll', layout);
  const observer = new ResizeObserver(layout);
  observer.observe(panel);
  observer.observe(page);
  return {show, layout};
}
