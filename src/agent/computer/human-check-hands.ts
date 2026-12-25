/** The hands and eyes every captcha family shares: where a frame sits, a click and a drag that read like a
 * person's, room for a challenge that hangs off a small window, and the questions put to the models. */
import type { Frame, Page } from 'playwright-core';
import type { ImageInput } from '../model-client.js';
import type { AskOptions, GridQuestion, NumberedDrag, Roster, TileQuestion } from './captcha-model.js';
import { lifecycle, quiet, swallowed } from '../../runtime/lifecycle-log.js';
import { glideMouse } from './human-input.js';

export type Box = { x: number; y: number; width: number; height: number };
export type Point = { x: number; y: number };

/** The questions a solver may put to the models. The defaults use the initiating chat subscription (captcha-model.ts);
 * tests supply their own. */
export interface Asks {
  tile(question: TileQuestion): Promise<boolean | undefined>;
  /** The whole numbered grid at once: the 1-based squares that hold the target (the sixteen-square reCAPTCHA, whose object spreads over several squares). */
  grid?(question: GridQuestion): Promise<number[] | undefined>;
  likeExample(example: ImageInput, grid: ImageInput, want: number): Promise<number[] | undefined>;
  points(images: ImageInput[], instruction: string): Promise<Point[] | undefined>;
  ordered(image: ImageInput): Promise<Point[] | undefined>;
  drags(image: ImageInput, instruction: string): Promise<NumberedDrag[] | undefined>;
  pick(images: ImageInput[], instruction: string): Promise<number | undefined>;
  text(image: ImageInput): Promise<string | undefined>;
  transcribe?(audio: Buffer, mimeType: string, rejected?: number, trace?: (line: string) => void): Promise<string | undefined>;
}

export function subscriptionAsks(signal?: AbortSignal, more: Pick<AskOptions, 'meter' | 'order'> = {}): Asks {
  // One roster per solve: rediscovering voters for every square repeated a
  // Gateway catalogue read for every question in the grid. Tile votes have a
  // separate cached roster because they use the short-answer model setting.
  let voters: Promise<import('./captcha-model.js').Voter[]> | undefined;
  const gatewayVoters = new Map<Roster, Promise<import('./captcha-model.js').Voter[]>>();
  const options: AskOptions = { ...more, ...(signal ? { signal } : {}), seats: {
    subscription: () => voters ??= import('./captcha-subscription.js').then(m => m.subscriptionVoters()),
    gateway: roster => {
      let cached = gatewayVoters.get(roster);
      if (!cached) {
        cached = import('./captcha-model.js').then(m => m.gatewayVoters(roster, more.order?.[roster]));
        gatewayVoters.set(roster, cached);
      }
      return cached;
    },
  } };
  const model = () => import('./captcha-model.js');
  return {
    tile: question => model().then(m => m.askTileMatch(question, options)),
    grid: question => model().then(m => m.askGridSquares(question, options)),
    likeExample: (example, grid, want) => model().then(m => m.askSquaresLikeExample(example, grid, want, 9, options)),
    points: (images, instruction) => model().then(m => m.askClickPoints(images, instruction, options)),
    ordered: image => model().then(m => m.askOrderedPoints(image, options)),
    drags: (image, instruction) => model().then(m => m.askDrags(image, instruction, options)),
    pick: (images, instruction) => model().then(m => m.askPick(images, instruction, options)),
    text: image => model().then(m => m.askCaptchaText(image, options)),
    transcribe: (audio, mimeType, rejected, trace) => model().then(m => m.askTranscript(audio, mimeType, { ...(signal ? { signal } : {}), ...(rejected ? { rejected } : {}), ...(trace ? { trace } : {}) })),
  };
}

/** What a family's solver works with: the tab, the pacing, where to say what it did, and the model asks. */
export interface Hands { page: Page; random: () => number; sleep: (ms: number) => Promise<void>; trace?: (line: string) => void; asks: Asks; /** The route tracker of the run (grid / audio), when it keeps one. */ routes?: import('./captcha-routes.js').RouteTracker }

export async function boxOf(frame: Frame): Promise<Box | undefined> {
  try { return (await (await frame.frameElement()).boundingBox()) ?? undefined; }
  catch { return undefined; } // fallback-ok: a frame that went away has no box: the widget is gone
}

export const toTarget = (b: Box) => ({ x: b.x, x2: b.x + b.width, y: b.y, y2: b.y + b.height });
/** A small target around one point, for a click on a spot the models named. */
export const spot = (p: Point, half = 4) => ({ x: p.x - half, x2: p.x + half, y: p.y - half, y2: p.y + half });
/** A point given as fractions of a box, in page coordinates. */
export const within = (box: Box, p: Point): Point => ({ x: box.x + p.x * box.width, y: box.y + p.y * box.height });

/** A move-and-click that reads like a person: the cursor wanders to the tile instead of teleporting, and every
 * pause is different. Two solves of the same page never produce the same mouse trail, which is what keeps
 * automation-blind widgets from noticing anything. */
export async function visitorClick(mouse: Page['mouse'], at: { x: number; x2: number; y: number; y2: number }, random: () => number, sleep: (ms: number) => Promise<void>): Promise<void> {
  const tx = at.x + (at.x2 - at.x) * (0.35 + random() * 0.3), ty = at.y + (at.y2 - at.y) * (0.35 + random() * 0.3);
  // From where the cursor was left, on a curve whose points are spaced in time. The old trail jumped to a spot near the tile and sent
  // its few moves back to back, with no time between them: a cursor no hand moves.
  await glideMouse(mouse, { x: tx, y: ty }, { random, sleep });
  await sleep(80 + random() * 220);
  await mouse.down();
  // A run stopped mid-click (its budget spent, or the caller's signal) never leaves the button held down.
  try { await sleep(45 + random() * 90); } finally { await mouse.up(); }
  await sleep(120 + random() * 380);
}

/** The tab's viewport before a solve grew it, so it can be put back. */
export interface ViewportMemo { before?: { width: number; height: number } | null }

/** Make room for a challenge that hangs off a small window: the tab's viewport grows to hold the whole frame (only
 * this tab, and only when needed). Says whether it changed anything, so the caller re-reads the moved frame. The size
 * it had first goes in `memo`, for `restoreViewport` when the run ends. */
export async function fitPuzzle(page: Page, box: Box, memo: ViewportMemo = {}): Promise<boolean> {
  try {
    const [width, height] = await page.evaluate('[innerWidth, innerHeight]') as [number, number];
    if (box.y >= 0 && box.x >= 0 && box.y + box.height <= height && box.x + box.width <= width) return false;
    const want = { width: Math.max(width, Math.ceil(box.width + 80)), height: Math.max(height, Math.ceil(box.height + 120)) };
    if (want.width === width && want.height === height) return false;
    // A tab with no fixed viewport (it follows its window) is put back to the size it showed.
    if (memo.before === undefined) memo.before = (typeof page.viewportSize === 'function' ? page.viewportSize() : null) ?? { width, height };
    await page.setViewportSize(want);
    return true;
  } catch (error) { swallowed('agent/computer/human-check-hands', error); return false; }
}

/** Puts the tab's viewport back to what it was before `fitPuzzle` grew it (nothing when it never did). */
export async function restoreViewport(page: Page, memo: ViewportMemo): Promise<void> {
  const before = memo.before;
  if (!before) return;
  memo.before = undefined;
  await Promise.resolve().then(() => page.setViewportSize(before)).catch(quiet('agent/computer/human-check-hands'));
}

/** The marks the in-page finders leave for a solver (`data-clikcode-captcha-field`, `-picture`, `-slider`, `-box`), removed
 * once they have been used, so the page is left as it was found. */
export const CLEAR_MARKS = `(() => { for (const name of ['data-clikcode-captcha-field', 'data-clikcode-captcha-picture', 'data-clikcode-slider', 'data-clikcode-box']) document.querySelectorAll('[' + name + ']').forEach(e => e.removeAttribute(name)); return true; })()`;
export async function clearMarks(page: Page): Promise<void> {
  await Promise.resolve().then(() => page.evaluate(CLEAR_MARKS)).catch(quiet('agent/computer/human-check-hands'));
}

/** A drag like a hand makes it: press on the piece, set off slowly, speed up, overshoot a little, settle back,
 * pause, let go. The path wobbles vertically and is never the same twice. */
export async function visitorDrag(mouse: Page['mouse'], from: { x: number; y: number }, to: { x: number; y: number }, random: () => number, sleep: (ms: number) => Promise<void>, settle = 2): Promise<void> {
  await mouse.move(from.x - 20 - random() * 30, from.y + (random() - 0.5) * 20);
  await mouse.move(from.x, from.y, { steps: 5 + Math.floor(random() * 4) });
  await sleep(120 + random() * 200);
  await mouse.down();
  // Released whatever happens: a run stopped mid-drag never leaves the button held down.
  try {
    await sleep(90 + random() * 150);
    const overshoot = 3 + random() * 6, dx = to.x - from.x, dy = to.y - from.y, len = Math.hypot(dx, dy) || 1;
    const steps = 18 + Math.floor(random() * 10);
    for (let i = 1; i <= steps; i++) {
      const t = i / steps, ease = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
      const reach = ease * (1 + overshoot / len);
      await mouse.move(from.x + dx * reach, from.y + dy * reach + Math.sin(t * Math.PI) * (random() - 0.5) * 6);
      await sleep(8 + random() * 22);
    }
    await mouse.move(to.x + (random() - 0.5) * settle, to.y + (random() - 0.5) * settle, { steps: 4 });
    await sleep(150 + random() * 250);
  } finally { await mouse.up(); }
}

/** A picture of a frame as the models get it. */
export async function frameShot(frame: Frame, quality = 85): Promise<{ mimeType: string; data: string } | undefined> {
  try { return { mimeType: 'image/jpeg', data: (await (await frame.frameElement()).screenshot({ type: 'jpeg', quality, timeout: 10_000 }) as Buffer).toString('base64') }; }
  catch (error) { swallowed('agent/computer/human-check-hands', error); return undefined; }
}

/** reCAPTCHA keeps its judgement of a browser in one cookie (`_GRECAPTCHA`, set by www.google.com and recaptcha.net). The one in this computer's
 * shared Chrome was 47 days old and had been through every failed sign-up: it was served the sixteen-square grid on 98% of reloads (367 of 374
 * swaps, captcha-log 2026-12-08/09) and cleared 1% of those rounds, while a Chrome with no cookie was served the nine-square grid on 33 of 40
 * reloads and an isolated profile cleared in 75 s. With the cookie cleared the shared Chrome gave nine squares on 6 of 6 loads (measured 2026-12-09).
 * Clearing it before the press and before every new-challenge request gives each challenge a fresh judgement; sign-ins and every other cookie stay. */
export async function forgetRecaptchaMemory(page: Page, trace?: (line: string) => void): Promise<void> {
  try {
    await page.context().clearCookies({ name: '_GRECAPTCHA' });
    lifecycle('captcha.recaptcha.memory.cleared');
    trace?.('reCAPTCHA: its memory of this browser (the _GRECAPTCHA cookie) cleared for a fresh judgement');
  } catch (error) {
    // Counted and said: a challenge that then comes back as the sixteen-square kind is explained by this line.
    const why = error instanceof Error ? error.message.slice(0, 120) : String(error).slice(0, 120);
    lifecycle('captcha.recaptcha.memory.clear-failed', { error: why });
    trace?.(`reCAPTCHA: its memory of this browser could not be cleared (${why})`);
  }
}
