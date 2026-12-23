/** The ONE slash-command registry for ClikCode.
 *
 * The palette, the human /help panel, the JSON `controls`, and both dispatchers
 * (the interactive loop and the headless `aiSessionCommand`) are all generated
 * from SLASH_COMMANDS, so they cannot drift apart. Pure: no I/O, no state, no
 * harness names -- availability is decided from catalog fields only. */
import type { AiLocalHarnessDefinition } from '../../harness/definition.js';
import type { HarnessSession } from '../../session/model.js';

import { SLASH_COMMANDS, type SlashCommandEntry, type SlashGroup } from './command-table.js';
export { SLASH_COMMANDS, SLASH_HANDLER_KEYS, TERMINAL_ONLY_COMMANDS, type SlashAvailability, type SlashHandlerKey } from './command-table.js';

const SLASH_GROUP_ORDER: readonly SlashGroup[] = [
  'Common', 'Conversation', 'Workspace', 'Provider', 'Settings', 'Sessions', 'Info', 'Tools', 'Custom', 'Switch harness',
];

/** A palette section: ClikCode's own groups, or the commands of the harness
 * the chat is on, under that harness's name ("Claude Code commands"). */
type PaletteGroup = SlashGroup | `${string} commands`;

/** The section the harness's own commands are listed under. */
export function harnessCommandGroup(harness: Pick<AiLocalHarnessDefinition, 'displayName'> | undefined): `${string} commands` {
  return `${harness?.displayName ?? 'Harness'} commands`;
}

/** Where a section sits: ClikCode's groups in their order, the harness's own
 * commands after the user's custom ones and before the harness switches. */
function groupRank(group: PaletteGroup): number {
  const index = SLASH_GROUP_ORDER.indexOf(group as SlashGroup);
  return index >= 0 ? index : SLASH_GROUP_ORDER.indexOf('Custom') + 0.5;
}

/** The commands worth reaching without scrolling, always in this order:
 * resume a conversation; choose a provider, an account on it, its model;
 * hosted models and the machine the chat runs on; then the ones used
 * mid-conversation most -- starting over, changing what needs approval --
 * and the settings, sessions, status and help screens. Fixed, not ranked by
 * use: a list that reorders itself moves the row the user's hand already
 * knows. A pinned command the session cannot run is not pinned (it stays in
 * its own group, marked unavailable).
 *
 * The terminal's palette leaves /resume out (BOARD_OWNS: ← on an empty
 * prompt is the conversation board, and typed /resume opens it too), so
 * there Common starts at provider; the editor's palette keeps it first.
 *
 * Palette only. `/help` keeps its own grouping, because a reference reads
 * better by topic than by frequency. The palette draws a header whenever the
 * group changes, so these carry one shared group (Common) rather than their
 * real ones: otherwise the top of the list flips between headers and prints
 * "Settings" twice. */
export const SLASH_PALETTE_PINNED: readonly string[] = [
  'resume', 'provider', 'account', 'model', 'hosted', 'effort', 'machine', 'new', 'role', 'permissions', 'settings', 'sessions', 'status', 'help',
];

const BY_NAME: ReadonlyMap<string, SlashCommandEntry> = new Map(
  SLASH_COMMANDS.flatMap((item) => [[item.name, item] as const, ...item.aliases.map((alias) => [alias, item] as const)]),
);

export function resolveSlashCommand(head: string): SlashCommandEntry | undefined {
  return BY_NAME.get(head.toLowerCase());
}

interface ParsedSlashInput { head: string; args: string; words: string[] }

/** `head + args`, uniformly: `/model gpt-5` and `/model` reach the same handler. */
export function parseSlashInput(line: string): ParsedSlashInput | undefined {
  const match = /^\/([^\s/][^\s]*)(?:\s+([\s\S]*))?$/.exec(line.trim());
  if (!match) return undefined;
  const args = (match[2] ?? '').trim();
  return { head: match[1]!.toLowerCase(), args, words: args ? args.split(/\s+/) : [] };
}

interface SlashPaletteEntry { label: string; value: string; detail: string; argHint?: string; group: PaletteGroup }
export interface SlashExtras {
  /** Vendor managers the harness declares (mcp, skills, …). */
  managers?: ReadonlyArray<{ name: string; label: string }>;
  /** Commands the ACP agent advertised for this session. */
  native?: ReadonlyArray<{ name: string; description?: string; hint?: string }>;
  custom?: ReadonlyArray<{ name: string; description?: string; argumentHint?: string }>;
  harnesses?: ReadonlyArray<{ command: string; displayName: string }>;
  /** Registry commands this surface does not offer: listed nowhere, and the
   * surface answers them itself when typed. */
  omit?: ReadonlySet<string>;
}

/** Every listable row. Unavailable commands stay listed with their reason so
 * the user learns why, instead of a command silently disappearing. `vendor`
 * adds the surfaces the terminal harness itself owns: its manager commands and
 * whatever an ACP agent advertised. ClikCode's own `/<harness>` switch rows
 * are not vendor commands and always come last. */
function slashRows(
  session: HarnessSession | undefined, harness: AiLocalHarnessDefinition | undefined,
  extras: SlashExtras, vendor: boolean,
): SlashPaletteEntry[] {
  const rows: SlashPaletteEntry[] = SLASH_COMMANDS.filter((item) => !extras.omit?.has(item.name)).map((item) => {
    const state = item.availability(session, harness, undefined, extras.native?.map((command) => command.name));
    return {
      label: `/${item.name}`, value: `/${item.name}`, group: item.group,
      detail: state.available ? item.description : `unavailable · ${state.reason ?? item.description}`,
      ...(item.argHint ? { argHint: item.argHint } : {}),
    };
  });
  const taken = new Set(BY_NAME.keys());
  const push = (row: SlashPaletteEntry): void => {
    const name = row.value.slice(1).toLowerCase();
    if (taken.has(name)) return;
    taken.add(name);
    rows.push(row);
  };
  if (vendor) {
    const group = harnessCommandGroup(harness);
    for (const manager of extras.managers ?? []) push({ label: `/${manager.name}`, value: `/${manager.name}`, detail: manager.label, group });
    for (const item of extras.native ?? []) {
      push({ label: `/${item.name}`, value: `/${item.name}`, detail: item.description ?? 'harness command', group, ...(item.hint ? { argHint: item.hint } : {}) });
    }
  }
  for (const item of extras.custom ?? []) {
    push({ label: `/${item.name}`, value: `/${item.name}`, detail: item.description ?? 'custom command', group: 'Custom', ...(item.argumentHint ? { argHint: item.argumentHint } : {}) });
  }
  for (const item of extras.harnesses ?? []) {
    push({ label: `/${item.command}`, value: `/${item.command}`, detail: `switch to ${item.displayName}`, argHint: '[request]', group: 'Switch harness' });
  }
  const rank = (row: SlashPaletteEntry): number => groupRank(row.group);
  return rows.map((row, index) => ({ row, index })).sort((a, b) => rank(a.row) - rank(b.row) || a.index - b.index).map(({ row }) => row);
}

/** Palette rows: ClikCode's OWN commands -- the registry, the user's custom
 * templates, and the `/<harness>` switch rows (ClikCode's own handoff
 * feature, merely named after each CLI). What the VENDOR owns stays out: its
 * manager surfaces (/mcp, /plugins, …) and the commands an ACP agent
 * advertises. A palette that mixes both reads as one flat namespace, so a
 * vendor-owned name looks like a ClikCode command and a ClikCode name
 * silently shadows the vendor's. Those still run when typed (routeSlashInput
 * is unchanged) and `/help` lists them. */
export function slashPalette(
  session: HarnessSession | undefined, harness: AiLocalHarnessDefinition | undefined, extras: SlashExtras = {},
): SlashPaletteEntry[] {
  // ClikCode's own commands only. The `/<harness>` switch rows are ClikCode's
  // feature, but there are two dozen of them and every one is named after a
  // terminal CLI, so the palette read as the terminal's own command list
  // pasted underneath ClikCode's. They still run when typed, and /help still
  // documents them as `/<harness> [request]`.
  // The harness's own commands come too, in a section under its name, after
  // ClikCode's: in a Claude Code chat, Claude Code's commands are there.
  const rows = slashRows(session, harness, extras, true).filter((row) => row.group !== 'Switch harness');
  // A pinned command this session cannot run stays in its own group, marked
  // unavailable; pinning never puts a row at the top that errors when chosen.
  const pinned = SLASH_PALETTE_PINNED
    .map((name) => rows.find((row) => row.value === `/${name}`))
    .filter((row): row is SlashPaletteEntry => row !== undefined && !row.detail.startsWith('unavailable · '))
    .map((row) => ({ ...row, group: 'Common' as const }));
  const pinnedValues = new Set(pinned.map((row) => row.value));
  return [...pinned, ...rows.filter((row) => !pinnedValues.has(row.value))];
}

/** `[usage, description]` rows per group, for the human /help panel. */
function slashHelpSections(
  session: HarnessSession | undefined, harness: AiLocalHarnessDefinition | undefined, extras: SlashExtras = {},
): Array<{ group: PaletteGroup; rows: Array<[string, string]> }> {
  const sections = new Map<PaletteGroup, Array<[string, string]>>();
  for (const row of slashRows(session, harness, extras, true)) {
    if (row.group === 'Switch harness') continue;
    const aliases = resolveSlashCommand(row.value.slice(1))?.aliases ?? [];
    sections.set(row.group, [...(sections.get(row.group) ?? []), [row.label, `${row.detail}${aliases.length ? ` (also /${aliases.join(', /')})` : ''}`]]);
  }
  const result: Array<{ group: PaletteGroup; rows: Array<[string, string]> }> = [...sections.keys()].sort((left, right) => groupRank(left) - groupRank(right))
    .map((group) => ({ group, rows: sections.get(group)! }));
  result.push({ group: 'Switch harness', rows: [
    ['/<harness>', 'hand off to another provider and optionally send a first request'],
    ['//<text>', 'send a slash command to the harness itself, verbatim'],
    ['!<command>', 'run a shell command on this machine and carry its output into the next request'],
  ] });
  return result;
}

export function slashHelpText(
  session: HarnessSession | undefined, harness: AiLocalHarnessDefinition | undefined, extras: SlashExtras = {},
): string {
  return slashHelpSections(session, harness, extras).map(({ group, rows }) => {
    const width = Math.min(34, Math.max(...rows.map(([usage]) => usage.length)) + 2);
    return `${group}\n${rows.map(([usage, description]) => `  ${usage.padEnd(width)}${description}`).join('\n')}`;
  }).join('\n\n');
}

/** The terminal's keys, listed once in /help instead of as hints on every row. */
export function terminalKeysHelp(): string {
  const rows: Array<[string, string]> = [
    ['esc', 'stop the running turn; or take back a waiting message, or cancel a sign-in'],
    ['enter', 'send; while a turn runs the message waits for the next turn'],
    ['enter again', 'with nothing typed, send the waiting message into the running turn'],
    ['ctrl+c twice', 'exit'],
    ['up / ctrl+b', 'read earlier messages; down / ctrl+f read later ones'],
    ['tab', 'complete a command'],
  ];
  return `Keys\n${rows.map(([key, what]) => `  ${key.padEnd(14)}${what}`).join('\n')}`;
}

/** Machine-readable command list for `--json` consumers. */
export function slashControls(): Array<{ command: string; aliases: string[]; argHint?: string; description: string; group: SlashGroup }> {
  return [
    ...SLASH_COMMANDS.map((item) => ({
      command: `/${item.name}`, aliases: item.aliases.map((alias) => `/${alias}`), description: item.description, group: item.group,
      ...(item.argHint ? { argHint: item.argHint } : {}),
    })),
    { command: '/<harness>', aliases: [], argHint: '[request]', description: 'hand off to another provider and optionally send a first request', group: 'Switch harness' as const },
    { command: '//<text>', aliases: [], description: 'send a slash command to the harness itself, verbatim', group: 'Conversation' as const },
    { command: '!<command>', aliases: [], description: 'run a shell command and carry its output into the next request', group: 'Conversation' as const },
  ];
}

function editDistance(left: string, right: string): number {
  const previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let row = 1; row <= left.length; row += 1) {
    let diagonal = previous[0]!;
    previous[0] = row;
    for (let column = 1; column <= right.length; column += 1) {
      const above = previous[column]!;
      previous[column] = Math.min(above + 1, previous[column - 1]! + 1, diagonal + (left[row - 1] === right[column - 1] ? 0 : 1));
      diagonal = above;
    }
  }
  return previous[right.length]!;
}

export function suggestSlashCommand(head: string, candidates: Iterable<string>): string | undefined {
  let best: { name: string; distance: number } | undefined;
  for (const name of candidates) {
    const distance = name.startsWith(head) || head.startsWith(name) ? 1 : editDistance(head, name);
    if (!best || distance < best.distance) best = { name, distance };
  }
  return best && best.distance <= Math.max(2, Math.floor(head.length / 3)) ? best.name : undefined;
}

export interface SlashRouteContext {
  harness?: AiLocalHarnessDefinition;
  /** Catalog commands that can be switched to with `/<harness>`. */
  harnessCommands?: readonly string[];
  managerNames?: readonly string[];
  /** ACP `available_commands` captured for this session. */
  nativeCommands?: readonly string[];
  customCommands?: readonly string[];
  /** Whether the first whitespace-delimited token names an existing path. */
  pathExists?: (path: string) => boolean;
}

export type SlashRoute =
  | { kind: 'prompt'; prompt: string }
  | { kind: 'command'; entry: SlashCommandEntry; head: string; args: string; words: string[] }
  | { kind: 'harness'; command: string; args: string }
  | { kind: 'manager'; name: string; args: string }
  | { kind: 'custom'; name: string; args: string }
  /** Forwarded to the active harness verbatim, as the prompt. */
  | { kind: 'native'; prompt: string; why: 'explicit' | 'passthrough' | 'advertised' }
  | { kind: 'unknown'; head: string; suggestion?: string };

/** Whether this route can be applied to a session while a turn is streaming.
 * Only the argument form: without one, `/model` is a picker and a picker
 * needs the screen the answer is being written on. */
export function slashRouteAppliesDuringTurn(route: SlashRoute, session?: HarnessSession): boolean {
  // `/model <id>` on ClikCode Local is not a state write: it loads a model,
  // which needs the waiting line the answer is using, and moving the lease
  // mid-turn could stop the server the running turn is talking to.
  if (route.kind === 'command' && route.entry.name === 'model' && session?.route === 'clikcode-local') return false;
  // `/codex` (and every other harness name) is the provider switch. It
  // records the destination now; the next model call moves. `/provider`
  // with no name is the picker, and a picker needs the screen the answer is on.
  if (route.kind === 'harness') return true;
  return route.kind === 'command' && route.entry.duringTurn === 'apply' && route.args.trim().length > 0;
}

/** Decide what one submitted line means. Precedence:
 *   1. not a slash line, or an existing filesystem path  -> prompt
 *   2. `//text`                                           -> native, verbatim `/text`
 *   3. registry command (incl. `/native <text>`)          -> command
 *   4. vendor manager, custom command, `/<harness>`       -> their own routes
 *   5. advertised by the ACP agent, or the harness declares
 *      `nativeSlashPassthrough`                           -> native, verbatim
 *   6. otherwise unknown, with a did-you-mean suggestion. */
export function routeSlashInput(line: string, context: SlashRouteContext = {}): SlashRoute {
  const text = line.trim();
  if (!text.startsWith('/')) return { kind: 'prompt', prompt: text };
  if (text.startsWith('//')) {
    const literal = text.slice(1).trim();
    return literal.length > 1 ? { kind: 'native', prompt: literal, why: 'explicit' } : { kind: 'prompt', prompt: text };
  }
  const firstToken = text.split(/\s+/, 1)[0]!;
  // `/etc/hosts explain this` is a request about a file, not a command. A
  // single-segment token (`/model`) is only a path when nothing claims it.
  const looksNested = firstToken.indexOf('/', 1) > 0;
  if (looksNested && context.pathExists?.(firstToken)) return { kind: 'prompt', prompt: text };
  const parsed = parseSlashInput(text);
  if (!parsed) return { kind: 'prompt', prompt: text };
  const { head, args, words } = parsed;
  const entryMatch = resolveSlashCommand(head);
  if (entryMatch) return { kind: 'command', entry: entryMatch, head, args, words };
  if (context.managerNames?.includes(head)) return { kind: 'manager', name: head, args };
  if (context.customCommands?.includes(head)) return { kind: 'custom', name: head, args };
  if (context.harnessCommands?.includes(head)) return { kind: 'harness', command: head, args };
  if (context.nativeCommands?.includes(head)) return { kind: 'native', prompt: text, why: 'advertised' };
  if (!looksNested && context.pathExists?.(firstToken)) return { kind: 'prompt', prompt: text };
  if (context.harness?.nativeSlashPassthrough) return { kind: 'native', prompt: text, why: 'passthrough' };
  const suggestion = suggestSlashCommand(head, [
    ...BY_NAME.keys(), ...(context.managerNames ?? []), ...(context.customCommands ?? []), ...(context.harnessCommands ?? []),
  ]);
  return { kind: 'unknown', head, ...(suggestion ? { suggestion } : {}) };
}

export function unknownSlashMessage(route: { head: string; suggestion?: string }): string {
  return `unknown slash command: /${route.head}${route.suggestion ? ` — did you mean /${route.suggestion}?` : ''}. Use //${route.head} to send it to the harness verbatim.`;
}
