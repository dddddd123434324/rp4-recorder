'use strict';

const { screen } = require('electron/main');

// Single source of truth for the smallest usable selection. Previously the selector
// window enforced 32px, the main process 8px and the renderer 6% of the display, so a
// small region silently grew to something the user had not drawn.
const MIN_SELECTION_PX = 16;

function clampNumber(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function getDisplayPayload() {
  const displays = screen.getAllDisplays();
  const primaryId = screen.getPrimaryDisplay().id;

  const minX = Math.min(...displays.map((display) => display.bounds.x));
  const minY = Math.min(...displays.map((display) => display.bounds.y));
  const maxX = Math.max(...displays.map((display) => display.bounds.x + display.bounds.width));
  const maxY = Math.max(...displays.map((display) => display.bounds.y + display.bounds.height));

  return {
    minSelectionPx: MIN_SELECTION_PX,
    virtualBounds: {
      x: minX,
      y: minY,
      width: maxX - minX,
      height: maxY - minY
    },
    displays: displays.map((display, index) => ({
      id: String(display.id),
      index: index + 1,
      bounds: display.bounds,
      workArea: display.workArea,
      scaleFactor: display.scaleFactor,
      physicalBounds: physicalBoundsFor(display),
      primary: display.id === primaryId
    }))
  };
}

/**
 * Physical-pixel rectangle of a display, where the platform can tell us. On mixed-DPI
 * Windows desktops the DIP rectangles of different monitors do not line up with their
 * physical layout, so the area selector needs the real pixels to map its overlay onto
 * each monitor. Returns null where the API is missing or fails; the selector then keeps
 * its single linear mapping.
 */
function physicalBoundsFor(display) {
  if (typeof screen.dipToScreenRect !== 'function') return null;
  try {
    const rect = screen.dipToScreenRect(null, display.bounds);
    const values = [rect?.x, rect?.y, rect?.width, rect?.height];
    if (!values.every(Number.isFinite) || rect.width <= 0 || rect.height <= 0) return null;
    return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
  } catch {
    return null;
  }
}

function rectIntersection(a, b) {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const right = Math.min(a.x + a.width, b.x + b.width);
  const bottom = Math.min(a.y + a.height, b.y + b.height);
  return {
    x,
    y,
    width: Math.max(0, right - x),
    height: Math.max(0, bottom - y)
  };
}

/**
 * Maps an absolute desktop rectangle onto one display. Cross-monitor selections are
 * rejected instead of silently discarding the portion outside the largest intersection.
 */
function normalizeDesktopArea(input) {
  // The rectangle comes from a renderer. Keep only four finite numbers so extra or
  // non-numeric properties never travel further into the main process.
  if (!input || typeof input !== 'object') return null;
  const rect = {
    x: Number(input.x),
    y: Number(input.y),
    width: Number(input.width),
    height: Number(input.height)
  };
  if (!Object.values(rect).every(Number.isFinite)) return null;
  if (rect.width < MIN_SELECTION_PX || rect.height < MIN_SELECTION_PX) return null;

  const { displays } = getDisplayPayload();
  const display = displays.find((item) => (
    rect.x >= item.bounds.x
    && rect.y >= item.bounds.y
    && rect.x + rect.width <= item.bounds.x + item.bounds.width
    && rect.y + rect.height <= item.bounds.y + item.bounds.height
  ));
  if (!display) return null;

  return {
    displayId: display.id,
    display,
    absolute: { ...rect },
    selection: {
      x: clampNumber((rect.x - display.bounds.x) / display.bounds.width, 0, 1),
      y: clampNumber((rect.y - display.bounds.y) / display.bounds.height, 0, 1),
      width: clampNumber(rect.width / display.bounds.width, 0, 1),
      height: clampNumber(rect.height / display.bounds.height, 0, 1)
    }
  };
}

module.exports = {
  MIN_SELECTION_PX,
  clampNumber,
  getDisplayPayload,
  rectIntersection,
  normalizeDesktopArea
};
