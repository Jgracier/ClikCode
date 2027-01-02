/** The footer of a frame: notice, palette, panel, plan, approval, status, composer and rules, fitted under an approval. */
import chalk from 'chalk';
import type { PaletteEntry } from '../../command-palette.js';
import { terminalCellWidth, visibleSlice } from '../../render/width.js';
import type { PickerOption } from '../../../harness/prompter.js';
import { fitFooterForApproval, hasBandBlank } from '../../render/frame-budget.js';
import { paletteRows as paletteBandRows } from '../../render/footer-rows.js';
import type { PaletteLayout } from '../../option-picker.js';
import { composerUsageLabel, paintTitleRule, paintUsageRule } from '../../render/waiting.js';
import type { TerminalHarnessPrompter } from '../../prompter.js';
import type { HarnessSession } from '../../../session/model.js';
import { frameBands } from './bands.js';
import { liveAgentRows, spacedLiveGroup } from '../../render/live-agents.js';
import { waitingSpinnerGlyph } from '../../../harness/protocol/activity-view.js';
import { tagRow } from '../../render/row-tags.js';


type FooterInput = {
  inner: number; rowWidth: number; width: number; prompt: string; options: readonly PickerOption<string>[]; selected: number;
  palette: PaletteLayout | undefined; session: HarnessSession; targetHeight: number;
  bands: ReturnType<typeof frameBands>;
  /** The row drawn directly above the footer (the live chat's last, else the transcript's): a clear row there is the composer's gap already. */
  rowAbove?: string | undefined;
};

/** The footer's rows, where the composer starts in them, and the rows drawn over the chat above it (a notice, an open list).
 * Neither is part of the footer: a footer that grows moves the composer, and the chat with it. */
export function buildFooter(this: TerminalHarnessPrompter, input: FooterInput): { footer: string[]; composerStart: number; pickerRows: string[] } {
  const { inner, rowWidth, width, prompt, options, selected, palette, session, targetHeight, bands, rowAbove } = input;
  const {
    noticeShown, waitingRows, paletteRows: paletteCapacity, indicatorText, approvalRows,
    thoughtRow, signInRows, planRows, panelRows, composerRows,
  } = bands;
  const meta = this.statusText(inner);
  const turn = this.surface === 'conversation' ? this.turn : undefined;
  const footer: string[] = [];
  // The resting composer starts with a clear row, or its rule sits directly
  // on the last line of the answer. While a turn runs the generating band
  // already carries its own blank, budgeted into the height -- adding a
  // second one there would double the gap and push an answer row off.
  // The row count is the same on both sides of a turn's end -- the band's
  // blank and its status line become two blank rows -- so nothing under or
  // above the composer shifts when the status goes.
  // That second row is where the generating status sits while a turn runs, so a download this chat asked for takes it at rest: a
  // spinner and how far along it is, with the composer, the chat's height and every other chat untouched.
  const transfer = this.surface === 'conversation' ? this.transferOf(session.id) : undefined;
  const transferRow = transfer
    ? `  ${chalk.cyan(waitingSpinnerGlyph(this.reducedMotion ? 0 : Math.floor(Date.now() / 160)))} ${chalk.dim(visibleSlice(transfer, Math.max(1, inner - 3)))}`
    : '';
  if (!turn) footer.push('', ...(hasBandBlank(targetHeight) && !approvalRows.length ? [transferRow] : []));
  // A row held back for a status that is not there is only a gap between the last answer and the composer, so at rest with no download
  // there is the one blank row. (The footer is anchored to the bottom, so the composer does not move when the status row goes: the
  // chat above it comes down a row, once, when the turn ends.) Inline-history mode never kept the spare row either.
  if (!turn && !transferRow && footer.length === 2) footer.pop();
  // A finished answer's rows end on a clear row of their own (what separates it from the next message): the composer's clear row on top
  // of it made two between the answer and the prompt. One is the gap.
  if (!turn && rowAbove === '' && footer[0] === '') footer.shift();
  // Rows drawn over the chat, just above the footer: a notice, then an open list.
  const pickerRows: string[] = noticeShown.map((row) => `  ${chalk.yellow(row)}`);
  if (paletteCapacity) {
    if (palette?.title) pickerRows.push(`  ${chalk.bold(visibleSlice(palette.title, Math.max(1, inner)))}`);
    pickerRows.push(...paletteBandRows(options as readonly PaletteEntry[], selected, paletteCapacity, width, {
      ...(palette?.headings ? { headings: true } : {}), ...(palette?.hint ? { hint: palette.hint } : {}), hold: this.paletteWindow,
    }));
  }
  footer.push(...panelRows, ...planRows);
  const aboveApproval = footer.length;
  const midRows = signInRows.length ? ['', ...signInRows] : [];
  footer.push(...approvalRows, ...midRows);
  // The generating band: a blank above the status where the height has the
  // row for it. The status itself is always drawn while a turn runs. The
  // blank row is also where the newest words of the reasoning are drawn, and
  // where the background-terminals count goes when the status line has no room
  // for it: both come and go without the footer changing height.
  const statusText = turn ? this.waitingLine(turn, Math.max(1, inner)) : undefined;
  const indicatorLine = indicatorText !== undefined ? chalk.dim(` · ${indicatorText}`) : undefined;
  const indicatorFits = statusText !== undefined && indicatorLine !== undefined
    && terminalCellWidth(statusText) + terminalCellWidth(indicatorLine) <= Math.max(1, inner);
  const statusRow = statusText !== undefined
    ? `  ${indicatorFits ? `${statusText}${indicatorLine}` : visibleSlice(statusText, Math.max(1, inner))}` : undefined;
  const upper = thoughtRow ?? (!indicatorFits && indicatorText !== undefined ? `  ${chalk.dim(visibleSlice(indicatorText, Math.max(1, inner)))}` : '');
  // Running subagents have one fixed home. Their completed rows enter the
  // transcript; while open they never compete with the streaming answer. They are a group of their
  // own: a blank row sets them off from the answer above, and from the line under them when that line
  // has words (the newest thought, the background-terminals count) -- stacked with no rows between,
  // the answer, the agents, the count and the status ran together as one block. Where the terminal
  // has no room for the blanks the group is drawn without them (spacedLiveGroup).
  const statusBlank = waitingRows >= 2 && turn ? upper : undefined;
  if (this.surface === 'conversation' && (turn || this.backgroundWork?.agents) && !approvalRows.length) {
    // A live agent is drawn here instead of in the transcript, but is still
    // the same expandable call for taps, Ctrl+O and Right's full view.
    for (const entry of this.turn ? this.activityEntries : []) {
      if (entry.event?.agent && entry.event.kind === 'tool-start' && entry.event.id) {
        const id = `call:${entry.event.id}`;
        this.callGroups.set({ id, items: [{ id, entry }], running: true });
      }
    }
    const reserved = (this.turn && waitingRows >= 2 ? 1 : 0) + (this.turn ? 1 : 0)
      + 1 + composerRows.rows.length + 2; // blank, status, usage, composer, title, meta
    const room = targetHeight - footer.length - reserved;
    const underBlank = statusBlank !== undefined && statusBlank !== '';
    const group = liveAgentRows(
      this.turn ? this.activityEntries : [], (id) => this.liveChildren.latest(id), this.reducedMotion ? 0 : this.waitingFrame,
      Math.max(1, inner), Math.max(1, room), this.backgroundWork,
      (id, row) => tagRow(visibleSlice(`${row}${this.groupExpansion.isOpen(`call:${id}`) ? chalk.dim(' · → open') : ''}`, inner), { group: `call:${id}`, item: '' }),
    );
    footer.push(...spacedLiveGroup(group, room, underBlank));
  }
  if (statusBlank !== undefined) footer.push(statusBlank);
  if (statusRow !== undefined) footer.push(statusRow);
  // The chat history is outside any chat: the context gauge is the open chat's, so it is not drawn there (the account's usage is).
  // Usage lives on the upper composer border, mirroring the title on the
  // lower border. A spent window replaces the percentage with the reset
  // itself (`Resets 5:34PM`); a spent balance says `Out Of Credits`.
  const usageRule = paintUsageRule(rowWidth, composerUsageLabel(this.usageLabel, this.usageResetLabel), this.surface === 'history' ? undefined : this.contextGauge);
  footer.push(usageRule);
  let composerStart = footer.length;
  const composerFooter: string[] = [];
  for (const [index, row] of composerRows.rows.entries()) {
    // The caret is drawn in the same foreground as the rules and the text
    // between them, so the whole composer reads as one field: white frame,
    // white prompt, white input.
    composerFooter.push(`  ${index === 0 ? chalk.bold(prompt) : ' '.repeat(terminalCellWidth(prompt))}${row}`);
  }
  footer.push(...composerFooter);
  // The rule below the composer carries the chat's title at its right
  // edge instead of a plain dashed line -- dashes fill from the left up to
  // wherever the title starts, so a longer title just eats more of the
  // rule rather than needing a line of its own. Provider/model/directory
  // (meta) stay on their own separate line below, never sharing space with
  // the title the way they used to.
  // A name cut from the chat's first message is already on screen as that message: the rule says a name only when it adds something.
  // The board's composer starts a NEW conversation, so it carries no title: the last chat's name there read as its draft.
  // A picker names itself above its list, so the chat's name stays on this rule.
  // Clearing it while the list is open rewrites the rule under the composer.
  // The board sets headings and no title: its composer starts a new chat, and
  // the chat that was open is not named there.
  const titleRule = paintTitleRule(rowWidth, palette?.hideChatTitle || (palette?.headings && !palette.title) || session.nameSource === 'message' ? undefined : session.name || undefined);
  footer.push(titleRule);
  // Provider, model, effort and directory are one statement -- what this
  // conversation is running as -- so they read as one line in one colour
  // rather than a bright word followed by a dimmer tail. Cyan is ClikCode's
  // own chrome, the same family as the caret above it.
  const metaRow = `  ${chalk.cyan(meta)}`;
  footer.push(metaRow);
  // A short terminal with an approval up: the rows that are not the prompt
  // go first, so it is never the prompt that is cut off the top.
  if (approvalRows.length && footer.length > targetHeight) {
    const fitted = fitFooterForApproval({
      above: footer.slice(0, aboveApproval), approval: approvalRows, mid: midRows, blank: statusBlank, status: statusRow,
      usageRule, composer: composerFooter, titleRule, meta: metaRow, height: targetHeight,
    });
    footer.splice(0, footer.length, ...fitted.rows);
    composerStart = fitted.composerStart;
  }
  return { footer, composerStart, pickerRows };
}

