/** Terminal mode bookkeeping with no dependencies, so the process-level crash
 * handlers can import it without loading the whole terminal UI.
 *
 * Every mode the UI switches on is recorded here at the moment it is switched
 * on. restoreTerminal() undoes exactly those, which is what makes it safe to
 * call from anywhere, any number of times, including when no UI ever started. */

import { writeSync } from 'node:fs';
import { stdin as input, stdout as output } from 'node:process';
import { lifecycle } from '../runtime/lifecycle-log.js';
import { kittyKeyboardSafe } from './keys.js';
import { CLEAR_SCREEN, CLEAR_SCREEN_AND_SCROLLBACK, inlineBlock, inlineHistoryMode, LEAVE_PAGE_SCREEN, restoreMainBlock, swallowsAlternateScreen } from './inline.js';
import { FOCUS_REPORTING_OFF, POP_TITLE, PUSH_TITLE, progressSequence } from './terminal-signals.js';
import { voicePresence } from './voice-reply.js';

/** An in-place build reload inherits the current terminal screen and title. */
export const REEXEC_TERMINAL_ENV = 'CLIKCODE_KEEP_TERMINAL_ON_REEXEC';

/** Which screen model the predecessor drew with, carried across the exec: `inline` (the conversation printed into the normal screen's
 * scrollback) or `alt` (a full-screen UI on the alternate screen). `1` is what builds from before this value existed send, whichever
 * model they used, so it means UNKNOWN: an old inline process exec'ing into a full-screen build sends the same `1` as an old
 * full-screen one. */
type ReexecScreen = 'inline' | 'alt' | '1';

/** The value this process hands to the program it execs into. */
export function reexecHandover(env: NodeJS.ProcessEnv = process.env): 'inline' | 'alt' {
  return inlineHistoryMode(env) ? 'inline' : 'alt';
}

/** Reads the handover (undefined: a fresh start, or a value nobody sends). */
export function parseReexecHandover(value: string | undefined): ReexecScreen | undefined {
  return value === 'inline' || value === 'alt' || value === '1' ? value : undefined;
}

/** What a new process writes to make the terminal match its OWN screen model, and whether the predecessor's screen is kept.
 * - fresh start: inline clears screen and saved lines; full-screen takes the alternate screen.
 * - same model: inherited. alt -> alt writes nothing (no clear, no dump); inline -> inline repeats the clear it always does.
 * - inline -> full-screen: the old conversation is in the normal screen's saved lines, so the normal screen and those lines are
 *   erased BEFORE the alternate screen is taken; otherwise it stays above the new window.
 * - unknown (`1`) -> full-screen: the terminal may be on either screen. The erase goes first and the alternate screen is taken after
 *   it: on the normal screen that wipes the stale transcript; on the alternate screen it only clears that screen.
 * - alt or unknown -> inline: the alternate screen is left first, then the inline clear. */
export function reconcileScreen(handover: ReexecScreen | undefined, inline: boolean, rows: number): { write: string; inherited: boolean } {
  const inlineStart = `${CLEAR_SCREEN_AND_SCROLLBACK}\u001b[${Math.max(1, rows)};1H`;
  if (inline) return { write: `${handover === 'alt' || handover === '1' ? '\u001b[?1049l' : ''}${inlineStart}`, inherited: handover !== undefined };
  if (handover === undefined) return { write: enterAlternateScreenSequence(), inherited: false };
  if (handover === 'alt') return { write: '', inherited: true };
  return { write: `${CLEAR_SCREEN_AND_SCROLLBACK}${enterAlternateScreenSequence()}`, inherited: true };
}

/** The height every layout assumes while a pty reports none (early SSH, mid-resize). */
export const DEFAULT_SCREEN_ROWS = 30;
/** The rows the terminal announced (DEFAULT_SCREEN_ROWS while it reports none), never fewer than `min`. */
export const announcedRows = (min: number): number => Math.max(min, output.rows || DEFAULT_SCREEN_ROWS);

/** Take the alternate screen and clear it. A client that swallows the alternate screen (GNU screen) has none to take: what is on its one
 * screen (the shell's, or the conversation a suspend wrote) is scrolled into the saved lines with line feeds, not erased, and the screen
 * is then cleared the way that never copies it into saved lines (see CLEAR_SCREEN). */
export function enterAlternateScreenSequence(): string {
  if (!swallowsAlternateScreen()) return '\u001b[?1049h\u001b[2J\u001b[H';
  return `\u001b[?1049h${'\r\n'.repeat(announcedRows(1))}${CLEAR_SCREEN}`;
}

/** The conversation, to be written into the NORMAL screen whenever the alternate screen is left for good or for a while (exit, suspend,
 * a crash handler): it is then in the client's scrollback and selectable, and nothing is lost when the program ends. The prompter
 * installs `source`; it returns the text to write (rows, each ending in CRLF) and records that it was written, so a second call
 * (a suspend, then the exit) writes only what is new. `suppressed` is for a hand-over to a copy of this program that will write
 * the whole conversation itself when it ends. */
export const historyDump: { source: (() => string) | undefined; suppressed: boolean } = { source: undefined, suppressed: false };

/** What to write after the alternate screen is left. A client that swallowed the alternate screen still shows what was drawn on it, so
 * that is erased first. Empty when there is nothing to write (a hand-over that suppressed it, an empty conversation, inline mode: the
 * conversation is in the scrollback already). */
export function historyDumpSequence(): string {
  if (historyDump.suppressed || !historyDump.source || inlineHistoryMode()) return '';
  let text = '';
  try { text = historyDump.source(); } catch { /* fail-open-ok: a dump that cannot be built must not stop the terminal being given back */ }
  const wipe = swallowsAlternateScreen() ? `${CLEAR_SCREEN}` : '';
  return text || wipe ? `${wipe}${text}` : '';
}

/** The most one write of the dump carries. A conversation of up to 20000 rows is a couple of megabytes: written whole it would sit in
 * one buffer behind everything else on a slow link, and a terminal that is not reading yet would be handed all of it at once. */
export const HISTORY_DUMP_CHUNK_BYTES = 64 * 1024;

/** `text` cut into writes of about HISTORY_DUMP_CHUNK_BYTES, each ending where a row does (after a line break) so no row is split
 * across two writes. A terminal's stream is written synchronously (the call returns when the terminal has taken the bytes), so
 * one write after another is the backpressure: the writer never runs ahead of the reader. */
export function dumpChunks(text: string): string[] {
  const chunks: string[] = [];
  let at = 0;
  while (at < text.length) {
    let end = Math.min(text.length, at + HISTORY_DUMP_CHUNK_BYTES);
    if (end < text.length) { const row = text.indexOf('\n', end); end = row < 0 ? text.length : row + 1; }
    chunks.push(text.slice(at, end));
    at = end;
  }
  return chunks;
}

export const terminalModes: {
  bracketedPaste: boolean;
  kittyKeyboard: boolean;
  /** Wheel reporting (`CSI ?1000h` + SGR), for reading the transcript back. */
  wheelReporting: boolean;
  /** This UI asked for alternate scroll (`?1007h`) and owes the shell its reset. */
  alternateScroll: boolean;
  /** The UI is drawing on the alternate screen and owes the shell its own back. */
  alternateScreen: boolean;
  rawMode: boolean;
  /** A frame hid the cursor / disabled autowrap / opened a synchronized update. */
  painted: boolean;
  /** A terminal UI took this terminal, so it owes the shell a full restore --
   * every mouse mode and the state a client latches, not only what a flag here
   * happened to record. A process that never drew writes nothing. */
  uiStarted: boolean;
  /** The shell's title was pushed and this UI has been setting its own. */
  titlePushed: boolean;
  /** The tab shows a progress indicator this UI started. */
  progress: boolean;
} = {
  bracketedPaste: false, kittyKeyboard: false, wheelReporting: false, alternateScroll: false, alternateScreen: false, rawMode: false, painted: false, uiStarted: false,
  titlePushed: false, progress: false,
};

/** Take the alternate screen if this UI is not on it already. */
export function enterAlternateScreen(): void {
  if (terminalModes.alternateScreen || inlineHistoryMode()) return;
  output.write(enterAlternateScreenSequence());
  terminalModes.alternateScreen = true;
}

/** An open page (inline mode draws one on the alternate screen) is closed before the terminal goes to someone else or is
 * erased: the main screen's block state comes back, so what is erased next is the block and not the page. What to write. */
export function leavePage(): string {
  if (!inlineBlock.page) return '';
  restoreMainBlock();
  inlineBlock.tail = [];
  inlineBlock.resized = false;
  inlineBlock.wipe = false;
  terminalModes.alternateScreen = false;
  return LEAVE_PAGE_SCREEN;
}

/** Save the shell's title, once per taking of the terminal; whether this call
 * was the one that saved it. */
export function pushShellTitle(): boolean {
  if (!output.isTTY || terminalModes.titlePushed) return false;
  output.write(PUSH_TITLE);
  terminalModes.titlePushed = true;
  return true;
}

/** The terminal handed back on a normal close: the read modes off, the
 * alternate screen left, the title and progress given back. */
export function giveBackTerminal(readModesOff: string): void {
  const dump = historyDumpSequence();
  output.write(`${readModesOff}` + terminalTeardown(terminalModes.alternateScreen) + signalsTeardown());
  for (const chunk of dumpChunks(dump)) output.write(chunk);
  terminalModes.alternateScreen = false;
  terminalModes.painted = false;
}

/** The title and progress indicator handed back: progress cleared, the
 * shell's title popped. Only what was set; the record is cleared, so a
 * second call writes nothing. Focus reporting goes off in terminalTeardown
 * with the other read modes. */
export function signalsTeardown(): string {
  const sequence = `${terminalModes.progress ? progressSequence(false) : ''}${terminalModes.titlePushed ? POP_TITLE : ''}`;
  terminalModes.progress = false;
  terminalModes.titlePushed = false;
  return sequence;
}

/** The main screen's state, cleared before this program takes the alternate
 * one -- because the previous session may never have got the chance.
 *
 * A teardown is written into the terminal on the way out, and on a phone the
 * usual way a session ends is the client hanging up first: the connection is
 * already gone, the pty is dead, and every byte of that teardown goes nowhere.
 * Measured exactly so -- ClikCode exits cleanly and the next run is fine, but
 * close the session from the client and the next run is broken again.
 *
 * So the same state is cleared on the way IN, where the terminal is
 * demonstrably alive. Whatever the last program left set, mouse reporting
 * included, is undone before this one asks for anything. Clearing a mode that
 * is already clear costs nothing. */
export function terminalPrepare(): string {
  // The kitty keyboard stack is the terminal's, not the process's: a predecessor that died, or exec'd, left its entry on it. Popped
  // here, where it is known to be alive, and only where the push is understood at all (an unaware terminal may echo the sequence).
  const kitty = kittyKeyboardSafe() ? CLEAR_KITTY_KEYBOARD : '';
  return `${kitty}${MOUSE_MODES_OFF}${READ_MODES_OFF}${LATCHED_OFF}`;
}

/** Pop up to 99 kitty keyboard flag entries: an empty stack stays empty. */
const CLEAR_KITTY_KEYBOARD = '\x1b[<99u';

/** Every mouse mode a client may hold, off -- `?1016` too, which this never
 * sets but whatever ran before may have. */
export const MOUSE_MODES_OFF = '\x1b[?1006l\x1b[?1016l\x1b[?1003l\x1b[?1002l\x1b[?1000l';
/** Bracketed paste, theme and focus reports, off. */
const READ_MODES_OFF = `\x1b[?2004l\x1b[?2031l${FOCUS_REPORTING_OFF}`;
/** State a client latches: modifyOtherKeys, the charset, the scroll region. */
const LATCHED_OFF = '\x1b[>4m\x1b(B\x0f\x1b7\x1b[r\x1b8';

/** Everything a client may hold, cleared on BOTH screens.
 *
 * Transcribed from Claude Code's exit, and the order is the point: it clears
 * the mouse modes on the alternate screen, leaves it, then clears them again
 * on the main screen. Emulators commonly keep DEC private modes per screen
 * buffer, so clearing only the alternate screen leaves the main screen dirty --
 * and the next session's `?1049h` inherits it.
 *
 * `?1016` and modifyOtherKeys are cleared although this never sets them, for
 * the same reason Claude Code does: whatever ran before may have. */
export function terminalTeardown(leavingAlternateScreen: boolean): string {
  // Alternate scroll is reset where this UI set it (both screens, like the rest): left on, a shell's `less` and `vim` keep turning a
  // wheel notch into arrow keys after this program is gone.
  const scroll = terminalModes.alternateScroll ? '\x1b[?1007l' : '';
  terminalModes.alternateScroll = false;
  // Once per screen the program was on: the alternate one (only when it is being left) and then the main one. Not leaving the
  // alternate screen, there is only the one, and writing the group twice said nothing the first did not.
  const modesOff = `${MOUSE_MODES_OFF}${READ_MODES_OFF}${scroll}`;
  return `${leavingAlternateScreen ? `${modesOff}\x1b[?1049l` : ''}${modesOff}${LATCHED_OFF}\x1b[?7h\x1b[?25h`;
}

/** Leave the terminal the way a shell expects it: synchronized update closed,
 * kitty keyboard flags popped, bracketed paste off, autowrap on, cursor shown,
 * cooked mode. Idempotent, and never throws -- it runs inside crash handlers. */
export function restoreTerminal(options: { sync?: boolean } = {}): void {
  try {
    // Nothing was ever switched on, so there is nothing to put back -- and a
    // process that never drew must not write escape sequences into a shell it
    // was only ever piped through. This is also what keeps repeat calls silent.
    const touched = terminalModes.uiStarted || terminalModes.painted || terminalModes.kittyKeyboard
      || terminalModes.bracketedPaste || terminalModes.wheelReporting || terminalModes.alternateScroll
      || terminalModes.alternateScreen || terminalModes.rawMode || terminalModes.titlePushed || terminalModes.progress;
    if (!touched) {
      if (input.isRaw && input.isTTY && typeof input.setRawMode === 'function') input.setRawMode(false);
      return;
    }
    let sequence = '';
    if (terminalModes.painted) sequence += '\x1b[?2026l';
    if (terminalModes.kittyKeyboard) sequence += '\x1b[<u';
    // Unconditional from here, and deliberately more than was switched on.
    //
    // This used to undo only what it had recorded, and it recorded wheel
    // reporting as a single flag while switching on four modes -- so a session
    // that ended by kill, crash or dropped connection left `?1002h` and
    // `?1003h` set in the client. The next session then opened into a terminal
    // that still believed the last application owned the mouse.
    //
    // What is cleared, and in which order on which screen, is Claude Code's
    // own exit (see terminalTeardown). Clearing only the alternate screen was
    // the self-perpetuating failure actually observed: ClikCode stopped
    // scrolling with the keyboard hidden and stayed broken across restarts,
    // and running Claude Code once -- which cleans the main screen -- fixed
    // the next ClikCode. Measured three times.
    const leavingAlternate = terminalModes.alternateScreen;
    sequence += terminalTeardown(leavingAlternate);
    if (terminalModes.uiStarted) sequence += voicePresence(false);
    sequence += signalsTeardown();
    const dump = leavingAlternate ? historyDumpSequence() : '';
    const wasRaw = terminalModes.rawMode;
    terminalModes.uiStarted = false;
    terminalModes.painted = false;
    terminalModes.kittyKeyboard = false;
    terminalModes.bracketedPaste = false;
    terminalModes.wheelReporting = false;
    terminalModes.alternateScreen = false;
    terminalModes.rawMode = false;
    if (sequence && output.isTTY) {
      // From a signal handler the process dies immediately after this, and a
      // queued stream write is simply lost -- measured, a SIGTERM produced no
      // teardown at all. writeSync goes straight to the descriptor. Everywhere
      // else the stream is used, because that is what the rest of the UI (and
      // the test terminal) writes through.
      if (options.sync) writeAllSync(output.fd, sequence);
      else output.write(sequence);
      // The conversation, after the screen is given back, in writes of its own (see dumpChunks).
      for (const chunk of dumpChunks(dump)) {
        if (options.sync) writeAllSync(output.fd, chunk);
        else output.write(chunk);
      }
    }
    // `isRaw` covers reads (pickers) that entered raw mode without recording it.
    if ((wasRaw || input.isRaw) && input.isTTY && typeof input.setRawMode === 'function') input.setRawMode(false);
  } catch {
    // fail-open-ok: a closed or broken TTY cannot be restored, and a crash handler must still report the crash.
  }
}

/** The most times one teardown write is retried when a non-blocking descriptor is full (EAGAIN). */
const WRITE_RETRIES = 200;

/**
 * Every byte of `text`, straight to the descriptor. `writeSync` may write part of it (a full pty buffer) or refuse with EAGAIN (a
 * non-blocking one), and from a signal handler the stream is not an option -- a queued write there is lost -- so the rest is written
 * again, from where it stopped, until it is all out or the descriptor is gone (EPIPE, EIO: nothing left to restore, counted not thrown).
 * Returns whether all of it was written.
 */
export function writeAllSync(fd: number, text: string, write: (fd: number, data: Buffer, offset: number) => number = (f, d, o) => writeSync(f, d, o)): boolean {
  const data = Buffer.from(text);
  let offset = 0;
  let retries = 0;
  while (offset < data.length) {
    try {
      offset += write(fd, data, offset);
      retries = 0;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'EAGAIN' && retries++ < WRITE_RETRIES) continue;
      lifecycle('terminal.restore.write-failed', { code: String((error as NodeJS.ErrnoException)?.code ?? 'unknown'), written: offset, of: data.length });
      return false;
    }
  }
  return true;
}

/** The signals that end an SSH session, wired to put the terminal back.
 *
 * `process.on('exit')` alone is not enough: a default-handled SIGTERM or
 * SIGHUP kills the process without ever running it, so a session ended by
 * closing the client, dropping the connection, or `kill` left every mode it
 * had switched on still set -- measured: a SIGTERM produced no teardown
 * whatsoever, not one sequence. The next session then opened into a terminal
 * that still believed the last application owned the mouse, and a swipe with
 * the keyboard hidden reached nothing.
 *
 * Registered once, and re-raised after restoring so the process still dies of
 * the signal it was sent rather than silently swallowing it. */
const RESTORE_SIGNALS = ['SIGHUP', 'SIGTERM', 'SIGQUIT'] as const;
let restoreSignalsInstalled = false;
export function installTerminalRestoreSignals(): void {
  if (restoreSignalsInstalled) return;
  restoreSignalsInstalled = true;
  for (const signal of RESTORE_SIGNALS) {
    process.on(signal, () => {
      restoreTerminal({ sync: true });
      process.removeAllListeners(signal);
      process.kill(process.pid, signal);
    });
  }
}
