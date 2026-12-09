/** The modal page on the alternate screen (the board, the palette, a picker): written from flushInlineFrame while a list is open. */
import { stdout as output } from 'node:process';
import { terminalModes } from '../restore.js';
import { logCursorEvent } from '../cursor-log.js';
import { inlineBlock, CLEAR_SCREEN, ENTER_PAGE_SCREEN } from '../inline.js';
import { syncBegin, syncEnd } from '../probe.js';
import { takeQueuedModes } from '../modes.js';
import type { TerminalHarnessPrompter } from '../prompter.js';
import { caretAround, safeRow } from './frame-rows.js';

/** A modal surface, drawn as the whole screen on the ALTERNATE screen: the list from the top row, blank rows below a short one,
 * the composer and status on the last rows. No saved lines exist behind it in any client, and the main screen (the
 * conversation and its live block) is not touched while it is up: opening it saves that screen (`?1049h`), closing it shows
 * it again (see flushInlineFrame). A change of size just draws the page again at the new size; the rows the conversation
 * retires meanwhile are kept (inlineBlock.tail) and written when it closes. Nothing here clears the saved lines. */
export function flushInlinePage(
  this: TerminalHarnessPrompter,
  finished: readonly string[],
  pending: { live: string[]; cursorRow: number; cursorColumn: number; hideCursor: boolean },
  height: number,
): void {
  const limit = Math.max(1, (output.columns || 100) - 1);
  const columns = output.columns || 100;
  const at = pending.live.length - this.chromeRows;
  const footer = pending.live.slice(at);
  const list = this.pickerOverlay.map((row) => safeRow(row, limit));
  const rows = [...list.slice(Math.max(0, list.length + footer.length - height)), ...footer];
  const blank = Math.max(0, height - rows.length);
  rows.splice(rows.length - footer.length, 0, ...Array<string>(blank).fill(''));
  const cursorRow = Math.max(0, Math.min(rows.length - 1, rows.length - footer.length + Math.max(0, pending.cursorRow - at)));
  const opening = !inlineBlock.page;
  if (opening) {
    // The main screen's block, as it stands: put back when the page closes.
    const { rows: blockRows, cursorRow: blockCursor, last, liveRows, pad, top, height: blockHeight, columns: blockColumns } = inlineBlock;
    inlineBlock.main = { rows: blockRows, cursorRow: blockCursor, last, liveRows: [...liveRows], pad, top, height: blockHeight, columns: blockColumns };
    inlineBlock.tail = [];
    inlineBlock.resized = false;
    inlineBlock.wipe = false;
    terminalModes.alternateScreen = true;
  }
  const resized = !opening && (inlineBlock.height !== height || inlineBlock.columns !== columns);
  if (resized) inlineBlock.resized = true;
  const fresh = opening || resized || inlineBlock.clearNext;
  const showCursor = !pending.hideCursor;
  const signature = JSON.stringify([rows, cursorRow, pending.cursorColumn, showCursor]);
  const modes = takeQueuedModes();
  const signals = this.pendingSignals;
  this.pendingSignals = '';
  if (inlineBlock.clearNext) {
    // The conversation was written whole (a new width): `finished` is all of it, and the main screen is cleared and given it
    // when the page closes. Not now: the main screen is not this page's to touch.
    inlineBlock.wipe = true;
    inlineBlock.tail = [...finished];
  } else inlineBlock.tail.push(...finished);
  if (!fresh && !modes && !signals && signature === inlineBlock.last) return;
  const previous = fresh ? [] : inlineBlock.liveRows;
  let text = '';
  let drawnRows = 0;
  for (const [index, row] of rows.entries()) if (previous[index] !== row) { text += `\u001b[${index + 1};1H${row}\u001b[K`; drawnRows += 1; }
  const lead = opening ? ENTER_PAGE_SCREEN : fresh ? CLEAR_SCREEN : '';
  const park = `\u001b[${cursorRow + 1};${Math.max(1, pending.cursorColumn)}H`;
  this.frameLayout = { live: [...rows], tags: [] };
  inlineBlock.clearNext = false;
  inlineBlock.page = true;
  inlineBlock.rows = rows.length;
  inlineBlock.cursorRow = cursorRow;
  inlineBlock.last = signature;
  inlineBlock.liveRows = [...rows];
  inlineBlock.columns = columns;
  inlineBlock.height = height;
  inlineBlock.pad = 0;
  inlineBlock.top = 0;
  inlineBlock.found = undefined;
  inlineBlock.lost = false;
  this.pendingRedraw = undefined;
  // Entering the page screen or clearing it: the caret's state there is not known.
  const caret = caretAround(drawnRows, showCursor, lead ? undefined : this.cursorShown);
  this.lastPark = park;
  this.cursorShown = showCursor;
  const frame = `${syncBegin()}${modes}${signals}${caret.hide}\u001b[?7l${lead}${text}${park}${caret.show}${syncEnd()}`;
  this.frameInFlight = true;
  terminalModes.painted = true;
  logCursorEvent(`inline page: rows=${rows.length} list=${list.length} composer=${cursorRow}`);
  output.write(frame, () => {
    this.frameInFlight = false;
    if (this.pendingLive && this.canPaint('picker')) this.flushFrame();
  });
}
