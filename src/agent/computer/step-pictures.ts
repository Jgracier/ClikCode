// STEP PICTURES: a picture of the page after each step the agent takes in the browser, for the person running the agent to see later
// what happened (`clikcode agent run --step-pictures <dir>`, `clikcode computer mcp --step-pictures <dir>`). Each picture is a JPEG in
// the directory, and index.jsonl there gets one line per step: { at, action, page, file } or { at, action, page, withheld }.
//
// Secrets are covered, never shown: every form field and code block, every element whose text holds a value this process has held
// (secret-scrubber.ts) or one the page-text rule takes for a key (hideKeyLikeText), are painted over in the picture. A page whose text
// cannot be read is not pictured (withheld), nor one with more marked spots than can be covered with confidence.

import { appendFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Frame, Page } from 'playwright-core';
import { quiet } from '../../runtime/lifecycle-log.js';
import { showsSecret } from './secret-scrubber.js';
import { hideKeyLikeText } from './secret-finder.js';

/** The environment variable both commands set from --step-pictures; the computer tools read it. */
export const STEP_PICTURES_ENV = 'CLIKCODE_STEP_PICTURES';
/** Covered whatever they hold: a typed value or a shown key sits in one of these. */
const ALWAYS_COVERED = 'input:not([type=hidden]):not([type=checkbox]):not([type=radio]):not([type=submit]):not([type=button]), textarea, select, [contenteditable]:not([contenteditable=false]), code, pre, kbd, samp';
const MARK = 'data-clikcode-picture';
const COVER = 'data-clikcode-cover';
/** More text spots than this marked as secret: the page is not one a cover can be trusted on. */
const MAX_COVERED = 400;
const MAX_TEXTS = 6_000;

/** The directory step pictures go to, when the run asked for them. */
export function stepPicturesDir(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const dir = env[STEP_PICTURES_ENV]?.trim();
  return dir ? path.resolve(dir) : undefined;
}

/** Does this text need covering? A held secret in any form, or a value the page-text rule hides as a key. Pure. */
export function needsCover(text: string): boolean {
  if (!text.trim()) return false;
  return showsSecret(text) || hideKeyLikeText(text).hidden > 0;
}

/** The little of the DOM the page functions below touch (this project has no DOM types). */
interface PageNode { nodeType: number; textContent: string | null }
interface PageElement { shadowRoot: PageRoot | null; childNodes: ArrayLike<PageNode>; getAttribute(name: string): string | null; setAttribute(name: string, value: string): void; removeAttribute(name: string): void }
interface PageRoot { querySelectorAll(selector: string): ArrayLike<PageElement> }

/** Number every element that holds text of its own (open shadow roots included) and answer each one's text. Runs in the page. */
function numberTexts(args: { mark: string; max: number }): string[] {
  const texts: string[] = [];
  const visit = (root: PageRoot): void => {
    for (const el of Array.from(root.querySelectorAll('*'))) {
      if (texts.length >= args.max) return;
      if (el.shadowRoot) visit(el.shadowRoot);
      let own = '';
      for (const node of Array.from(el.childNodes)) if (node.nodeType === 3) own += node.textContent ?? '';
      const title = el.getAttribute('title') ?? '';
      const text = `${own} ${title}`.trim();
      if (!text) continue;
      el.setAttribute(args.mark, String(texts.length));
      texts.push(text);
    }
  };
  visit((globalThis as unknown as { document: PageRoot }).document);
  return texts;
}

/** Mark the numbered elements to cover; answers how many were found. Runs in the page. */
function markCovers(args: { mark: string; cover: string; numbers: number[] }): number {
  let found = 0;
  const wanted = new Set(args.numbers.map(String));
  const visit = (root: PageRoot): void => {
    for (const el of Array.from(root.querySelectorAll(`[${args.mark}]`))) if (wanted.has(el.getAttribute(args.mark) ?? '')) { el.setAttribute(args.cover, ''); found++; }
    for (const el of Array.from(root.querySelectorAll('*'))) if (el.shadowRoot) visit(el.shadowRoot);
  };
  visit((globalThis as unknown as { document: PageRoot }).document);
  return found;
}

/** Take the marks off again. Runs in the page. */
function unmark(args: { mark: string; cover: string }): void {
  const visit = (root: PageRoot): void => {
    for (const el of Array.from(root.querySelectorAll(`[${args.mark}], [${args.cover}]`))) { el.removeAttribute(args.mark); el.removeAttribute(args.cover); }
    for (const el of Array.from(root.querySelectorAll('*'))) if (el.shadowRoot) visit(el.shadowRoot);
  };
  visit((globalThis as unknown as { document: PageRoot }).document);
}

/** The page's origin and path, never its query or fragment (a token rides there). Pure. */
export function pageOf(url: string): string {
  try { const u = new URL(url); return u.protocol === 'http:' || u.protocol === 'https:' ? `${u.origin}${u.pathname}` : u.protocol; } catch { /* fallback-ok: return no address rather than expose an unparseable URL */ return ''; }
}

/** A picture of the page with every secret covered, or why there is none. */
export async function coveredPicture(page: Page): Promise<{ bytes: Buffer; covered: number } | { withheld: string }> {
  const frames: Frame[] = page.frames().filter(frame => !frame.isDetached());
  const marked: Frame[] = [];
  let covered = 0;
  try {
    for (const frame of frames) {
      const texts = await frame.evaluate(numberTexts, { mark: MARK, max: MAX_TEXTS });
      marked.push(frame);
      const numbers = texts.flatMap((text, i) => (needsCover(text) ? [i] : []));
      if (numbers.length > MAX_COVERED) return { withheld: 'too many secret-looking values to cover' };
      if (numbers.length && (await frame.evaluate(markCovers, { mark: MARK, cover: COVER, numbers })) !== numbers.length) return { withheld: 'the page changed while it was being covered' };
      covered += numbers.length;
    }
    const bytes = await page.screenshot({
      type: 'jpeg', quality: 55, animations: 'disabled', timeout: 10_000, maskColor: '#000000',
      mask: frames.flatMap(frame => [frame.locator(`[${COVER}]`), frame.locator(ALWAYS_COVERED)]),
    });
    return { bytes, covered };
  } catch (error) {
    return { withheld: `the page could not be read (${error instanceof Error ? error.message.split('\n')[0]!.slice(0, 120) : 'unknown'})` };
  } finally {
    for (const frame of marked) await frame.evaluate(unmark, { mark: MARK, cover: COVER }).catch(quiet('agent/computer/step-pictures'));
  }
}

/** After a step: the covered picture in `dir` and its line in index.jsonl. Never throws: a picture is a record, not part of the step. */
export async function recordStepPicture(dir: string, action: string, page: Page, now = new Date()): Promise<void> {
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const at = now.toISOString();
    const shot = page.isClosed() ? { withheld: 'the page was closed' } : await coveredPicture(page);
    const base = { at, action, page: page.isClosed() ? '' : pageOf(page.url()) };
    if ('bytes' in shot) {
      const file = `${now.getTime()}-${action.replace(/[^a-z_]/gi, '')}.jpg`;
      await writeFile(path.join(dir, file), shot.bytes, { mode: 0o600 });
      await appendFile(path.join(dir, 'index.jsonl'), `${JSON.stringify({ ...base, file })}\n`, { mode: 0o600 });
    } else await appendFile(path.join(dir, 'index.jsonl'), `${JSON.stringify({ ...base, withheld: shot.withheld })}\n`, { mode: 0o600 });
  } catch { /* fail-open-ok: a step picture that cannot be written leaves the step itself as it was */ }
}
