/** Makes a page snapshot shorter without losing what can be acted on. A signup or key page is mostly navigation, repeated links
 * and marketing text around one small form, and each extra line costs every call that reads the page. What is cut: a link that
 * repeats another's name and address, the tail of a long text line, and the tail of a long list, menu or table (its form controls
 * and buttons stay, with their refs). Forms and buttons are never what is left out. */
const indentOf = (line: string): number => line.length - line.trimStart().length;

/** Controls and headings: what a page is for. Kept when anything around them is cut. */
export const ACTIONABLE = /^\s*- (?:textbox|searchbox|button|checkbox|radio|combobox|switch|slider|spinbutton|heading|tab|menuitemcheckbox|menuitemradio|option|form|dialog|alert|alertdialog)\b/;
const CONTAINER = /^\s*- (?:list|menu|table|grid|tree|feed|rowgroup|region|article|navigation)\b/;
const LINK = /^(\s*)- link "(.*)" \[ref=[\w]+\]/;
const SECTION_LINES = 30;
const SECTION_KEEP = 12;
const TEXT_MAX = 200;
/** About the length of a "(… 1 more lines of this section left out …)" note. */
const GAP_NOTE_CHARS = 70;

/** The lines of the block that starts at `from` (the line and everything deeper under it). */
const blockEnd = (lines: readonly string[], from: number): number => { let at = from + 1; while (at < lines.length && (lines[at]!.trim() === '' || indentOf(lines[at]!) > indentOf(lines[from]!))) at++; return at; };

/** A link whose name and address a link before it already had does the same thing: left out, counted. An emptied wrapper goes with it. */
export function dedupeLinks(lines: readonly string[]): { lines: string[]; removed: number } {
  const seen = new Set<string>();
  const out: string[] = [];
  let removed = 0;
  for (let at = 0; at < lines.length;) {
    const match = LINK.exec(lines[at]!);
    if (!match) { out.push(lines[at]!); at++; continue; }
    const end = blockEnd(lines, at);
    const url = lines.slice(at + 1, end).find(line => /^\s*- \/url: /.test(line))?.trim();
    const key = url ? `${match[2]}\u0000${url}` : undefined;
    if (key && end - at <= 3 && seen.has(key)) { removed++; at = end; continue; }
    if (key) seen.add(key);
    out.push(...lines.slice(at, end)); at = end;
  }
  // A wrapper (listitem, generic) that held only a removed link is empty now: drop it, and so on upwards.
  if (removed) for (let pass = 0; pass < 6; pass++) {
    const before = out.length;
    for (let at = out.length - 1; at >= 0; at--) {
      const line = out[at]!;
      const next = out[at + 1];
      if (/^\s*- (?:listitem|generic|group)\b[^:]*:$/.test(line) && !/\[active\]/.test(line) && (next === undefined || indentOf(next) <= indentOf(line))) out.splice(at, 1);
    }
    if (out.length === before) break;
  }
  return { lines: out, removed };
}

/** A paragraph or text line over 200 characters ends there, saying how much was cut. */
export function shortenText(lines: readonly string[]): string[] {
  return lines.map(line => {
    const match = /^(\s*- (?:paragraph|text|generic|blockquote|cell|listitem|caption|code|emphasis|strong)\b[^:]*): (.+)$/.exec(line);
    return match && match[2]!.length > TEXT_MAX + 40 ? `${match[1]}: ${match[2]!.slice(0, TEXT_MAX)}… (${match[2]!.length - TEXT_MAX} more characters)` : line;
  });
}

/** A list, menu, table or region over 30 lines keeps its first 12 and every control and heading in it (with the lines they sit under). */
export function capSections(lines: readonly string[]): { lines: string[]; cut: number } {
  const out: string[] = [];
  let cut = 0;
  for (let at = 0; at < lines.length;) {
    const end = CONTAINER.test(lines[at]!) ? blockEnd(lines, at) : at + 1;
    if (end - at <= SECTION_LINES) { out.push(lines[at]!); at++; continue; }
    const keep = new Set<number>();
    for (let i = at; i < at + SECTION_KEEP; i++) keep.add(i);
    for (let i = at + SECTION_KEEP; i < end; i++) {
      if (!ACTIONABLE.test(lines[i]!)) continue;
      keep.add(i);
      for (let up = i - 1, depth = indentOf(lines[i]!); up > at && depth > indentOf(lines[at]!); up--) if (indentOf(lines[up]!) < depth) { keep.add(up); depth = indentOf(lines[up]!); }
    }
    // A note in place of one short line costs more than the line: such a gap is shown.
    for (let i = at + 1; i < end - 1; i++) if (!keep.has(i) && keep.has(i - 1) && keep.has(i + 1) && lines[i]!.trim().length <= GAP_NOTE_CHARS) keep.add(i);
    let skipped = 0;
    for (let i = at; i < end; i++) {
      if (keep.has(i)) { if (skipped) { out.push(`${' '.repeat(indentOf(lines[i]!))}- (… ${skipped} more lines of this section left out; find: "words" shows them)`); cut += skipped; skipped = 0; } out.push(lines[i]!); }
      else skipped++;
    }
    if (skipped) { out.push(`${' '.repeat(indentOf(lines[at + 1] ?? lines[at]!))}- (… ${skipped} more lines of this section left out; find: "words" shows them)`); cut += skipped; }
    at = end;
  }
  return { lines: out, cut };
}

const CHOICE_MARK = /\[(?:selected|checked|active)\]/;
/** A block that holds a box to type in is a form row, not a choice: a form of twenty alike fields is never folded. */
const TYPED = /^\s*- '?(?:textbox|searchbox|combobox|spinbutton|slider)\b/;
const OPTION_ROW = /^\s*- '?option\b/;
/** What kind of thing a line is, without what it says: its depth under the block, its role and its states that do not vary by row. */
const shapeOf = (line: string, base: number): string => `${indentOf(line) - base}${line.trim().replace(/"(?:[^"\\]|\\.)*"/g, '""').replace(/ \[(?:ref|cursor|active|selected|checked|expanded|pressed)[^\]]*\]/g, '').replace(/: .*$/, ':').replace(/^- '/, '- ').replace(/'$/, '')}`;

/** A long run of sibling blocks that are all the same kind of thing (the countries of a country list, each drawn as a button
 * and a separator; two hundred options) says one thing two hundred times. The first few stay, with any that is chosen, and the
 * rest are counted. `optionsOnly`: fold only runs of `option` rows, for the body of a page, where alike rows may be its content. */
export function collapseRepeats(lines: readonly string[], opts: { keep?: number; minRun?: number; optionsOnly?: boolean } = {}): string[] {
  const keep = opts.keep ?? 6;
  const minRun = opts.minRun ?? 10;
  const out: string[] = [];
  const walk = (from: number, to: number): void => {
    for (let at = from; at < to;) {
      const end = Math.min(blockEnd(lines, at), to);
      const base = indentOf(lines[at]!);
      const shape = (start: number, stop: number): string => lines.slice(start, stop).map(line => shapeOf(line, base)).join('\n');
      // Only what could be folded is compared with its neighbours: a long table is not measured row against row for nothing.
      const eligible = opts.optionsOnly ? OPTION_ROW.test(lines[at]!) : !lines.slice(at, end).some(line => TYPED.test(line));
      const blocks: Array<[number, number]> = [[at, end]];
      if (eligible) {
        const first = shape(at, end);
        for (let next = end; next < to && indentOf(lines[next]!) === base;) {
          const stop = Math.min(blockEnd(lines, next), to);
          if (shape(next, stop) !== first) break;
          blocks.push([next, stop]); next = stop;
        }
      }
      // A short run is shown whole, block by block, and each block is looked into for a long run of its own.
      if (blocks.length < minRun) { out.push(lines[at]!); walk(at + 1, end); at = end; continue; }
      let left = 0;
      blocks.forEach(([start, stop], index) => {
        if (index < keep || lines.slice(start, stop).some(line => CHOICE_MARK.test(line))) out.push(...lines.slice(start, stop)); else left++;
      });
      if (left) out.push(`${' '.repeat(base)}- (… ${left} more ${OPTION_ROW.test(lines[at]!) ? 'options' : 'like these'}; choose one by its text)`);
      at = blocks.at(-1)![1];
    }
  };
  walk(0, lines.length);
  return out;
}

/** The whole pass, for a page shown without `full`. */
export function condenseSnapshot(snapshot: string): string {
  const deduped = dedupeLinks(snapshot.split('\n'));
  const capped = capSections(shortenText(deduped.lines));
  return [...capped.lines, ...(deduped.removed ? [`- (${deduped.removed} repeated link${deduped.removed === 1 ? '' : 's'} with the same name and address left out)`] : [])].join('\n');
}

// ── The agent view: what a headless agent run (clikcode computer mcp) reads of a page ──
// MEASURED 2026-12-24 on the connector agent: 54% of its cached tokens were earlier tool answers read again on every turn, and the
// pages browser_use open returned were 17% on their own. An agent run gets the page's controls and main content, with the site's
// menus folded to one line each (their sign-in, sign-up and developer links kept), the layout wrappers and click marks left out,
// each link's address on its own line, and a smaller cap. find: "words" or full: true still shows everything.

/** The most characters of an agent run's page view (a person's chat keeps 14,000). */
export const AGENT_VIEW_CAP = 6_000;
/** A site's own chrome: header, footer, menus and side panels. */
const CHROME = /^\s*- (?:banner|contentinfo|navigation|complementary)\b/;
/** The links of a folded menu an account task needs: where to sign in, sign up, and find the API. */
const ACCOUNT_LINK = /^\s*- link "[^"]*\b(?:sign[ -]?in|log[ -]?in|sign[ -]?up|register|create (?:an |your |a free )?account|get started|start (?:for )?free|free trial|try (?:it )?(?:for )?free|developers?|api|docs|documentation|console|dashboard|integrations?)\b/i;
/** A control in a folded menu that is kept: a box to type in or a button (a search box, a "Sign in" button). */
const MENU_CONTROL = /^\s*- (?:textbox|searchbox|button|combobox)\b/;
/** A line that only lays the page out: no name, no text, no state. */
const WRAPPER = /^\s*- (?:generic|listitem|group|list|paragraph)(?: \[ref=\w+\])?:$/;

/** The account links and menu controls among `lines` (each with its address), at `indent`: what a folded part of the page still offers. */
function accountControls(lines: readonly string[], indent: number): string[] {
  const kept: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const row = lines[i]!;
    if (!ACCOUNT_LINK.test(row) && !MENU_CONTROL.test(row)) continue;
    const next = lines[i + 1];
    const url = next && indentOf(next) > indentOf(row) && /^\s*- \/url: /.test(next) ? next.trim() : undefined;
    kept.push(`${' '.repeat(indent)}${row.trim()}`, ...(url ? [`${' '.repeat(indent + 2)}${url}`] : []));
  }
  return kept;
}

/** Each block of the site's chrome becomes one line saying what was folded, followed by its account links and controls. */
export function foldChrome(lines: readonly string[]): string[] {
  const out: string[] = [];
  for (let at = 0; at < lines.length;) {
    const line = lines[at]!;
    const end = CHROME.test(line) ? blockEnd(lines, at) : at + 1;
    if (end - at <= 3) { out.push(line); at++; continue; }
    const base = indentOf(line);
    const inside = lines.slice(at + 1, end);
    const kept = accountControls(inside, base + 2);
    const links = inside.filter(row => /^\s*- link\b/.test(row)).length;
    const name = /^\s*- (\w+)(?: "([^"]*)")?/.exec(line)!;
    out.push(`${' '.repeat(base)}- ${name[1]}${name[2] ? ` "${name[2]}"` : ''}: (${inside.length - kept.length} lines folded${links ? `, ${links} links` : ''}; find: "words" or full: true shows them)`, ...kept);
    at = end;
  }
  return out;
}

const QUOTED = /"((?:[^"\\]|\\.)*)"/;
/** Layout-only lines are left out and what they held moves up a level. A link or button loses its click mark (its role says it), and a
 * picture or text inside it that only repeats its name goes. */
export function unwrapLayout(lines: readonly string[]): string[] {
  const out: string[] = [];
  const stack: Array<{ indent: number; removed: boolean; name?: string }> = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    const indent = indentOf(line);
    while (stack.length && stack.at(-1)!.indent >= indent) stack.pop();
    const control = /^\s*- (?:link|button|tab|menuitem|checkbox|radio|heading)\b/.test(line);
    const owner = [...stack].reverse().find(s => !s.removed);
    const said = /^\s*- (?:img|generic|text)\b(?:[^:"]*"([^"]*)")?[^:]*(?::\s*(.+))?$/.exec(line);
    const echo = !!owner?.name && !!said && !line.trimEnd().endsWith(':') && !!(said[1] ?? said[2]) && owner.name.toLowerCase().includes((said[1] ?? said[2])!.trim().toLowerCase());
    const removed = WRAPPER.test(line) || echo;
    // Two spaces for each ancestor still shown: what a removed wrapper held, or a slice cut from deep in the page, starts at the left.
    const depth = stack.filter(s => !s.removed).length;
    stack.push({ indent, removed, ...(control ? { name: QUOTED.exec(line)?.[1] ?? '' } : {}) });
    if (removed) continue;
    out.push(`${'  '.repeat(depth)}${(control ? line.replace(/ \[cursor=pointer\]/g, '') : line).trimStart()}`);
  }
  // A line whose children all went no longer opens a block.
  return out.map((line, at) => line.endsWith(':') && !(out[at + 1] && indentOf(out[at + 1]!) > indentOf(line)) ? line.slice(0, -1) : line);
}

/** The agent view of a page already arranged for reading. A page with a main landmark is its main content, after one line for the rest
 * (the site's header, menus and footer) and the sign-in, sign-up and developer links and controls the rest holds. Without one, each
 * header, footer and menu is folded where it stands. Layout wrappers go either way. */
export function agentView(lines: readonly string[]): string[] {
  const at = lines.findIndex(line => /^\s*- main\b/.test(line));
  if (at >= 0) {
    const end = blockEnd(lines, at);
    return mainFirst(lines.slice(at, end), [...lines.slice(0, at), ...lines.slice(end)], 'outside the main content');
  }
  // No main landmark (a docs site that marks its content with an id only): the content starts at the page's title, and a long run of
  // lines before it is the site's menus.
  const folded = foldChrome(lines);
  const title = folded.findIndex(line => /^\s*- heading\b.*\[level=1\]/.test(line));
  if (title < BEFORE_TITLE_LINES) return unwrapLayout(folded);
  return mainFirst(folded.slice(title), folded.slice(0, title), 'before the page title');
}

/** Lines before a page's title that are still shown where it has no main landmark. */
const BEFORE_TITLE_LINES = 40;

function mainFirst(main: readonly string[], rest: readonly string[], where: string): string[] {
  const kept = accountControls(rest, 0);
  return [
    ...(rest.length ? [`- (${rest.length - kept.length} lines ${where} folded: the site's header, menus and footer; find: "words" or full: true shows them)`, ...unwrapLayout(kept)] : []),
    ...unwrapLayout(foldChrome(main)),
  ];
}
