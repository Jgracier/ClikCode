/** The live view of one tab for a phone, over the DevTools protocol: Chrome pushes screen frames as it paints them, the page is laid out for the
 * phone's own size and touch screen so it reflows instead of being shrunk, and what the phone does reaches the page as real touch, mouse and key
 * events. The page's fields are told to the phone with where each is on its screen, so the phone can lay a real input over each one: a finger
 * on a field then lands on a real input of the phone's own (its keyboard, autofill and pickers), and what is entered is filled into the page.
 *
 * A view for watching (`watch`, the show action) is the same stream with the tab left as it is: the agent is working in it, so it keeps its own
 * size and layout, the viewer scales the picture to its window, and its pointer and keys reach the page as a mouse and a keyboard. */
import { lifecycle, quiet, swallowed } from '../../runtime/lifecycle-log.js';
import type { CDPSession, Frame, Page } from 'playwright-core';
import { cleanPoints, cleanSize, keyEvent, MAX_CLIP, MAX_REPEAT, MAX_TEXT, modifierBit, nextClickCount, OUTSIDE, physicalKey, type KeyEvent, type Size } from './handoff-input.js';
import type { LiteSocket } from './ws-lite.js';
import { giveBack, holdControl, readTabState, takeControl, userHolds } from './tab-control.js';
import { randomBytes } from 'node:crypto';

/** Runs in every page of the tab: says what a control is, as what the phone needs to show a matching one. A password's value is never read. */
const DESCRIBE_SCRIPT = `(() => {
  if (window.__clikDescribe) return;
  const TEXT = /^(text|search|url|tel|email|password|number)$/;
  const NATIVE = /^(date|time|datetime-local|month|week|color)$/;
  const clean = (text) => String(text || '').replace(/\\s+/g, ' ').trim();
  const label = (e) => clean((e.labels && e.labels[0] && e.labels[0].innerText) || e.getAttribute('aria-label') || e.getAttribute('title') || e.placeholder || e.name).slice(0, 100);
  const common = (e) => ({ label: label(e), required: Boolean(e.required), inputmode: e.inputMode || e.getAttribute('inputmode') || '', autocomplete: e.getAttribute('autocomplete') || '', enterkeyhint: e.enterKeyHint || e.getAttribute('enterkeyhint') || '', maxlength: e.maxLength > 0 ? e.maxLength : 0, placeholder: clean(e.placeholder).slice(0, 80) });
  window.__clikDescribe = (e) => {
    if (!e || e === document.body || e === document.documentElement) return null;
    if (e.tagName === 'SELECT') return { kind: 'select', multiple: e.multiple, required: Boolean(e.required), label: label(e), options: Array.from(e.options).slice(0, 300).map((o) => ({ v: o.value, t: clean(o.text).slice(0, 100), s: o.selected, d: o.disabled })) };
    if (e.tagName === 'TEXTAREA') return { kind: 'text', type: 'textarea', multiline: true, value: e.value.slice(0, 2000), ...common(e) };
    if (e.tagName === 'INPUT') {
      const type = (e.type || 'text').toLowerCase();
      if (TEXT.test(type)) return { kind: 'text', type, value: type === 'password' ? '' : e.value.slice(0, 1000), ...common(e) };
      if (NATIVE.test(type)) return { kind: 'native', type, value: e.value, min: e.min, max: e.max, step: e.step, ...common(e) };
      return null;
    }
    if (e.isContentEditable) return { kind: 'text', type: 'editable', multiline: true, value: (e.innerText || '').slice(0, 2000), ...common(e) };
    return null;
  };
})();`;

/** The fields on the page a person can fill, in the page's order, with where each is on the phone's screen. Each keeps one number for as long as
 * the page keeps it, and the elements are remembered by it, so the phone can name one. */
const FIELDS_SCRIPT = `(() => {
  const describe = window.__clikDescribe;
  const v = window.visualViewport;
  if (!describe || !v) return '[]';
  const s = v.scale, ox = v.offsetLeft, oy = v.offsetTop;
  const KIND = /^(text|search|url|tel|email|password|number|date|time|datetime-local|month|week|color)$/;
  const byId = {}, out = [];
  for (const e of document.querySelectorAll('input, textarea, select, [contenteditable=""], [contenteditable="true"]')) {
    if (out.length >= 60) break;
    if (e.disabled || e.readOnly) continue;
    if (e.tagName === 'INPUT' && !KIND.test((e.type || 'text').toLowerCase())) continue;
    const r = e.getBoundingClientRect();
    if (r.width < 4 || r.height < 4) continue;
    const cs = getComputedStyle(e);
    if (cs.visibility === 'hidden' || cs.display === 'none') continue;
    // Something else drawn over it (a dialog, a menu): not a field a tap would reach. Only checked where the field is on screen.
    const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
    if (cx >= 0 && cy >= 0 && cx < innerWidth && cy < innerHeight) {
      const top = document.elementFromPoint(cx, cy);
      if (top && top !== e && !e.contains(top) && !top.contains(e) && !(top.closest && top.closest('label') && top.closest('label').control === e)) continue;
    }
    const d = describe(e);
    if (!d) continue;
    if (e.__clikId === undefined) e.__clikId = (window.__clikNext = (window.__clikNext || 0) + 1);
    byId[e.__clikId] = e;
    d.idx = e.__clikId;
    if (d.options && d.options.length > 200) d.options = d.options.slice(0, 200);
    const round = (n) => Math.round(n * 10) / 10;
    out.push({ i: d.idx, x: round((r.left - ox) * s), y: round((r.top - oy) * s), w: round(r.width * s), h: round(r.height * s), d });
  }
  window.__clikFields = byId;
  return JSON.stringify(out);
})()`;

/** Puts the caret in a control and selects what is in it, so what is typed next replaces it. */
const prepareFill = (index: number): string => `((index) => {
  const e = (window.__clikFields || [])[index];
  if (!e) return 'gone';
  if (e.disabled || e.readOnly) return 'locked';
  e.focus();
  try { if (typeof e.select === 'function') e.select(); else if (e.isContentEditable) document.execCommand('selectAll'); } catch (error) { /* a field that cannot select */ }
  return 'ok';
})(${index})`;

/** Sets a select, a date or a colour from the phone's native control, the way a person choosing it would (the page hears input and change). */
const setValueExpression = (value: string | string[], index: number): string => `((value, index) => {
  const e = (index >= 0 && (window.__clikFields || [])[index]) || document.activeElement;
  if (!e || e.disabled) return false;
  if (e.tagName === 'SELECT') {
    const wanted = Array.isArray(value) ? value : [value];
    for (const o of Array.from(e.options)) o.selected = wanted.includes(o.value);
  } else {
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(e), 'value');
    if (setter && setter.set) setter.set.call(e, String(value)); else e.value = String(value);
  }
  e.dispatchEvent(new Event('input', { bubbles: true }));
  e.dispatchEvent(new Event('change', { bubbles: true }));
  return true;
})(${JSON.stringify(value)}, ${index})`;

/** Watching: a select's own list is a window of Chrome's, outside the page, so it never shows in the page's frames and a viewer clicking a select
 * sees nothing open. Here a press on a select opens its options as a list drawn in the page itself instead, under the select; choosing one sets it
 * as a person choosing it would (the page hears input and change). Escape or a press outside closes it. */
const SELECT_SCRIPT = `(() => {
  if (window.__clikSelect) { window.__clikSelect.on = true; return; }
  const state = window.__clikSelect = { on: true };
  let host = null;
  const close = () => { if (host) { host.remove(); host = null; } };
  const choose = (select, option) => {
    close();
    select.focus();
    if (option.selected) return;
    option.selected = true;
    select.dispatchEvent(new Event('input', { bubbles: true }));
    select.dispatchEvent(new Event('change', { bubbles: true }));
  };
  const open = (select) => {
    close();
    const r = select.getBoundingClientRect();
    host = document.createElement('div');
    host.style.cssText = 'all:initial;position:fixed;inset:0;z-index:2147483647;';
    const root = host.attachShadow({ mode: 'closed' });
    const backdrop = document.createElement('div');
    backdrop.style.cssText = 'position:fixed;inset:0;';
    backdrop.addEventListener('mousedown', (e) => { e.preventDefault(); close(); });
    const below = innerHeight - r.bottom - 4, above = r.top - 4;
    const down = below >= 160 || below >= above;
    const list = document.createElement('div');
    list.style.cssText = 'position:fixed;left:' + Math.max(0, r.left) + 'px;min-width:' + r.width + 'px;max-height:' + Math.max(80, Math.min(400, down ? below : above)) + 'px;overflow:auto;background:#fff;color:#111;border:1px solid #999;border-radius:4px;box-shadow:0 4px 16px rgba(0,0,0,.25);font:14px system-ui,sans-serif;' + (down ? 'top:' + r.bottom + 'px;' : 'bottom:' + (innerHeight - r.top) + 'px;');
    for (const option of select.options) {
      const item = document.createElement('div');
      item.textContent = option.text || '\\u00a0';
      item.style.cssText = 'padding:6px 12px;white-space:pre;' + (option.parentElement && option.parentElement.tagName === 'OPTGROUP' ? 'padding-left:24px;' : '') + (option.disabled ? 'color:#999;' : '') + (option.selected ? 'background:#1a73e8;color:#fff;' : '');
      item.addEventListener('mousedown', (e) => { e.preventDefault(); if (!option.disabled) choose(select, option); });
      list.append(item);
    }
    root.append(backdrop, list);
    document.documentElement.append(host);
    const chosen = select.options[select.selectedIndex];
    if (chosen) list.children[select.selectedIndex].scrollIntoView({ block: 'nearest' });
  };
  addEventListener('mousedown', (e) => {
    if (!state.on || e.button !== 0 || !e.isTrusted) return;
    const select = e.composedPath().find((n) => n && n.tagName === 'SELECT');
    if (!select || select.multiple || select.size > 1 || select.disabled) return;
    e.preventDefault();
    select.focus();
    open(select);
  }, true);
  addEventListener('keydown', (e) => { if (host && e.key === 'Escape') { e.preventDefault(); close(); } }, true);
  addEventListener('resize', close);
})();`;

/** Watching: what is selected in the page, for a copy the viewer takes to its own clipboard. A password's value is never read. */
const READ_SELECTION = `(() => {
  const e = document.activeElement;
  if (e && (e.tagName === 'INPUT' || e.tagName === 'TEXTAREA') && typeof e.selectionStart === 'number') return e.type === 'password' ? '' : e.value.slice(e.selectionStart, e.selectionEnd);
  return String(getSelection() || '');
})()`;

/** Chrome on a Mac runs editing shortcuts from its menu, which keys sent over DevTools never reach: they are named to it as commands instead.
 * Elsewhere the page's own key handling runs them. */
const MAC_COMMANDS: Record<string, string> = { KeyA: 'selectAll', KeyC: 'copy', KeyX: 'cut', KeyV: 'paste', KeyZ: 'undo' };

type Message = { t?: string; [key: string]: unknown };
type ScreenFrame = { data: string; sessionId: number; metadata?: { deviceWidth?: number; deviceHeight?: number } };

/** Where the phone's screen sits in the page. Chrome reads input positions as the page's own (layout) pixels, but the phone shows the
 * page through a visual viewport that can be zoomed out (a page with no mobile layout tag is laid out 980px wide and shown at about 0.4)
 * or pinched in and panned. A finger at (x, y) on the screen is at offset + (x, y) / scale in the page. Sent as-is, a tap lands above and
 * left of the finger, by more the lower and further right it is, and pinch and drag do nothing. */
interface PageView { scale: number; x: number; y: number }
export const SAME_VIEW: PageView = { scale: 1, x: 0, y: 0 };
export function toPage(view: PageView, x: number, y: number): { x: number; y: number } {
  const scale = view.scale > 0.05 && view.scale < 20 ? view.scale : 1;
  return { x: view.x + x / scale, y: view.y + y / scale };
}
const READ_VIEW = '({ scale: visualViewport.scale, x: visualViewport.offsetLeft, y: visualViewport.offsetTop })';

const BUTTONS = ['left', 'middle', 'right'] as const;

/** Who a live view is for, when the tab has an agent working in it: the user's input reaches the page only while they hold the tab (tab-control.ts).
 * Without `implicit`, a viewer asks with `take` and hands it back with `give`; with it (a transport whose client has no such buttons) the first input
 * takes the tab and a quiet spell gives it back. */
export interface ViewControl {
  stateDir: string;
  targetId: string;
  lane?: string;
  /** Who is looking, in words, for the log (a device and a ticket id, never the ticket). */
  viewer: string;
  implicit?: boolean;
  /** This viewer may take the tab (its ticket is a control ticket, or the transport is the user's own). Absent: watch only; `take` is refused and logged. */
  mayTake?: boolean;
}
/** The messages that act on the page: held back from a viewer that does not hold the tab. */
const INPUT_MESSAGES = new Set(['mouse', 'touch', 'key', 'press', 'text', 'fill', 'set', 'clip']);
/** An implicit viewer that has sent nothing for this long has finished with the tab. */
const IMPLICIT_IDLE_MS = 20_000;

const FRAME_IDS = 1_000_000;
const MAX_FRAMES = 4;
/** How long a finger held still on a frame from another site becomes a mouse button held down. */
const HOLD_MS = 350;

export class LiveView {
  private cdp: CDPSession | undefined;
  private size: Size | undefined;
  private stopped = false;
  private scriptIds: string[] = [];
  /** The phone has drawn the last frame it was sent and wants another. */
  private ready = true;
  private held: { data: string; sessionId: number } | undefined;
  private unstick: NodeJS.Timeout | undefined;
  private queue: Message[] = [];
  private draining = false;
  private streaming = false;
  /** Chrome side is set up (domains on, field tracking installed): queued messages may run. */
  private up = false;
  private lastView: PageView = SAME_VIEW;
  /** A finger that went down on a frame from another site and has not yet moved: it is a click if it lifts, a scroll if it moves. */
  private frames: Frame[] = [];
  private foreign: { start: { x: number; y: number }; screen: { x: number; y: number; id: number }; scrolling?: boolean; last?: { x: number; y: number }; pressed?: boolean; timer?: NodeJS.Timeout } | undefined;
  /** What the phone's finger is: touch (the page sees a touch screen, laid out for the phone) or a mouse (the page sees a pointer). */
  private mode: 'touch' | 'mouse' = 'touch';
  private laidOutAs: 'touch' | 'mouse' | undefined;
  private fieldsTimer: NodeJS.Timeout | undefined;
  private lastFields = '';
  /** What happened, for tests and for the phone's status line. */
  readonly stats = { frames: 0, restarts: 0 };
  private readonly watch: boolean;
  /** Watching: the modifier keys the viewer holds (DevTools bits: Alt 1, Control 2, Meta 4, Shift 8). */
  private mods = 0;
  /** Watching: the viewer's own clipboard, what its paste puts in. */
  private clip: string | undefined;
  /** Watching: the last button press, which the next one close to it in time and place makes a double or triple click. */
  private lastPress: { at: number; x: number; y: number; button: string; count: number } | undefined;
  /** Watching: the size of the frames Chrome sends, which changes when the tab's own size does. */
  private frameSize = '';
  /** What the viewer's input did, so a drop is visible (handoff.input in the lifecycle log): every press, key, text and field message the viewer
   * numbers (`q`) is logged as received and as applied or not, with where it landed and what it hit, never the words typed. A gap in the numbers
   * is input the viewer sent that never arrived (handoff.input.gap), and the page's own count of what it could not send is on its status line. */
  private lastQ = 0;
  private readonly audit = { received: 0, applied: 0, skipped: 0, failed: 0, lost: 0 };
  /** What the message being handled did: filled in by handle(), read by drain(). */
  private note: Record<string, unknown> = {};
  /** This viewer's part in who has the tab: it holds it only while the tab's record names it. */
  private readonly control: ViewControl | undefined;
  private readonly mine = randomBytes(3).toString('hex');
  private holding = false;
  private told = '';
  private lastInputAt = 0;
  private controlTimer: NodeJS.Timeout | undefined;

  constructor(private readonly page: Page, private readonly socket: LiteSocket, private readonly finish: () => void, private readonly activity: () => void = () => undefined, options: { watch?: boolean; control?: ViewControl } = {}) {
    this.watch = options.watch === true;
    this.control = options.control;
    // Listening starts now, not when Chrome is ready: what the phone sends first (its size) waits in the queue.
    socket.onMessage((data, binary) => { if (!binary) this.accept(String(data)); });
    socket.onClose(() => { void this.stop(); });
  }

  async start(): Promise<void> {
    const cdp = await this.page.context().newCDPSession(this.page);
    this.cdp = cdp;
    cdp.on('Page.screencastFrame', (frame: ScreenFrame) => { void this.onFrame(frame); });
    cdp.on('Page.frameNavigated', (event: { frame: { parentId?: string; url: string } }) => { if (!event.frame.parentId) this.sendPage(event.frame.url); });
    await cdp.send('Page.enable');
    // No Runtime.enable: Runtime.evaluate works without it, and a page can tell when it is on (fingerprinting and CAPTCHA
    // scripts score it as "developer tools open"), which matters most on exactly the pages handed to a phone.
    for (const source of this.watch ? [DESCRIBE_SCRIPT, SELECT_SCRIPT] : [DESCRIBE_SCRIPT]) {
      const added = await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source }) as { identifier: string };
      this.scriptIds.push(added.identifier);
      await cdp.send('Runtime.evaluate', { expression: source }).catch(quiet('agent/computer/handoff-live'));
    }
    // A viewer that knows this sends physical keys (press), its clipboard (clip) and (3) a typed run as one text; one that does not keeps sending
    // key and one character of text at a time, as before.
    if (this.watch) this.send({ t: 'caps', input: 3 });
    await this.page.bringToFront().catch(quiet('agent/computer/handoff-live'));
    this.sendPage(this.page.url());
    if (this.control) { await this.tendControl(); this.controlTimer = setInterval(() => { void this.tendControl().catch(quiet('agent/computer/handoff-live')); }, 1_000); this.controlTimer.unref(); }
    this.up = true;
    void this.drain();
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    if (this.audit.received > 0 || this.audit.lost > 0) lifecycle('handoff.input.summary', { watch: this.watch, lastQ: this.lastQ, ...this.audit });
    clearTimeout(this.unstick);
    clearTimeout(this.fieldsTimer);
    clearInterval(this.controlTimer);
    const cdp = this.cdp;
    if (!cdp) return;
    const quietly = quiet('agent/computer/handoff-live');
    await cdp.send('Page.stopScreencast').catch(quietly);
    // A watched tab was never resized, and what the agent set with viewport is not this view's to undo.
    if (!this.watch) {
      await cdp.send('Emulation.clearDeviceMetricsOverride').catch(quietly);
      await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: false }).catch(quietly);
    }
    for (const identifier of this.scriptIds) await cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier }).catch(quietly);
    if (this.watch) await cdp.send('Runtime.evaluate', { expression: 'window.__clikSelect && (window.__clikSelect.on = false)' }).catch(quietly);
    await cdp.detach().catch(quietly);
  }

  // ── from the phone ────────────────────────────────────────────────────────

  private accept(text: string): void {
    let message: Message;
    try { message = JSON.parse(text) as Message; } catch { return; }
    if (!message || typeof message !== 'object' || typeof message.t !== 'string') return;
    this.activity();
    if (message.t === 'ack') { this.onAck(); return; }
    if (typeof message.q === 'number' && Number.isInteger(message.q)) {
      // A viewer numbers what it sends that matters; a number that jumps is something it sent that never got here.
      if (message.q > this.lastQ + 1 && this.lastQ > 0) { this.audit.lost += message.q - this.lastQ - 1; lifecycle('handoff.input.gap', { watch: this.watch, from: this.lastQ + 1, to: message.q - 1 }); }
      this.lastQ = Math.max(this.lastQ, message.q);
      message.at = Date.now();
    }
    // A stream of moves only matters at its latest point: a slow page must not make the phone's finger lag behind by a queue of them.
    const last = this.queue.at(-1);
    if (last && ((message.t === 'touch' && message.k === 'm' && last.t === 'touch' && last.k === 'm') || (message.t === 'mouse' && message.k === 'm' && last.t === 'mouse' && last.k === 'm') || (message.t === 'resize' && last.t === 'resize') || (message.t === 'fill' && last.t === 'fill' && message.i === last.i))) this.queue[this.queue.length - 1] = message;
    else this.queue.push(message);
    if (this.queue.length > 400) this.queue.splice(0, this.queue.length - 400);
    void this.drain();
  }

  private async drain(): Promise<void> {
    if (this.draining || !this.up) return;
    this.draining = true;
    try {
      for (let message = this.queue.shift(); message && !this.stopped; message = this.queue.shift()) {
        this.note = {};
        let failed: string | undefined;
        await this.handle(message).catch((error: unknown) => { failed = error instanceof Error ? error.message.slice(0, 120) : 'unknown error'; swallowed('agent/computer/handoff-live', error); });
        this.record(message, failed);
        if (message.t !== 'hello' && message.t !== 'resize' && message.t !== 'done') this.scheduleFields(80);
      }
    } finally { this.draining = false; }
  }

  /** One line per numbered input: what arrived, how long it waited, and whether Chrome was given it (with where and what was under it). */
  private record(message: Message, failed: string | undefined): void {
    if (typeof message.q !== 'number') return;
    this.audit.received++;
    const skipped = typeof this.note.skipped === 'string' ? this.note.skipped : undefined;
    if (failed) this.audit.failed++; else if (skipped) this.audit.skipped++; else this.audit.applied++;
    lifecycle('handoff.input', {
      q: message.q, kind: message.t, ...(message.k !== undefined ? { k: message.k } : {}), watch: this.watch, waitedMs: typeof message.at === 'number' ? Date.now() - message.at : undefined,
      outcome: failed ? 'failed' : skipped ? 'skipped' : 'applied', ...(failed ? { error: failed } : {}), ...(skipped ? { why: skipped } : {}), ...this.note, skipped: undefined,
    });
  }

  /** Reads who has the tab and tells the viewer when that changed. An implicit viewer that went quiet hands the tab back. */
  private async tendControl(): Promise<void> {
    const control = this.control;
    if (!control || this.stopped) return;
    const now = Date.now();
    if (control.implicit && this.holding && now - this.lastInputAt >= IMPLICIT_IDLE_MS) await giveBack(control.stateDir, control.targetId, 'given-back', this.page.url(), now, control.lane);
    const state = await readTabState(control.stateDir, control.targetId, control.lane);
    const holds = userHolds(state, now);
    this.holding = holds && state?.control?.viewer.endsWith(`#${this.mine}`) === true;
    if (this.holding) await holdControl(control.stateDir, control.targetId, now, control.lane);
    const says = JSON.stringify([this.holding, holds && !this.holding, state?.help?.note ?? '']);
    if (says === this.told) return;
    this.told = says;
    this.send({ t: 'control', holding: this.holding, other: holds && !this.holding, canTake: control.mayTake === true, ...(state?.help ? { help: state.help.note ?? state.help.label } : {}) });
  }

  private async handle(message: Message): Promise<void> {
    const cdp = this.cdp!;
    const control = this.control;
    if (control && control.mayTake !== true && (message.t === 'take' || (control.implicit && INPUT_MESSAGES.has(String(message.t))))) {
      lifecycle('view.control.refused', { tab: control.targetId, viewer: control.viewer, why: 'watch-only link' });
      this.note.skipped = 'watch-only link: it cannot take the tab';
      return;
    }
    if (control && message.t === 'take') {
      if (!this.holding) { await takeControl(control.stateDir, control.targetId, `${control.viewer} #${this.mine}`, this.page.url(), Date.now(), control.lane); await this.tendControl(); }
      return;
    }
    if (control && message.t === 'give') {
      if (this.holding) { await giveBack(control.stateDir, control.targetId, 'given-back', this.page.url(), Date.now(), control.lane); this.holding = false; await this.tendControl(); }
      return;
    }
    if (control && typeof message.t === 'string' && INPUT_MESSAGES.has(message.t)) {
      if (control.implicit && !this.holding && !(message.t === 'mouse' && message.k === 'm')) {
        await takeControl(control.stateDir, control.targetId, `${control.viewer} #${this.mine}`, this.page.url(), Date.now(), control.lane);
        await this.tendControl();
      }
      if (this.holding) this.lastInputAt = Date.now();
      else { this.note.skipped = 'view only: the agent has the tab'; return; }
    }
    switch (message.t) {
      case 'hello': case 'resize': {
        this.mode = this.watch || message.m === 'mouse' ? 'mouse' : 'touch';
        const size = cleanSize(message);
        if (size) await this.layout(size);
        return;
      }
      case 'touch': {
        // A watched tab has no touch screen to send a finger to: the viewer's page sends a mouse.
        if (this.watch) { this.note.skipped = 'a watched tab has no touch screen'; return; }
        const points = cleanPoints(message.p);
        const type = ({ s: 'touchStart', m: 'touchMove', e: 'touchEnd', c: 'touchCancel' } as Record<string, 'touchStart' | 'touchMove' | 'touchEnd' | 'touchCancel'>)[String(message.k)];
        if (!points || !type) { this.note.skipped = 'not a touch the page can use'; return; }
        const view = this.lastView = await this.view();
        const mapped = points.map(point => ({ ...toPage(view, point.x, point.y), id: point.id }));
        this.note = { ...this.note, points: points.length, ...(mapped[0] ? { x: Math.round(mapped[0].x), y: Math.round(mapped[0].y) } : {}), zoom: Math.round(view.scale * 100) / 100 };
        if (type === 'touchStart' && mapped[0]) this.note.hit = await this.hitAt(mapped[0].x, mapped[0].y);
        // A frame from another site (a CAPTCHA, a payment form) runs in a process of its own, and Chrome does not pass emulated touch into it; it does
        // pass a mouse click. So a finger that goes down on one waits: lifted without moving it clicks, moved it is a touch and scrolls as usual.
        if (type === 'touchStart' && points.length === 1 && !this.foreign && await this.overForeignFrame(mapped[0]!.x, mapped[0]!.y)) {
          const waiting: NonNullable<LiveView['foreign']> = { start: { x: mapped[0]!.x, y: mapped[0]!.y }, screen: { x: points[0]!.x, y: points[0]!.y, id: points[0]!.id } };
          // Held still, the finger is a button held down (a press-and-hold CAPTCHA): the press is sent now and the release when the finger lifts.
          waiting.timer = setTimeout(() => {
            if (this.foreign !== waiting || waiting.scrolling || waiting.pressed || this.stopped) return;
            waiting.pressed = true;
            void this.pressMouse(waiting.start.x, waiting.start.y, true).catch(quiet('agent/computer/handoff-live'));
          }, HOLD_MS);
          this.foreign = waiting;
          return;
        }
        if (this.foreign) {
          const waiting = this.foreign;
          if (type === 'touchEnd' || type === 'touchCancel') {
            this.foreign = undefined;
            clearTimeout(waiting.timer);
            if (waiting.pressed) await this.pressMouse(waiting.start.x, waiting.start.y, false);
            else if (type === 'touchEnd' && points.length === 0 && !waiting.scrolling) await this.click(waiting.start.x, waiting.start.y);
            return;
          }
          // A drag that began on the frame scrolls the page itself, one for one with the finger: the frame is handed the whole touch and does not pass the scroll on.
          if (waiting.scrolling || (points.length === 1 && Math.hypot(points[0]!.x - waiting.screen.x, points[0]!.y - waiting.screen.y) > 10)) {
            if (points.length === 1) {
              const from = waiting.last ?? waiting.screen, now = points[0]!, scale = view.scale > 0.05 ? view.scale : 1;
              if (waiting.pressed) { waiting.pressed = false; await this.pressMouse(waiting.start.x, waiting.start.y, false); }
              waiting.scrolling = true; waiting.last = { x: now.x, y: now.y };
              await this.evaluate(`window.scrollBy(${(from.x - now.x) / scale}, ${(from.y - now.y) / scale})`);
              return;
            }
          }
          const moved = points.length !== 1;
          if (!moved) return;
          // Two fingers (a pinch) are a gesture of their own: the touch is replayed from where it began.
          this.foreign = undefined;
          clearTimeout(waiting.timer);
          if (waiting.pressed) await this.pressMouse(waiting.start.x, waiting.start.y, false);
          await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: waiting.start.x, y: waiting.start.y, id: waiting.screen.id }] });
        }
        await cdp.send('Input.dispatchTouchEvent', { type, touchPoints: mapped });
        return;
      }
      case 'mouse': {
        const x = Number(message.x), y = Number(message.y);
        if (!Number.isFinite(x) || !Number.isFinite(y) || x < -OUTSIDE || y < -OUTSIDE || x > 20_000 || y > 20_000) { this.note.skipped = 'a position outside any page'; return; }
        // A watched agent tab is never viewport-emulated: its input coordinates already match its own pixels. Reading
        // visualViewport over CDP for every move added a full browser round trip before dispatch, and made pointer queues lag.
        const view = this.watch ? SAME_VIEW : (this.lastView = await this.view());
        const at = toPage(view, x, y);
        const button = BUTTONS[Number(message.b)] ?? 'left';
        const mask = { left: 1, middle: 4, right: 2 }[button];
        this.note = { ...this.note, x: Math.round(at.x), y: Math.round(at.y), button };
        if (message.k === 'd') this.note.hit = await this.hitAt(at.x, at.y);
        if (message.k === 'w') { await cdp.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: at.x, y: at.y, deltaX: Math.max(-2000, Math.min(2000, Number(message.dx) || 0)), deltaY: Math.max(-2000, Math.min(2000, Number(message.dy) || 0)) }); return; }
        const type = ({ d: 'mousePressed', u: 'mouseReleased', m: 'mouseMoved' } as Record<string, 'mousePressed' | 'mouseReleased' | 'mouseMoved'>)[String(message.k)];
        if (!type) { this.note.skipped = 'not a mouse action'; return; }
        let clickCount = 0;
        if (type === 'mousePressed') { clickCount = nextClickCount(this.lastPress, Date.now(), at.x, at.y, button); this.lastPress = { at: Date.now(), x: at.x, y: at.y, button, count: clickCount }; }
        else if (type === 'mouseReleased') clickCount = this.lastPress?.button === button ? this.lastPress.count : 1;
        await cdp.send('Input.dispatchMouseEvent', { type, x: at.x, y: at.y, button: type === 'mouseMoved' && !message.down ? 'none' : button, buttons: type === 'mouseReleased' ? 0 : (type === 'mousePressed' || message.down ? mask : 0), clickCount });
        return;
      }
      case 'key': {
        const key = keyEvent(message.key);
        if (!key) { this.note.skipped = 'not a key a viewer may press'; return; }
        this.note = { ...this.note, key: key.key, shift: message.shift === true };
        await this.pressKey(key, Math.max(1, Math.min(MAX_REPEAT, Math.floor(Number(message.n) || 1))), message.shift === true);
        return;
      }
      case 'press': {
        // Watching: one physical key of the viewer's keyboard going down or up, shortcuts and all.
        if (!this.watch || typeof message.code !== 'string') { this.note.skipped = 'only a watching viewer presses physical keys'; return; }
        const key = physicalKey(message.code);
        if (!key) { this.note.skipped = 'not a key on a keyboard'; return; }
        this.note = { ...this.note, code: message.code, down: message.down === true };
        await this.pressPhysical(message.code, key, message.down === true);
        return;
      }
      case 'clip': {
        if (this.watch && typeof message.s === 'string' && message.s.length <= MAX_CLIP) this.clip = message.s;
        return;
      }
      case 'text': {
        // One character typed at the picture itself, with no field under the pointer (a page's own shortcut, a canvas app): a real key press.
        // More than one (a watching viewer's typed or pasted run, caps input 3) goes in at once, as a keyboard's input method commits it.
        const text = message.s;
        if (typeof text !== 'string' || text.length === 0 || text.length > MAX_TEXT) { this.note.skipped = 'text empty or too long'; return; }
        this.note.chars = [...text].length;
        if ([...text].length > 1) { if (this.watch) await cdp.send('Input.insertText', { text }); else this.note.skipped = 'a run of text is for a watching viewer'; return; }
        await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: text, text, unmodifiedText: text });
        await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: text });
        return;
      }
      case 'fill': {
        // The whole value of one field, as a person typing it would put it in (the page hears real input).
        const index = Number(message.i), value = message.v;
        if (!Number.isInteger(index) || index < 0 || typeof value !== 'string' || value.length > MAX_TEXT) { this.note.skipped = 'a value the page cannot take'; return; }
        this.note.chars = value.length;
        const prepared = await this.evaluateFor<string>(index, prepareFill);
        if (prepared !== 'ok') { this.note.skipped = `the field is ${prepared ?? 'not reachable'}`; return; }
        if (value === '') await this.pressKey(keyEvent('Backspace')!, 1);
        else await cdp.send('Input.insertText', { text: value });
        return;
      }
      case 'set': {
        const value = message.v;
        const ok = typeof value === 'string' ? value.length <= 2_000 : Array.isArray(value) && value.length <= 300 && value.every(item => typeof item === 'string' && item.length <= 2_000);
        if (!ok) this.note.skipped = 'a value the page cannot take';
        if (ok) {
          const index = Number.isInteger(message.i) ? Number(message.i) : -1;
          if (index >= 0) await this.evaluateFor(index, local => setValueExpression(value as string | string[], local));
          else await cdp.send('Runtime.evaluate', { expression: setValueExpression(value as string | string[], -1) });
        }
        return;
      }
      case 'done': this.finish(); return;
      default: return;
    }
  }

  // ── to the phone ──────────────────────────────────────────────────────────

  private send(message: Message): void { if (!this.socket.closed) this.socket.send(JSON.stringify(message)); }

  private sendPage(url: string): void {
    let host = '';
    try { host = new URL(url).host; } catch { host = ''; } // fallback-ok: display: no host shown
    this.send({ t: 'page', host });
  }

  private async evaluate<T>(expression: string): Promise<T | undefined> {
    try {
      const result = await this.cdp!.send('Runtime.evaluate', { expression, returnByValue: true }) as { result?: { value?: T } };
      return result.result?.value;
    } catch (error) { return swallowed('agent/computer/handoff-live', error); }
  }

  private async pressKey(key: KeyEvent, times: number, shift = false): Promise<void> {
    const cdp = this.cdp!;
    const modifiers = shift ? 8 : 0;
    for (let i = 0; i < times; i++) {
      await cdp.send('Input.dispatchKeyEvent', { type: key.text ? 'keyDown' : 'rawKeyDown', modifiers, key: key.key, code: key.code, windowsVirtualKeyCode: key.vk, nativeVirtualKeyCode: key.vk, ...(key.text ? { text: key.text, unmodifiedText: key.text } : {}) });
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', modifiers, key: key.key, code: key.code, windowsVirtualKeyCode: key.vk, nativeVirtualKeyCode: key.vk });
    }
  }

  private async pressPhysical(code: string, key: { key: string; shifted: string; vk: number; location: number }, down: boolean): Promise<void> {
    const cdp = this.cdp!;
    const bit = modifierBit(code);
    if (bit) this.mods = down ? this.mods | bit : this.mods & ~bit;
    const name = this.mods & 8 ? key.shifted : key.key;
    const event = { modifiers: this.mods, key: name, code, windowsVirtualKeyCode: key.vk, nativeVirtualKeyCode: key.vk, location: key.location };
    if (!down) { await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...event }); return; }
    const command = (this.mods & 6) !== 0 && (this.mods & 1) === 0;
    if (command && code === 'KeyV' && this.clip !== undefined) {
      // The viewer's clipboard, not this computer's browser's own: what it pastes is put in as typed.
      if (this.clip) await cdp.send('Input.insertText', { text: this.clip });
      return;
    }
    if (command && (code === 'KeyC' || code === 'KeyX')) {
      const copied = await this.evaluate<string>(READ_SELECTION);
      if (typeof copied === 'string' && copied && copied.length <= MAX_CLIP) this.send({ t: 'copied', s: copied });
    }
    const mac = process.platform === 'darwin' && (this.mods & 4) !== 0 ? MAC_COMMANDS[code] : undefined;
    const commands = mac ? [code === 'KeyZ' && this.mods & 8 ? 'redo' : mac] : undefined;
    const text = name === 'Enter' ? '\r' : [...name].length === 1 && (this.mods & 7) === 0 ? name : undefined;
    await cdp.send('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', ...event, ...(text ? { text, unmodifiedText: text } : {}), ...(commands ? { commands } : {}) });
  }

  /** What is under a point of the page, for the input log: its kind only (tag, role, type, whether it is a frame or in a shadow tree), never its text or value. */
  private async hitAt(x: number, y: number): Promise<string> {
    const found = await this.evaluate<string>(`((x, y) => { let e = document.elementFromPoint(x, y); if (!e) return 'nothing'; let shadow = false; while (e.shadowRoot && e.shadowRoot.elementFromPoint) { const inner = e.shadowRoot.elementFromPoint(x, y); if (!inner || inner === e) break; e = inner; shadow = true; } return e.tagName.toLowerCase() + (e.getAttribute('role') ? '[' + e.getAttribute('role') + ']' : '') + (e.tagName === 'INPUT' ? '[' + (e.type || 'text') + ']' : '') + (shadow ? ' (in shadow)' : ''); })(${x}, ${y})`);
    return found ?? 'unknown';
  }

  /** Whether a point of the page is over a frame from another site (its document cannot be read from here). */
  private async overForeignFrame(x: number, y: number): Promise<boolean> {
    const result = await this.evaluate<boolean>(`((x, y) => { const e = document.elementFromPoint(x, y); if (!e || e.tagName !== 'IFRAME') return false; try { return !e.contentDocument; } catch (error) { return true; } })(${x}, ${y})`);
    return result === true;
  }

  private async pressMouse(x: number, y: number, down: boolean): Promise<void> {
    const cdp = this.cdp!;
    if (down) await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', buttons: 0 });
    await cdp.send('Input.dispatchMouseEvent', { type: down ? 'mousePressed' : 'mouseReleased', x, y, button: 'left', buttons: down ? 1 : 0, clickCount: 1 });
  }

  private async click(x: number, y: number): Promise<void> {
    const cdp = this.cdp!;
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', buttons: 0 });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 });
  }

  /** The visual viewport right now, read before each input so a pinch or a pan that just happened is already in the next position. */
  private async view(): Promise<PageView> {
    try {
      const result = await this.cdp!.send('Runtime.evaluate', { expression: READ_VIEW, returnByValue: true }) as { result?: { value?: PageView } };
      const value = result.result?.value;
      if (value && Number.isFinite(value.scale) && Number.isFinite(value.x) && Number.isFinite(value.y)) return value;
    } catch { /* fail-open-ok: the page is changing: the last good view is the best there is */ }
    return this.lastView;
  }

  private async layout(size: Size): Promise<void> {
    const cdp = this.cdp!;
    const same = this.size && this.size.w === size.w && this.size.h === size.h && this.size.dpr === size.dpr && this.laidOutAs === this.mode;
    this.size = size;
    if (same && this.streaming) return;
    const touch = this.mode === 'touch';
    this.laidOutAs = this.mode;
    // A mouse sees the page at the phone's width at full size; a finger sees the mobile layout (zoomed out for a page with no layout tag, pinchable).
    // A watched tab is left at the size the agent works in: only the frames are fitted to the viewer.
    if (!this.watch) {
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: size.w, height: size.h, deviceScaleFactor: size.dpr, mobile: touch });
      await cdp.send('Emulation.setTouchEmulationEnabled', touch ? { enabled: true, maxTouchPoints: 5 } : { enabled: false });
    }
    // Frames at the screen's own density up to 2x: a phone's 3x costs more to send than the eye can tell from 2x.
    const scale = Math.min(size.dpr, 2);
    if (this.streaming) await cdp.send('Page.stopScreencast').catch(quiet('agent/computer/handoff-live'));
    this.held = undefined;
    this.ready = true;
    await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 70, maxWidth: Math.round(size.w * scale), maxHeight: Math.round(size.h * scale), everyNthFrame: 1 });
    this.streaming = true;
    this.stats.restarts++;
    if (this.watch) await this.sendTabSize();
    else this.send({ t: 'size', w: size.w, h: size.h });
    this.scheduleFields(250);
  }

  /** Watching: the tab's own size in page pixels, which is what the viewer scales the picture from and measures its pointer in. */
  private async sendTabSize(): Promise<void> {
    const own = await this.evaluate<{ w: number; h: number }>('({ w: innerWidth, h: innerHeight })');
    if (own && own.w > 0 && own.h > 0) this.send({ t: 'size', w: own.w, h: own.h });
  }

  /** One frame in flight at a time: Chrome is told a frame was received only once it has gone to the phone, so it paints no faster than the phone draws, and the phone always gets the newest. */
  private async onFrame(frame: ScreenFrame): Promise<void> {
    if (this.stopped || this.socket.closed) return;
    if (this.watch) {
      // The agent resized the tab (viewport), or the window changed: the viewer needs the new size before it places the next click.
      const now = `${frame.metadata?.deviceWidth}x${frame.metadata?.deviceHeight}`;
      if (now !== this.frameSize) { this.frameSize = now; void this.sendTabSize(); }
    }
    if (!this.ready || this.socket.buffered > 400_000) {
      if (this.held) await this.ackChrome(this.held.sessionId);
      this.held = frame;
      return;
    }
    await this.deliver(frame);
  }

  private async deliver(frame: { data: string; sessionId: number }): Promise<void> {
    this.ready = false;
    this.stats.frames++;
    this.scheduleFields();
    this.socket.send(Buffer.concat([Buffer.from([1]), Buffer.from(frame.data, 'base64')]));
    await this.ackChrome(frame.sessionId);
    clearTimeout(this.unstick);
    // A phone that never answers (backgrounded, asleep) must not stop the stream for good.
    this.unstick = setTimeout(() => { this.ready = true; const held = this.held; if (held) { this.held = undefined; void this.deliver(held); } }, 1_500);
  }

  private onAck(): void {
    clearTimeout(this.unstick);
    this.ready = true;
    const held = this.held;
    if (held) { this.held = undefined; void this.deliver(held); }
  }

  /** Tells the phone where the page's fields are, when that changed: after frames (the page moved) and after input. */
  private scheduleFields(delay = 140): void {
    if (this.fieldsTimer || this.stopped) return;
    this.fieldsTimer = setTimeout(() => { this.fieldsTimer = undefined; void this.refreshFields(); }, delay);
  }

  private async refreshFields(): Promise<void> {
    if (this.stopped || this.socket.closed || !this.cdp) return;
    try {
      const result = await this.cdp.send('Runtime.evaluate', { expression: FIELDS_SCRIPT, returnByValue: true }) as { result?: { value?: string } };
      const main = result.result?.value;
      if (typeof main !== 'string') return;
      const fields = JSON.parse(main) as Array<Record<string, unknown>>;
      fields.push(...await this.frameFields());
      const text = JSON.stringify(fields);
      if (text === this.lastFields) return;
      this.lastFields = text;
      this.send({ t: 'fields', f: fields });
    } catch { /* fail-open-ok: the page is changing */ }
  }

  /** The fields inside frames (a sign-in box or a CAPTCHA's answer line, often from another site), placed on the phone's screen like the page's own.
   * A field of frame n is numbered n * FRAME_IDS + its number in the frame, so a name reaches the frame it belongs to. */
  private async frameFields(): Promise<Array<Record<string, unknown>>> {
    const out: Array<Record<string, unknown>> = [];
    const known: Frame[] = [this.page.mainFrame()];
    const view = await this.view();
    for (const frame of this.page.frames()) {
      if (frame === this.page.mainFrame() || known.length > MAX_FRAMES) continue;
      try {
        const box = await (await frame.frameElement()).boundingBox();
        if (!box || box.width < 4 || box.height < 4) continue;
        // A frame from another site is a process of its own: the page's script for new documents does not reach it.
        await frame.evaluate(DESCRIBE_SCRIPT);
        const list = JSON.parse(await frame.evaluate(FIELDS_SCRIPT) as string) as Array<{ i: number; x: number; y: number; w: number; h: number; d: Record<string, unknown> }>;
        const n = known.push(frame) - 1;
        for (const field of list) out.push({ ...field, i: n * FRAME_IDS + field.i, x: Math.round((box.x + field.x - view.x) * view.scale * 10) / 10, y: Math.round((box.y + field.y - view.y) * view.scale * 10) / 10, w: Math.round(field.w * view.scale * 10) / 10, h: Math.round(field.h * view.scale * 10) / 10, d: { ...field.d, idx: n * FRAME_IDS + field.i } });
      } catch { /* fail-open-ok: a frame that went away or is not ready */ }
    }
    this.frames = known;
    return out;
  }

  /** Runs a script in the frame a field number belongs to, with the number inside that frame. */
  private async evaluateFor<T>(index: number, script: (local: number) => string): Promise<T | undefined> {
    const frame = this.frames[Math.floor(index / FRAME_IDS)];
    const local = index % FRAME_IDS;
    if (!frame) return undefined;
    if (frame === this.page.mainFrame()) return this.evaluate<T>(script(local));
    try { return await frame.evaluate(script(local)) as T; } catch (error) { return swallowed('agent/computer/handoff-live', error); }
  }

  private async ackChrome(sessionId: number): Promise<void> {
    await this.cdp?.send('Page.screencastFrameAck', { sessionId }).catch(quiet('agent/computer/handoff-live'));
  }
}
