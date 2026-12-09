/** The two primitives every frame writer shares: what surrounds a frame's rows for the caret, and making one row safe to write. */
import { closeOpenHyperlink } from '../render/hyperlinks.js';
import { sanitizeTerminalText } from '../render/text.js';
import { visibleSlice } from '../render/width.js';
import { asciiMode, foldAscii } from '../glyphs.js';

/** More rows than this in one frame and the caret is hidden for it. */
const BULK_ROWS = 8;

/** What a frame writes around its rows for the caret, the same rule on every screen: it changes state only when it has to --
 * hidden by a clear (so shown again after it), hidden because the frame asks, never shown yet. A frame that draws many rows hides
 * it while it does and shows it after, inside the same synchronized update (a client without synchronized output -- GNU screen,
 * an older tmux -- would otherwise show it hopping down the screen row by row). A few rows -- a streamed line, a keystroke -- leave
 * a visible caret alone: hiding and showing it every frame made it blink under the user's typing. */
export function caretAround(drawnRows: number, showCursor: boolean, visibleBefore: boolean | undefined): { hide: string; show: string } {
  const hide = (!showCursor || drawnRows > BULK_ROWS) && visibleBefore !== false ? '\u001b[?25l' : '';
  const show = showCursor && (visibleBefore !== true || hide !== '') ? '\u001b[?25h' : '';
  return { hide, show };
}

/** A row as the terminal may be given it: only SGR escapes, one line, no hyperlink left open, and
 * never the last column. The one place a row is made safe. */
export function safeRow(row: string, limit: number): string {
  const clean = sanitizeTerminalText(row, { keepSgr: true, singleLine: true });
  return closeOpenHyperlink(visibleSlice(asciiMode() ? foldAscii(clean) : clean, limit));
}
