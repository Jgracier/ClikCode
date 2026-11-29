/** What the phone may send to the live view, checked before any of it reaches the browser. Pure, so it is tested without one. */

type Point = { id: number; x: number; y: number };

/** A finger can leave the picture mid-drag (up over the bar, down past the edge) and the drag goes on: positions a good way outside it are real. */
export const OUTSIDE = 5_000;
const finite = (value: unknown, max = 20_000): value is number => typeof value === 'number' && Number.isFinite(value) && value >= -OUTSIDE && value <= max;

/** Up to five touch points as [id, x, y], or undefined when anything about them is off. */
export function cleanPoints(raw: unknown): Point[] | undefined {
  if (!Array.isArray(raw) || raw.length > 5) return undefined;
  const out: Point[] = [];
  for (const item of raw) {
    if (!Array.isArray(item) || item.length !== 3 || !Number.isInteger(item[0]) || item[0] < 0 || item[0] > 1_000_000 || !finite(item[1]) || !finite(item[2])) return undefined;
    out.push({ id: item[0], x: item[1], y: item[2] });
  }
  return out;
}

export type KeyEvent = { key: string; code: string; vk: number; text?: string };

/** The keys a phone can press: editing and moving, nothing that opens a window or runs a shortcut. */
const KEYS: Readonly<Record<string, KeyEvent>> = {
  Enter: { key: 'Enter', code: 'Enter', vk: 13, text: '\r' },
  Tab: { key: 'Tab', code: 'Tab', vk: 9 },
  Backspace: { key: 'Backspace', code: 'Backspace', vk: 8 },
  Delete: { key: 'Delete', code: 'Delete', vk: 46 },
  Escape: { key: 'Escape', code: 'Escape', vk: 27 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
  Home: { key: 'Home', code: 'Home', vk: 36 },
  End: { key: 'End', code: 'End', vk: 35 },
  PageUp: { key: 'PageUp', code: 'PageUp', vk: 33 },
  PageDown: { key: 'PageDown', code: 'PageDown', vk: 34 },
};
export const keyEvent = (name: unknown): KeyEvent | undefined => (typeof name === 'string' && Object.hasOwn(KEYS, name) ? KEYS[name] : undefined);

/** How many times a key may be repeated in one message (a replaced autofill removes the old value in one go). */
export const MAX_REPEAT = 400;
export const MAX_TEXT = 4_000;

export type Size = { w: number; h: number; dpr: number };

/** The phone's visible area in CSS pixels and its pixel ratio, kept to what a phone or tablet can be. */
export function cleanSize(raw: unknown): Size | undefined {
  const value = raw as { w?: unknown; h?: unknown; dpr?: unknown } | null;
  if (!value || typeof value !== 'object') return undefined;
  const { w, h, dpr } = value;
  if (typeof w !== 'number' || typeof h !== 'number' || typeof dpr !== 'number') return undefined;
  if (!Number.isFinite(w) || !Number.isFinite(h) || !Number.isFinite(dpr)) return undefined;
  return { w: Math.min(2400, Math.max(200, Math.round(w))), h: Math.min(3000, Math.max(120, Math.round(h))), dpr: Math.min(3, Math.max(1, dpr)) };
}

/** A physical key a watching viewer presses (the ClikDeploy remote desktop's keyboard), by its DOM code: what it types plain and with Shift, its
 * Windows key code, and where on the keyboard it is (1 left, 2 right, 3 keypad). Only a viewer of a watched tab, the person at their own
 * computer, sends these: every key and shortcut reaches the page, as it would from a keyboard plugged into that computer. */
export type PhysicalKey = { key: string; shifted: string; vk: number; location: number };

const PHYSICAL: Record<string, PhysicalKey> = (() => {
  const out: Record<string, PhysicalKey> = {};
  const put = (code: string, key: string, vk: number, shifted = key, location = 0) => { out[code] = { key, shifted, vk, location }; };
  for (let i = 0; i < 26; i++) { const upper = String.fromCharCode(65 + i); put(`Key${upper}`, upper.toLowerCase(), 65 + i, upper); }
  const shiftedDigits = ')!@#$%^&*(';
  for (let d = 0; d <= 9; d++) { put(`Digit${d}`, String(d), 0x30 + d, shiftedDigits[d]); put(`Numpad${d}`, String(d), 0x60 + d, String(d), 3); }
  for (let f = 1; f <= 12; f++) put(`F${f}`, `F${f}`, 0x6f + f);
  const punctuation: Array<[string, string, string, number]> = [
    ['Space', ' ', ' ', 0x20], ['Minus', '-', '_', 0xbd], ['Equal', '=', '+', 0xbb], ['BracketLeft', '[', '{', 0xdb], ['BracketRight', ']', '}', 0xdd],
    ['Backslash', '\\', '|', 0xdc], ['Semicolon', ';', ':', 0xba], ['Quote', "'", '"', 0xde], ['Backquote', '`', '~', 0xc0], ['Comma', ',', '<', 0xbc],
    ['Period', '.', '>', 0xbe], ['Slash', '/', '?', 0xbf],
  ];
  for (const [code, key, shifted, vk] of punctuation) put(code, key, vk, shifted);
  const named: Array<[string, string, number, number?]> = [
    ['Enter', 'Enter', 13], ['Escape', 'Escape', 27], ['Backspace', 'Backspace', 8], ['Tab', 'Tab', 9], ['CapsLock', 'CapsLock', 20],
    ['ArrowLeft', 'ArrowLeft', 37], ['ArrowUp', 'ArrowUp', 38], ['ArrowRight', 'ArrowRight', 39], ['ArrowDown', 'ArrowDown', 40],
    ['Home', 'Home', 36], ['End', 'End', 35], ['PageUp', 'PageUp', 33], ['PageDown', 'PageDown', 34], ['Insert', 'Insert', 45], ['Delete', 'Delete', 46],
    ['ShiftLeft', 'Shift', 16, 1], ['ShiftRight', 'Shift', 16, 2], ['ControlLeft', 'Control', 17, 1], ['ControlRight', 'Control', 17, 2],
    ['AltLeft', 'Alt', 18, 1], ['AltRight', 'Alt', 18, 2], ['MetaLeft', 'Meta', 91, 1], ['MetaRight', 'Meta', 92, 2], ['ContextMenu', 'ContextMenu', 93],
    ['NumLock', 'NumLock', 144], ['NumpadEnter', 'Enter', 13, 3],
  ];
  for (const [code, key, vk, location] of named) put(code, key, vk, key, location ?? 0);
  const keypad: Array<[string, string, number]> = [['NumpadAdd', '+', 0x6b], ['NumpadSubtract', '-', 0x6d], ['NumpadMultiply', '*', 0x6a], ['NumpadDivide', '/', 0x6f], ['NumpadDecimal', '.', 0x6e]];
  for (const [code, key, vk] of keypad) put(code, key, vk, key, 3);
  return out;
})();

export const physicalKey = (code: unknown): PhysicalKey | undefined => (typeof code === 'string' && Object.hasOwn(PHYSICAL, code) ? PHYSICAL[code] : undefined);

/** The DevTools modifier bit a modifier key sets (Alt 1, Control 2, Meta 4, Shift 8), or 0 for any other key. */
export function modifierBit(code: string): number {
  if (code.startsWith('Alt')) return 1;
  if (code.startsWith('Control')) return 2;
  if (code.startsWith('Meta')) return 4;
  if (code.startsWith('Shift')) return 8;
  return 0;
}

/** Text a viewer's clipboard may hold for a watched tab (what its paste inserts). */
export const MAX_CLIP = 200_000;

/** Presses of one button this close in time and place are one double or triple click. */
export const MULTI_CLICK_MS = 500;
export const MULTI_CLICK_PX = 5;
export function nextClickCount(last: { at: number; x: number; y: number; button: string; count: number } | undefined, now: number, x: number, y: number, button: string): number {
  if (!last || last.button !== button || now - last.at > MULTI_CLICK_MS || Math.hypot(x - last.x, y - last.y) > MULTI_CLICK_PX) return 1;
  return Math.min(3, last.count + 1);
}
