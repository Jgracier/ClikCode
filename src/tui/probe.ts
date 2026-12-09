/** What the terminal says it can do, asked once at startup instead of believed from its name.
 *
 * Three questions go out in one write, in this order: DECRQM for synchronized output (`CSI ? 2026 $ p`), XTVERSION
 * (`CSI > 0 q`) and Primary DA (`CSI c`). A terminal answers in the order it was asked and every terminal answers
 * Primary DA, so DA1 is the sentinel: when it comes, everything that is going to be answered has been.
 *
 * The probe never blocks the UI. Nothing waits for it (but the phone's covered-top answer: the first paint is held up to 250 ms for it, prompter.ts); the answers are recorded whenever they arrive (the input
 * decoder hands them to `noteProbeReply`), and `timeoutMs` only bounds how long `probeTerminal` stays pending.
 *
 * FALLBACK, written down: a terminal that never answers is treated as it always was. Unknown means "do what has always
 * been done": frames are wrapped in DEC 2026 (a terminal that does not know the mode ignores it). The only thing that
 * changes is on a positive "no": a terminal that reports 2026 as unrecognised (0) or permanently off (4) is not sent
 * the wrapper.
 *
 * NOT probed, because it cannot be: whether `CSI 3 J` clears the saved lines. No query reports it and the saved
 * lines cannot be read back. Nothing depends on it succeeding: it is used only to drop blank rows a shrinking
 * screen pushed there, and a terminal that ignores it merely keeps them (the matrix's `xterm-no3j` and tmux runs). */

import { stdout as output } from 'node:process';
import { terminalModes, DEFAULT_SCREEN_ROWS } from './restore.js';
import { lifecycle } from '../runtime/lifecycle-log.js';
import { logCursorEvent } from './cursor-log.js';

export const terminalFacts: {
  syncOutput?: boolean;
  /** Rows at the top of the screen the terminal draws its own things over (ClikDeploy's phone page: the status bar, the Dynamic
   * Island, its tabs). The conversation is drawn under them, and its first line comes to rest below them. 0 until it says. */
  coveredTopRows: number;
} = { coveredTopRows: 0 };
/** The terminal's own name (XTVERSION), kept only for the probe's log line. */
let terminalName: string | undefined;

const PROBE_QUERY = '\u001b[?2026$p\u001b[>0q\u001b[c';

/** "How many rows at the top do you cover?" -- a private OSC (7701), asked only of ClikDeploy's phone page, which answers
 * `OSC 7701 ; <rows> ST` and from then on gives this program its whole height, the covered rows included. Asking is the
 * opt-in: a program that never asks is kept clear of those rows by the page, as before. The answer depends on the size of
 * the text, so it is asked again whenever the screen changes size. Any other terminal is not asked. */
const COVERED_TOP_QUERY = '\u001b]7701;?\u001b\\';
const COVERED_TOP_REPLY = /^\u001b\]7701;(\d{1,3})(?:\u0007|\u001b\\)$/;
/** The rows the screen announced, never fewer than five; DEFAULT_SCREEN_ROWS while a pty reports none (early SSH, mid-resize). The
 * one default every layout uses, so the chat, the board and the lists never disagree about how tall the screen is. */
export const screenRows = (): number => Math.max(5, output.rows || DEFAULT_SCREEN_ROWS);
/** The rows of a screen `rows` tall that nothing of the terminal's own is drawn over: where everything but the conversation is
 * laid out (the chat history, a list, a card, the composer's block). Only the conversation itself runs under the covered rows. */
export const uncoveredRows = (rows: number): number => Math.max(5, rows - terminalFacts.coveredTopRows);

export const asksCoveredTop = (env: NodeJS.ProcessEnv = process.env): boolean => env.CLIKDEPLOY_CLIENT === 'mobile';
/** Resolves when the terminal has said how many rows it covers, or after `ms`, whichever is first. */
export function coveredTopKnown(ms = 250): Promise<void> {
  if (!asksCoveredTop()) return Promise.resolve();
  return new Promise((resolve) => {
    const off = onCoveredTopChange(() => { clearTimeout(timer); off(); resolve(); });
    const timer = setTimeout(() => { off(); resolve(); }, ms);
    timer.unref?.();
  });
}

export function askCoveredTop(): void {
  if (!output.isTTY || !terminalModes.rawMode || !asksCoveredTop()) return;
  output.write(COVERED_TOP_QUERY);
  // A page that was reconnected or reset forgot the anchor; the ask is the moment it is said again (only the non-default is).
  if (anchoredTop) output.write(ANCHOR_TOP);
}

/** Which way the screen in front is anchored (a private OSC, 7703, said only to ClikDeploy's phone page). The conversation and the
 * composer are anchored at the bottom: on the phone they ride the keyboard's top edge. A list laid out from the top (the chat history)
 * is anchored at the top: the page must not slide it with the keyboard, or it is drawn down and then redrawn back up. The screen
 * declares this; the page never guesses it. */
const ANCHOR_TOP = '\u001b]7703;top\u001b\\';
const ANCHOR_BOTTOM = '\u001b]7703;bottom\u001b\\';
let anchoredTop = false;
let anchorsPending = 0;
let anchorTimeouts = 0;
/** True from an anchor change being sent until the page has answered (or the wait timed out): the screen is between surfaces. */
export const anchorInFlight = (): boolean => anchorsPending > 0;
/** Resolves when the page has answered for the new anchor (it says how many rows it covers for that screen, at once, in the step it takes the
 * anchor), or after `ms`. The screen is not drawn before that: drawn at the old cover and again at the new, it was seen at two places. A
 * terminal that does not ask, or an anchor that did not change, has nothing to wait for (undefined: carry on in the same step). */
export function anchorScreen(top: boolean, ms = 200): Promise<void> | undefined {
  if (anchoredTop === top) return undefined;
  anchoredTop = top;
  if (!output.isTTY || !terminalModes.rawMode || !asksCoveredTop()) return undefined;
  // While this is set the screen's own redraw-on-cover-change stays out (anchorInFlight): the answer's change listeners run
  // synchronously, before the caller resumes and sets the surface for the new anchor, and a redraw then drew the OLD surface at the
  // NEW cover. The flag is cleared after those listeners have run (noteProbeReply), or when the wait times out.
  anchorsPending++;
  const answered = new Promise<void>((resolve) => {
    const settle = (): void => { clearTimeout(timer); off(); anchorsPending = Math.max(0, anchorsPending - 1); resolve(); };
    const off = onCoverAnswer(settle);
    const timer = setTimeout(() => {
      // Counted, not silent: the page did not answer, so ClikCode's anchor and the page's may disagree until it next answers.
      anchorTimeouts++;
      lifecycle('anchor.timeout', { top, ms, timeouts: anchorTimeouts });
      logCursorEvent(`anchor ${top ? 'top' : 'bottom'}: no answer from the page in ${ms} ms (timeout ${anchorTimeouts})`);
      settle();
    }, ms);
    timer.unref?.();
  });
  output.write(top ? ANCHOR_TOP : ANCHOR_BOTTOM);
  return answered;
}

const MODE_REPORT = /^\u001b\[\?(\d+);(\d)\$y$/;
const PRIMARY_DA = /^\u001b\[\?[0-9;]*c$/;
const waiting = new Set<() => void>();
const coveredTopListeners = new Set<() => void>();
const coverAnswerListeners = new Set<() => void>();
/** Called on every cover answer, changed or not. */
function onCoverAnswer(listener: () => void): () => boolean {
  coverAnswerListeners.add(listener);
  return () => coverAnswerListeners.delete(listener);
}
let coveredTopHeard = false;
/** Called when the terminal says it covers a different number of rows: the view is drawn again for it. */
export function onCoveredTopChange(listener: () => void): () => void {
  coveredTopListeners.add(listener);
  return () => coveredTopListeners.delete(listener);
}

/** Synchronized output markers, empty on a terminal that said it does not know the mode. */
export const syncBegin = (): string => (terminalFacts.syncOutput === false ? '' : '\u001b[?2026h');
export const syncEnd = (): string => (terminalFacts.syncOutput === false ? '' : '\u001b[?2026l');

/** Any key the decoder reads that is an answer to the probe, or to a mode report nobody asked for: recorded and
 * consumed. True when it was one (it is never a keystroke). */
export function noteProbeReply(key: string): boolean {
  const covered = COVERED_TOP_REPLY.exec(key);
  if (covered) {
    const rows = Number(covered[1]);
    if (rows !== terminalFacts.coveredTopRows || !coveredTopHeard) {
      coveredTopHeard = true;
      terminalFacts.coveredTopRows = rows;
      logCursorEvent(`terminal covers the top ${rows} row(s)`);
      for (const changed of [...coveredTopListeners]) changed();
    }
    // After the change listeners: the waiting caller resumes (and clears anchorInFlight) only once they have run.
    for (const answered of [...coverAnswerListeners]) answered();
    return true;
  }
  const mode = MODE_REPORT.exec(key);
  if (mode) {
    if (mode[1] === '2026') terminalFacts.syncOutput = !(mode[2] === '0' || mode[2] === '4');
    return true;
  }
  if (key.startsWith('\u001bP>|')) {
    terminalName = key.slice(4, key.endsWith('\u001b\\') ? -2 : undefined).slice(0, 80);
    return true;
  }
  if (PRIMARY_DA.test(key)) {
    logCursorEvent(`terminal probe: name=${terminalName ?? '?'} sync2026=${terminalFacts.syncOutput ?? 'unknown'}`);
    for (const done of [...waiting]) done();
    return true;
  }
  return false;
}

/** Asks. Resolves when the sentinel arrives or `timeoutMs` passes, whichever is first; never rejects. Only asks a raw
 * terminal (with echo on, the answers would be printed as text). */
export function probeTerminal(timeoutMs = 300): Promise<void> {
  if (!output.isTTY || !terminalModes.rawMode) return Promise.resolve();
  return new Promise((resolve) => {
    const finish = (): void => { clearTimeout(timer); waiting.delete(finish); resolve(); };
    const timer = setTimeout(finish, timeoutMs);
    timer.unref();
    waiting.add(finish);
    output.write(`${asksCoveredTop() ? COVERED_TOP_QUERY : ''}${PROBE_QUERY}`);
  });
}
