'use strict';

/*
 * Region selector overlay. Spans the entire virtual desktop so a region can be drawn on
 * any monitor, and reports absolute desktop coordinates back to the main process.
 */

const selection = document.getElementById('selection');
const applyButton = document.getElementById('applyButton');
const cancelButton = document.getElementById('cancelButton');
const fillDisplayButton = document.getElementById('fillDisplayButton');
const hint = document.getElementById('hint');
const actions = document.getElementById('actions');
const hintText = document.getElementById('hintText');

let virtualBounds = { x: 0, y: 0, width: 0, height: 0 };
let displayList = [];
let minSizePx = 16;
let rect = null;
let drag = null;

/**
 * CSS pixels in this window map onto virtual-desktop coordinates. The ratio is normally
 * 1, and a single linear map is exact whenever every monitor uses the same scale.
 */
function scale() {
  return {
    x: virtualBounds.width / Math.max(1, window.innerWidth),
    y: virtualBounds.height / Math.max(1, window.innerHeight)
  };
}

/**
 * On a mixed-DPI desktop the DIP rectangles of different monitors do not line up with
 * where they sit in physical pixels, so one linear map puts the overlay of a secondary
 * monitor in the wrong place. When the main process sent physical rectangles, give each
 * display its own client rectangle measured from the physical layout. The window covers
 * the physical virtual desktop, so innerWidth and innerHeight calibrate the ratio
 * whatever DPI the window itself adopted. Returns null to keep the linear map.
 */
function buildDisplayMaps({ virtualBounds: virtual, displays, innerWidth, innerHeight }) {
  if (!Array.isArray(displays) || displays.length < 2) return null;
  const scales = new Set(displays.map((display) => Number(display.scaleFactor) || 1));
  if (scales.size < 2) return null;
  const valid = (rect) => rect && [rect.x, rect.y, rect.width, rect.height].every(Number.isFinite)
    && rect.width > 0 && rect.height > 0;
  if (!displays.every((display) => valid(display.physicalBounds) && valid(display.bounds))) return null;
  if (!valid(virtual) || !(innerWidth > 0) || !(innerHeight > 0)) return null;

  const left = Math.min(...displays.map((display) => display.physicalBounds.x));
  const top = Math.min(...displays.map((display) => display.physicalBounds.y));
  const right = Math.max(...displays.map((display) => display.physicalBounds.x + display.physicalBounds.width));
  const bottom = Math.max(...displays.map((display) => display.physicalBounds.y + display.physicalBounds.height));
  const ratioX = (right - left) / innerWidth;
  const ratioY = (bottom - top) / innerHeight;
  if (!(ratioX > 0) || !(ratioY > 0)) return null;

  return displays.map((display) => ({
    display,
    client: {
      x: (display.physicalBounds.x - left) / ratioX,
      y: (display.physicalBounds.y - top) / ratioY,
      width: display.physicalBounds.width / ratioX,
      height: display.physicalBounds.height / ratioY
    }
  }));
}

/** Client rectangle → absolute DIP rectangle on the display whose client rect holds it. */
function clientRectToDesktop(value, maps, virtual, linearScale) {
  if (maps) {
    const centerX = value.x + value.width / 2;
    const centerY = value.y + value.height / 2;
    const map = maps.find(({ client }) => (
      centerX >= client.x && centerX < client.x + client.width
      && centerY >= client.y && centerY < client.y + client.height
    ));
    if (map) {
      const { bounds } = map.display;
      const kx = bounds.width / map.client.width;
      const ky = bounds.height / map.client.height;
      return {
        x: bounds.x + (value.x - map.client.x) * kx,
        y: bounds.y + (value.y - map.client.y) * ky,
        width: value.width * kx,
        height: value.height * ky
      };
    }
  }
  return {
    x: virtual.x + value.x * linearScale.x,
    y: virtual.y + value.y * linearScale.y,
    width: value.width * linearScale.x,
    height: value.height * linearScale.y
  };
}

/**
 * Rounding x and width separately can push a selection drawn to a monitor's edge one
 * pixel past it, and the main process rejects any rectangle not inside one display.
 */
function roundIntoBounds(value, bounds) {
  let x = Math.round(value.x);
  let y = Math.round(value.y);
  let width = Math.round(value.width);
  let height = Math.round(value.height);
  if (bounds) {
    x = Math.max(bounds.x, Math.min(x, bounds.x + bounds.width - 1));
    y = Math.max(bounds.y, Math.min(y, bounds.y + bounds.height - 1));
    width = Math.min(width, bounds.x + bounds.width - x);
    height = Math.min(height, bounds.y + bounds.height - y);
  }
  return { x, y, width, height };
}

let displayMaps = null;

function mapFor(display) {
  return displayMaps?.find((map) => map.display === display) || null;
}

function toClient(absoluteX, absoluteY) {
  const s = scale();
  return {
    x: (absoluteX - virtualBounds.x) / (s.x || 1),
    y: (absoluteY - virtualBounds.y) / (s.y || 1)
  };
}

function minSizeClient(display = null) {
  const map = mapFor(display);
  if (map) {
    return {
      width: minSizePx * map.client.width / map.display.bounds.width,
      height: minSizePx * map.client.height / map.display.bounds.height
    };
  }
  const s = scale();
  return {
    width: minSizePx / (s.x || 1),
    height: minSizePx / (s.y || 1)
  };
}

function displayAt(clientX, clientY) {
  if (displayMaps) {
    const map = displayMaps.find(({ client }) => (
      clientX >= client.x && clientX < client.x + client.width
      && clientY >= client.y && clientY < client.y + client.height
    ));
    if (map) return map.display;
    return displayList.find((display) => display.primary) || displayList[0] || null;
  }
  const s = scale();
  const absoluteX = virtualBounds.x + clientX * s.x;
  const absoluteY = virtualBounds.y + clientY * s.y;

  return displayList.find((display) => (
    absoluteX >= display.bounds.x
    && absoluteX < display.bounds.x + display.bounds.width
    && absoluteY >= display.bounds.y
    && absoluteY < display.bounds.y + display.bounds.height
  )) || displayList.find((display) => display.primary) || displayList[0] || null;
}

/** Keeps the toolbars on whichever monitor the pointer is using. */
function positionChrome(clientX, clientY) {
  const display = displayAt(clientX, clientY);
  if (!display) return;

  const bounds = clientBoundsForDisplay(display);
  const centerX = bounds.x + bounds.width / 2;

  hint.style.left = `${centerX - hint.offsetWidth / 2}px`;
  hint.style.top = `${bounds.y + 26}px`;
  actions.style.left = `${bounds.x + bounds.width - actions.offsetWidth - 26}px`;
  actions.style.top = `${bounds.y + bounds.height - actions.offsetHeight - 26}px`;
}

function clientBoundsForDisplay(display) {
  if (!display) return { x: 0, y: 0, width: window.innerWidth, height: window.innerHeight };
  const map = mapFor(display);
  if (map) return { ...map.client };
  const topLeft = toClient(display.bounds.x, display.bounds.y);
  const bottomRight = toClient(
    display.bounds.x + display.bounds.width,
    display.bounds.y + display.bounds.height
  );
  return {
    x: topLeft.x,
    y: topLeft.y,
    width: bottomRight.x - topLeft.x,
    height: bottomRight.y - topLeft.y
  };
}

function normalizeRect(value, display = null) {
  const limits = minSizeClient(display);
  const bounds = clientBoundsForDisplay(display);
  const width = Math.max(limits.width, Math.min(bounds.width, value.width));
  const height = Math.max(limits.height, Math.min(bounds.height, value.height));
  return {
    x: Math.max(bounds.x, Math.min(bounds.x + bounds.width - width, value.x)),
    y: Math.max(bounds.y, Math.min(bounds.y + bounds.height - height, value.y)),
    width,
    height
  };
}

function resizeRect(start, handle, dx, dy, display) {
  const limits = minSizeClient(display);
  let left = start.x;
  let top = start.y;
  let right = start.x + start.width;
  let bottom = start.y + start.height;

  if (handle.includes('w')) left += dx;
  if (handle.includes('e')) right += dx;
  if (handle.includes('n')) top += dy;
  if (handle.includes('s')) bottom += dy;

  if (right - left < limits.width) {
    if (handle.includes('w')) left = right - limits.width;
    else right = left + limits.width;
  }
  if (bottom - top < limits.height) {
    if (handle.includes('n')) top = bottom - limits.height;
    else bottom = top + limits.height;
  }

  return normalizeRect({ x: left, y: top, width: right - left, height: bottom - top }, display);
}

function drawSelection() {
  if (!rect) return;
  selection.classList.add('active');
  selection.style.left = `${rect.x}px`;
  selection.style.top = `${rect.y}px`;
  selection.style.width = `${rect.width}px`;
  selection.style.height = `${rect.height}px`;
  // Show the size the recording will have: DIP size times the monitor's scale factor.
  const desktop = clientRectToDesktop(rect, displayMaps, virtualBounds, scale());
  const display = displayAt(rect.x + rect.width / 2, rect.y + rect.height / 2);
  const factor = Number(display?.scaleFactor) || 1;
  selection.dataset.size = `${Math.round(desktop.width * factor)} x ${Math.round(desktop.height * factor)}`;
  applyButton.disabled = false;
}

function beginPointer(event) {
  if (event.button !== 0) return;
  if (event.target.closest('button')) return;

  const handle = event.target.dataset.handle || null;
  if (selection.contains(event.target) && rect) {
    drag = {
      mode: handle || 'move',
      display: displayAt(rect.x + rect.width / 2, rect.y + rect.height / 2),
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      rect: { ...rect }
    };
    selection.setPointerCapture?.(event.pointerId);
    event.preventDefault();
    return;
  }

  rect = null;
  selection.classList.remove('active');
  applyButton.disabled = true;
  drag = {
    mode: 'create',
    display: displayAt(event.clientX, event.clientY),
    pointerId: event.pointerId,
    startX: event.clientX,
    startY: event.clientY,
    rect: null
  };
  event.preventDefault();
}

function movePointer(event) {
  positionChrome(event.clientX, event.clientY);
  if (!drag || event.pointerId !== drag.pointerId) return;

  const dx = event.clientX - drag.startX;
  const dy = event.clientY - drag.startY;
  const start = drag.rect;

  if (drag.mode === 'create') {
    if (Math.abs(dx) < 4 && Math.abs(dy) < 4) return;
    rect = normalizeRect({
      x: Math.min(drag.startX, event.clientX),
      y: Math.min(drag.startY, event.clientY),
      width: Math.abs(dx),
      height: Math.abs(dy)
    }, drag.display);
  } else if (drag.mode === 'move') {
    rect = normalizeRect({ ...start, x: start.x + dx, y: start.y + dy }, drag.display);
  } else {
    rect = resizeRect(start, drag.mode, dx, dy, drag.display);
  }

  drawSelection();
}

function finishPointer(event) {
  if (!drag || event.pointerId !== drag.pointerId) return;
  selection.releasePointerCapture?.(event.pointerId);
  const display = drag.display;
  const created = drag.mode === 'create';
  drag = null;
  if (created && !rect) return;
  rect = normalizeRect(rect, display);
  drawSelection();
}

function fillDisplay() {
  const center = rect
    ? { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }
    : { x: window.innerWidth / 2, y: window.innerHeight / 2 };
  const display = displayAt(center.x, center.y);
  if (!display) return;

  rect = normalizeRect(clientBoundsForDisplay(display), display);
  drawSelection();
}

function applySelection() {
  if (!rect) return;
  const desktop = clientRectToDesktop(rect, displayMaps, virtualBounds, scale());
  const display = displayAt(rect.x + rect.width / 2, rect.y + rect.height / 2);
  window.rp4Area.complete(roundIntoBounds(desktop, display?.bounds));
}

function cancelSelection() {
  window.rp4Area.cancel();
}

function handleKey(event) {
  if (event.key === 'Escape') cancelSelection();
  if (event.key === 'Enter') applySelection();
}

async function init() {
  // Escape must work even if loading the display data fails: this window is a
  // transparent, always-on-top overlay across every monitor.
  window.addEventListener('keydown', handleKey);
  const data = await window.rp4Area.getDisplayData();
  virtualBounds = data.virtualBounds;
  displayList = data.displays || [];
  minSizePx = data.minSelectionPx || 16;
  displayMaps = buildDisplayMaps({
    virtualBounds,
    displays: displayList,
    innerWidth: window.innerWidth,
    innerHeight: window.innerHeight
  });
  if (data.language === 'en') {
    document.documentElement.lang = 'en';
    document.title = 'Select Area';
    hintText.textContent = 'Drag to create, move or resize the box, Enter to apply, ESC to cancel';
    fillDisplayButton.textContent = 'Full Display';
    cancelButton.textContent = 'Cancel';
    applyButton.textContent = 'Apply';
  }

  positionChrome(window.innerWidth / 2, window.innerHeight / 2);

  window.addEventListener('pointerdown', beginPointer);
  window.addEventListener('pointermove', movePointer);
  window.addEventListener('pointerup', finishPointer);
  applyButton.addEventListener('click', applySelection);
  cancelButton.addEventListener('click', cancelSelection);
  fillDisplayButton.addEventListener('click', fillDisplay);
  selection.addEventListener('dblclick', applySelection);

}

init().catch((error) => {
  console.error(error);
  cancelSelection();
});
