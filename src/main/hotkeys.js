'use strict';

const { globalShortcut } = require('electron/main');

const { HOTKEY_ACTIONS, DEFAULT_HOTKEYS } = require('./settings');

/**
 * Electron accelerators are not always spelled the way a browser keydown reports them,
 * so each binding is tried in a few equivalent forms before being reported as
 * unavailable.
 */
function getAcceleratorCandidates(accelerator) {
  const candidates = [accelerator];

  if (process.platform === 'win32' || process.platform === 'linux') {
    candidates.push(accelerator.replace(/\bCommandOrControl\b/g, 'Control'));
  }
  if (accelerator.includes('Esc')) {
    candidates.push(accelerator.replace(/\bEsc\b/g, 'Escape'));
  }
  if (accelerator.includes('Return')) {
    candidates.push(accelerator.replace(/\bReturn\b/g, 'Enter'));
  }

  return [...new Set(candidates.filter(Boolean))];
}

/**
 * Canonical form used for duplicate detection: case-insensitive, modifier order
 * independent and with Control/Ctrl/CommandOrControl, Esc/Escape and Return/Enter
 * treated as the same key (they register as the same shortcut on Windows).
 */
function acceleratorSignature(accelerator = '') {
  const order = ['commandorcontrol', 'alt', 'shift', 'super', 'meta'];
  const parts = String(accelerator)
    .split('+')
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean)
    .map((part) => {
      if (part === 'control' || part === 'ctrl' || part === 'cmdorctrl') return 'commandorcontrol';
      if (part === 'escape') return 'esc';
      if (part === 'enter') return 'return';
      return part;
    });
  const modifiers = order.filter((modifier) => parts.includes(modifier));
  const keys = parts.filter((part) => !order.includes(part));
  return [...modifiers, ...keys].join('+');
}

/**
 * A global shortcut is taken from every application, so a plain letter, digit or
 * punctuation key needs Ctrl, Alt or Win. Function, media and Print Screen keys may
 * stand alone, matching what the settings screen accepts.
 */
function isAllowedGlobalAccelerator(accelerator = '') {
  const signature = acceleratorSignature(accelerator);
  if (!signature) return false;
  const parts = signature.split('+');
  const key = parts[parts.length - 1];
  const hasPrimaryModifier = parts.some((part) => (
    part === 'commandorcontrol' || part === 'alt' || part === 'super' || part === 'meta'
  ));
  const standalone = /^f([1-9]|1[0-9]|2[0-4])$/.test(key)
    || /^(media|volume)/.test(key)
    || key === 'printscreen';
  return hasPrimaryModifier || standalone;
}

class HotkeyManager {
  constructor({ onTrigger }) {
    this.onTrigger = onTrigger;
    this.registrations = {};
  }

  register(hotkeys = {}) {
    globalShortcut.unregisterAll();
    this.registrations = {};

    const used = new Set();

    for (const action of HOTKEY_ACTIONS) {
      const accelerator = hotkeys[action];

      if (!accelerator) {
        this.registrations[action] = { registered: false, reason: 'disabled' };
        continue;
      }

      if (!isAllowedGlobalAccelerator(accelerator)) {
        this.registrations[action] = { registered: false, reason: 'needs-modifier' };
        continue;
      }

      const key = acceleratorSignature(accelerator);
      if (used.has(key)) {
        this.registrations[action] = { registered: false, reason: 'duplicate' };
        continue;
      }
      used.add(key);

      let registered = false;
      let registeredAccelerator = null;
      let lastError = null;
      const candidates = getAcceleratorCandidates(accelerator);

      for (const candidate of candidates) {
        try {
          registered = globalShortcut.register(candidate, () => this.onTrigger(action));
        } catch (error) {
          lastError = error;
          registered = false;
        }
        if (registered) {
          registeredAccelerator = candidate;
          break;
        }
      }

      this.registrations[action] = {
        registered,
        accelerator: registeredAccelerator,
        candidates,
        reason: registered ? null : (lastError?.message || 'unavailable')
      };
    }

    return this.registrations;
  }

  dto(hotkeys) {
    return {
      hotkeys: { ...hotkeys },
      defaults: { ...DEFAULT_HOTKEYS },
      registrations: { ...this.registrations }
    };
  }

  unregisterAll() {
    globalShortcut.unregisterAll();
    this.registrations = {};
  }
}

module.exports = {
  HotkeyManager,
  getAcceleratorCandidates,
  acceleratorSignature,
  isAllowedGlobalAccelerator
};
