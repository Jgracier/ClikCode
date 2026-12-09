/** The picker host: how option pickers, the conversation board and slash palettes borrow the prompter's frame. */
import { anchorScreen } from '../probe.js';
import { lifecycle } from '../../runtime/lifecycle-log.js';
import type { PickerOption, PickerSettings } from '../../harness/prompter.js';
import { runOptionPicker, type OptionPickerHost } from '../option-picker.js';
import { runConversationBoard, type BoardResult, type ConversationBoardSettings } from '../conversation-board.js';
import type { TerminalHarnessPrompter } from '../prompter.js';
import { EMPTY_COMPOSER } from './state.js';

/** The list is gone: draw the conversation again, composer included, before the choice is applied.
 * Blanking the screen here left the composer unseen for as long as that took (a provider switch
 * inspects the harness and resolves a model before it renders), and the chat hopped when it returned. */
export function clearInteractiveFrame(this: TerminalHarnessPrompter): void {
  this.pickerOverlay = [];
  this.paintCurrent();
}

/** Provider/model/effort pickers share the same frame and palette layout as
 * slash commands, so the conversation stays visible above them.
 *
 * Type-to-filter: letters, digits and space narrow the list live by
 * substring match against label and detail (title, provider, status), and
 * the arrows move through what is visible -- so a long list (/resume, with
 * every discovered vendor chat) stays findable, and no letter is a key
 * alias that would collide with a filter query. */
export function select<T>(
  this: TerminalHarnessPrompter,
  title: string,
  options: readonly PickerOption<T>[],
  onAction?: (value: T, action: string) => Promise<void>,
  settings?: PickerSettings<T>,
): Promise<T | undefined> {
  lifecycle('window.picker.open', { title: title.slice(0, 80), options: options.length });
  return runOptionPicker<T>(this.pickerHost(), title, options, onAction, settings)
    .finally(() => lifecycle('window.picker.close', { title: title.slice(0, 80) }));
}

export async function board(this: TerminalHarnessPrompter, settings: ConversationBoardSettings): Promise<BoardResult | undefined> {
  lifecycle('window.board.open');
  // The screen changes places in one step: the page is told the new anchor and says how many rows it covers for it BEFORE anything is
  // drawn for the history (drawn at the old cover and again at the new, it was seen at two places, and a surface that was already the
  // history's drew an empty one meanwhile). The chat stays as it was until then.
  const forward = anchorScreen(this.screen, true);
  if (forward) await forward;
  this.surface = 'history';
  // Held since the turn was left (leaveTurn): the board's first frame replaces the chat.
  this.dropPaintHold('leave');
  try {
    return await runConversationBoard(this.pickerHost(), settings);
  } finally {
    // And back: the conversation is drawn only once the page has answered for the bottom anchor. The surface reset is
    // unconditional (inner finally): a throw from the board or from the wait must not leave the history as the surface.
    try {
      const back = anchorScreen(this.screen, false);
      if (back) await back;
    } finally {
      this.surface = 'conversation';
      lifecycle('window.board.close');
    }
  }
}

export function pickerHost(this: TerminalHarnessPrompter): OptionPickerHost {
  return {
    paint: (composer, pickerOptions, selected, prompt, cursor, palette) =>
      this.paint(composer, pickerOptions, selected, prompt, cursor, palette),
    clearFrame: () => this.clearInteractiveFrame(),
    // The board's frame stays until the next paint replaces it (option-picker.ts keepsFrame).
    keepsFrame: true,
    repair: () => this.repairNext(),
    // A closed picker is not the frame to come back to: resume() and any
    // repaint after it used to draw the finished list again (with the
    // palette's hint under it) before the next frame replaced it.
    setSelecting: (selecting) => {
      this.selecting = selecting;
      if (!selecting) this.drawnComposer = EMPTY_COMPOSER;
    },
    select: (subTitle, subOptions, subAction, subSettings) => this.select(subTitle, subOptions, subAction, subSettings),
  };
}
