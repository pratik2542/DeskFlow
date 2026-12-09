'use strict';

/**
 * Cross-platform DOM KeyboardEvent.code mapping:
 * - mac: Apple CGKeyCode (kVK_*)
 * - win: Windows Virtual-Key code (VK_*)
 * - linux: X11 KeySym name for xdotool
 */
const KEY_MAP = {
  KeyA: { mac: 0x00, win: 0x41, linux: 'a' },
  KeyS: { mac: 0x01, win: 0x53, linux: 's' },
  KeyD: { mac: 0x02, win: 0x44, linux: 'd' },
  KeyF: { mac: 0x03, win: 0x46, linux: 'f' },
  KeyH: { mac: 0x04, win: 0x48, linux: 'h' },
  KeyG: { mac: 0x05, win: 0x47, linux: 'g' },
  KeyZ: { mac: 0x06, win: 0x5a, linux: 'z' },
  KeyX: { mac: 0x07, win: 0x58, linux: 'x' },
  KeyC: { mac: 0x08, win: 0x43, linux: 'c' },
  KeyV: { mac: 0x09, win: 0x56, linux: 'v' },
  KeyB: { mac: 0x0b, win: 0x42, linux: 'b' },
  KeyQ: { mac: 0x0c, win: 0x51, linux: 'q' },
  KeyW: { mac: 0x0d, win: 0x57, linux: 'w' },
  KeyE: { mac: 0x0e, win: 0x45, linux: 'e' },
  KeyR: { mac: 0x0f, win: 0x52, linux: 'r' },
  KeyY: { mac: 0x10, win: 0x59, linux: 'y' },
  KeyT: { mac: 0x11, win: 0x54, linux: 't' },
  Digit1: { mac: 0x12, win: 0x31, linux: '1' },
  Digit2: { mac: 0x13, win: 0x32, linux: '2' },
  Digit3: { mac: 0x14, win: 0x33, linux: '3' },
  Digit4: { mac: 0x15, win: 0x34, linux: '4' },
  Digit6: { mac: 0x16, win: 0x36, linux: '6' },
  Digit5: { mac: 0x17, win: 0x35, linux: '5' },
  Equal: { mac: 0x18, win: 0xbb, linux: 'equal' },
  Digit9: { mac: 0x19, win: 0x39, linux: '9' },
  Digit7: { mac: 0x1a, win: 0x37, linux: '7' },
  Minus: { mac: 0x1b, win: 0xbd, linux: 'minus' },
  Digit8: { mac: 0x1c, win: 0x38, linux: '8' },
  Digit0: { mac: 0x1d, win: 0x30, linux: '0' },
  BracketRight: { mac: 0x1e, win: 0xdd, linux: 'bracketright' },
  KeyO: { mac: 0x1f, win: 0x4f, linux: 'o' },
  KeyU: { mac: 0x20, win: 0x55, linux: 'u' },
  BracketLeft: { mac: 0x21, win: 0xdb, linux: 'bracketleft' },
  KeyI: { mac: 0x22, win: 0x49, linux: 'i' },
  KeyP: { mac: 0x23, win: 0x50, linux: 'p' },
  Enter: { mac: 0x24, win: 0x0d, linux: 'Return' },
  KeyL: { mac: 0x25, win: 0x4c, linux: 'l' },
  KeyJ: { mac: 0x26, win: 0x4a, linux: 'j' },
  Quote: { mac: 0x27, win: 0xde, linux: 'apostrophe' },
  KeyK: { mac: 0x28, win: 0x4b, linux: 'k' },
  Semicolon: { mac: 0x29, win: 0xba, linux: 'semicolon' },
  Backslash: { mac: 0x2a, win: 0xdc, linux: 'backslash' },
  Comma: { mac: 0x2b, win: 0xbc, linux: 'comma' },
  Slash: { mac: 0x2c, win: 0xbf, linux: 'slash' },
  KeyN: { mac: 0x2d, win: 0x4e, linux: 'n' },
  KeyM: { mac: 0x2e, win: 0x4d, linux: 'm' },
  Period: { mac: 0x2f, win: 0xbe, linux: 'period' },
  Tab: { mac: 0x30, win: 0x09, linux: 'Tab' },
  Space: { mac: 0x31, win: 0x20, linux: 'space' },
  Backquote: { mac: 0x32, win: 0xc0, linux: 'grave' },
  Backspace: { mac: 0x33, win: 0x08, linux: 'BackSpace' },
  Escape: { mac: 0x35, win: 0x1b, linux: 'Escape' },
  MetaRight: { mac: 0x36, win: 0x5c, linux: 'Super_R' },
  MetaLeft: { mac: 0x37, win: 0x5b, linux: 'Super_L' },
  ShiftLeft: { mac: 0x38, win: 0xa0, linux: 'Shift_L' },
  CapsLock: { mac: 0x39, win: 0x14, linux: 'Caps_Lock' },
  AltLeft: { mac: 0x3a, win: 0xa4, linux: 'Alt_L' },
  ControlLeft: { mac: 0x3b, win: 0xa2, linux: 'Control_L' },
  ShiftRight: { mac: 0x3c, win: 0xa1, linux: 'Shift_R' },
  AltRight: { mac: 0x3d, win: 0xa5, linux: 'Alt_R' },
  ControlRight: { mac: 0x3e, win: 0xa3, linux: 'Control_R' },

  // Function keys
  F1: { mac: 0x7a, win: 0x70, linux: 'F1' },
  F2: { mac: 0x78, win: 0x71, linux: 'F2' },
  F3: { mac: 0x63, win: 0x72, linux: 'F3' },
  F4: { mac: 0x76, win: 0x73, linux: 'F4' },
  F5: { mac: 0x60, win: 0x74, linux: 'F5' },
  F6: { mac: 0x61, win: 0x75, linux: 'F6' },
  F7: { mac: 0x62, win: 0x76, linux: 'F7' },
  F8: { mac: 0x64, win: 0x77, linux: 'F8' },
  F9: { mac: 0x65, win: 0x78, linux: 'F9' },
  F10: { mac: 0x6d, win: 0x79, linux: 'F10' },
  F11: { mac: 0x67, win: 0x7a, linux: 'F11' },
  F12: { mac: 0x6f, win: 0x7b, linux: 'F12' },

  // Navigation & Editing
  Delete: { mac: 0x75, win: 0x2e, linux: 'Delete' },
  Home: { mac: 0x73, win: 0x24, linux: 'Home' },
  End: { mac: 0x77, win: 0x23, linux: 'End' },
  PageUp: { mac: 0x74, win: 0x21, linux: 'Prior' },
  PageDown: { mac: 0x79, win: 0x22, linux: 'Next' },
  ArrowLeft: { mac: 0x7b, win: 0x25, linux: 'Left' },
  ArrowRight: { mac: 0x7c, win: 0x27, linux: 'Right' },
  ArrowDown: { mac: 0x7d, win: 0x28, linux: 'Down' },
  ArrowUp: { mac: 0x7e, win: 0x26, linux: 'Up' },
  Insert: { mac: 0x72, win: 0x2d, linux: 'Insert' },

  // Numpad
  Numpad0: { mac: 0x52, win: 0x60, linux: 'KP_0' },
  Numpad1: { mac: 0x53, win: 0x61, linux: 'KP_1' },
  Numpad2: { mac: 0x54, win: 0x62, linux: 'KP_2' },
  Numpad3: { mac: 0x55, win: 0x63, linux: 'KP_3' },
  Numpad4: { mac: 0x56, win: 0x64, linux: 'KP_4' },
  Numpad5: { mac: 0x57, win: 0x65, linux: 'KP_5' },
  Numpad6: { mac: 0x58, win: 0x66, linux: 'KP_6' },
  Numpad7: { mac: 0x59, win: 0x67, linux: 'KP_7' },
  Numpad8: { mac: 0x5b, win: 0x68, linux: 'KP_8' },
  Numpad9: { mac: 0x5c, win: 0x69, linux: 'KP_9' },
  NumpadEnter: { mac: 0x4c, win: 0x0d, linux: 'KP_Enter' },
  NumpadAdd: { mac: 0x45, win: 0x6b, linux: 'KP_Add' },
  NumpadSubtract: { mac: 0x4e, win: 0x6d, linux: 'KP_Subtract' },
  NumpadMultiply: { mac: 0x43, win: 0x6a, linux: 'KP_Multiply' },
  NumpadDivide: { mac: 0x4b, win: 0x6f, linux: 'KP_Divide' },
  NumpadDecimal: { mac: 0x41, win: 0x6e, linux: 'KP_Decimal' },
};

const MODIFIER_CODES = new Set([
  'ShiftLeft',
  'ShiftRight',
  'ControlLeft',
  'ControlRight',
  'AltLeft',
  'AltRight',
  'MetaLeft',
  'MetaRight',
]);

function resolveKey(code, targetPlatform = process.platform) {
  const entry = KEY_MAP[code];
  if (!entry) return null;
  if (targetPlatform === 'darwin') return entry.mac;
  if (targetPlatform === 'win32') return entry.win;
  return entry.linux;
}

module.exports = {
  KEY_MAP,
  MODIFIER_CODES,
  resolveKey,
};
