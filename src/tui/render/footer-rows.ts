/** Two bands of the composer's footer, as rows: the slash palette (or a
 * picker's list) and the scrollable panel. Pure: what to show and how wide
 * in, rows out; the prompter only places them. */

import chalk from 'chalk';
import { paletteDisplayRows, type PaletteEntry, type PaletteWindow } from '../command-palette.js';
import { terminalCellWidth, visibleSlice } from './width.js';
import { wrapWords } from './wrap.js';
import { keyHintFor } from '../../harness/protocol/wording.js';

/** A ` · `-joined hint cut to `width` by whole parts from the end: a narrow
 * screen shows fewer keys, never half of one. */
export function fitHint(hint: string, width: number): string {
  const parts = hint.split(' · ');
  // A count ("9 total") goes first: it says the least, and a key it kept
  // on screen (esc) was dropped before it.
  const count = parts.findIndex((part) => /^\d+ total$/.test(part));
  if (count >= 0 && parts.length > 1 && terminalCellWidth(parts.join(' · ')) > width) parts.splice(count, 1);
  while (parts.length > 1 && terminalCellWidth(parts.join(' · ')) > width) parts.pop();
  return visibleSlice(parts.join(' · '), Math.max(1, width));
}

/** The palette band, `capacity` rows tall: a rule, the list windowed around
 * the selected row (padded to its height), and the hint under it. `width`
 * is the terminal's. */
export function paletteRows(
  options: readonly PaletteEntry[], selected: number, capacity: number, width: number,
  settings: { headings?: boolean; hint?: string; hold?: PaletteWindow } = {},
): string[] {
  const rows = ['─'.repeat(width - 1)];
  const visibleRows = capacity - 2;
  // A list with sections (the conversation board, /resume) starts at the
  // edge: its rows already carry a pointer and a status column, and the
  // palette's two-cell margin in front of those put titles seven cells in --
  // too far on a phone's 70 columns.
  const margin = settings.headings ? '' : '  ';
  const windowed = paletteDisplayRows(options, selected, visibleRows, settings.hold);
  for (const row of windowed) {
    if ('header' in row) {
      // A picker's sections read as headings, the way Claude Code's session
      // list does; the command palette keeps its quieter rule.
      rows.push(settings.headings
        ? `${margin}${chalk.bold(visibleSlice(row.header, Math.max(1, width - 4)))}`
        : `  ${chalk.dim(visibleSlice(`── ${row.header}`, Math.max(1, width - 4)))}`);
      continue;
    }
    const selectedOption = row.index === selected;
    const available = Math.max(1, width - 2 - margin.length);
    const label = visibleSlice(row.option.label, available);
    const remaining = available - terminalCellWidth(label);
    const detail = row.option.detail && remaining > 3 ? visibleSlice(row.option.detail, remaining - 2) : '';
    rows.push(`${margin}${selectedOption ? chalk.cyan('❯') : ' '} ${selectedOption ? chalk.bold(label) : label}${detail ? `  ${chalk.dim(detail)}` : ''}`);
  }
  for (let index = windowed.length; index < visibleRows; index++) rows.push('');
  const hint = settings.hint ?? [keyHintFor('↑↓', 'select'), keyHintFor('tab', 'complete'), keyHintFor('enter', 'run')].join(' · ');
  rows.push(`${margin}${chalk.dim(fitHint(hint, width - 2 - margin.length))}`);
  return rows;
}

/** An open panel: its title, one page of its body wrapped to `inner`, and a
 * line saying how to scroll and close it. The page fits `budget` rows (two
 * of them the title and that line) and never most of a short screen.
 * `page`, `total` and the clamped `offset` are what its keys scroll by. */
export function panelRows(
  panel: { title: string; lines: readonly string[]; offset: number }, inner: number, budget: number, targetHeight: number,
): { rows: string[]; page: number; total: number; offset: number } {
  // Prose, broken between words; a wrapped row keeps its line's indent.
  const wrap = (line: string): string[] => {
    const indent = /^\s*/.exec(line)![0];
    return wrapWords(line.slice(indent.length), Math.max(1, inner - indent.length)).map((row) => `${indent}${row}`);
  };
  const wrapped = panel.lines.flatMap((line) => (terminalCellWidth(line) <= inner ? [line] : wrap(line)));
  const page = Math.max(1, Math.min(wrapped.length, budget - 2, Math.max(3, targetHeight - 10)));
  const offset = Math.max(0, Math.min(panel.offset, wrapped.length - page));
  const position = wrapped.length > page ? `${offset + 1}-${offset + page} of ${wrapped.length} · ${keyHintFor('↑↓', 'scroll')} · ` : '';
  return {
    rows: [
      `  ${chalk.bold(visibleSlice(panel.title, inner))}`,
      ...wrapped.slice(offset, offset + page).map((line) => `  ${line}`),
      `  ${chalk.dim(fitHint(`${position}${keyHintFor('esc', 'close')}`, inner))}`,
    ],
    page, total: wrapped.length, offset,
  };
}
