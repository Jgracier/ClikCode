/** Which reasoning levels a harness accepts, from the harness itself.
 *
 * The catalog carried these as constants, one list per harness, the same for
 * every model -- and they are exactly the kind of fact that moves with vendor
 * releases (Claude gained `xhigh` and `max`; Codex gained `ultra`). Worse, a
 * per-harness list is wrong per model: Codex's own models_cache.json says
 * gpt-6-luna and gpt-reserve stop at `max`, and ClikCode offered them `ultra`.
 *
 * So the vendor's own statement wins wherever it makes one:
 *
 *   codex        models_cache.json, per model: `supported_reasoning_levels`
 *                and `default_reasoning_level`.
 *   everything   its `--help`, where the effort flag's line enumerates the
 *                levels -- `(low, medium, high, xhigh, max)` for Claude Code,
 *                `none|low|medium|high|xhigh` for Cline.
 *   goose        the values its ACP session offers for `thinking_effort`.
 *   otherwise    the catalog, which is the verified-by-hand answer for the
 *                harnesses that publish no machine-readable one.
 *
 * Remembered under the cache policy (claude-models.ts, model-catalog.ts): a
 * file-derived answer is keyed on that file's identity, so it holds for as
 * long as the file does and not a moment longer.
 */
import { quiet, fallback } from '../../runtime/lifecycle-log.js';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { readFile, stat } from 'node:fs/promises';
import type { AiHarnessAccount, AiLocalHarnessDefinition } from '../definition.js';
import { INERT_DEADLINE_MS, vendorCommandText } from './vendor-probe.js';
import { harnessBinaryIdentity } from '../transport/native/version-memo.js';
import { jsonMemo } from '../../session/store/json-memo.js';
import { stripAnsi } from '../../tui/render/width.js';

interface EffortChoices {
  values: string[];
  /** The level the vendor uses when none is given, where it says. */
  default?: string;
  source: 'vendor-models' | 'vendor-help' | 'vendor-config' | 'catalog';
}

const LEVEL = /^[a-z][a-z0-9-]{0,15}$/;

/** The levels a `--help` text lists for one flag, or none.
 *
 * Read from the flag's own lines -- the line naming it and the two after, since
 * help wraps a description -- in the shapes real CLIs print:
 *
 *   (low, medium, high, xhigh, max)                     Claude Code
 *   none|low|medium|high|xhigh                          Cline
 *   : none, minimal, low, medium, high, xhigh, max, or ultra.   Hermes, Pi
 *   [possible values: none, minimal, low, medium, ...]  Copilot (clap)
 *
 * If the declared flag is not in the help at all (Copilot accepts `--effort`
 * but documents only `--reasoning-effort`), any option line about effort,
 * reasoning or thinking is read instead.
 *
 * Prose is refused, not believed: "(e.g. low, medium, high) -- depends on the
 * model" is an example rather than a contract, and a list must contain at
 * least one of low/medium/high to count, which every effort scale does and
 * no stray comma list in a description will. */
export function parseHelpEffortChoices(help: string, flag: string): string[] {
  const lines = stripAnsi(help).split(/\r?\n/);
  const named = new RegExp(`(^|[\\s,\\[])${flag.replace(/-/g, '\\-')}(?=$|[\\s<=\\]])`);
  const listed = (raw: string, separator: RegExp): string[] => {
    const words = raw.split(separator).map((word) => word.trim().replace(/^["']|["']$/g, '').replace(/^or\s+/, ''))
      .filter(Boolean);
    const scale = words.length >= 2 && words.every((word) => LEVEL.test(word))
      && words.some((word) => word === 'low' || word === 'medium' || word === 'high');
    return scale ? words : [];
  };
  const fromBlock = (block: string): string[] => {
    if (/\be\.g\.|for example|depends on/i.test(block)) return [];
    const possible = /\[possible values:\s*([^\]]+)\]/i.exec(block)?.[1];
    if (possible) {
      const found = listed(possible, /\s*,\s*/);
      if (found.length) return found;
    }
    for (const [, inner] of block.matchAll(/\(([^()]{3,120})\)/g)) {
      const found = listed(inner!, /\s*,\s*|\s*\|\s*/);
      if (found.length) return found;
    }
    const piped = /(?:^|\s)([a-z][a-z0-9-]*(?:\|[a-z][a-z0-9-]*)+)(?=[\s.,;]|$)/.exec(block)?.[1];
    if (piped) {
      const found = listed(piped, /\|/);
      if (found.length) return found;
    }
    const colon = /:\s*((?:[a-z][a-z0-9-]*\s*,\s*)+(?:or\s+)?[a-z][a-z0-9-]*)/.exec(block)?.[1];
    return colon ? listed(colon, /\s*,\s*/) : [];
  };
  const scan = (matches: (line: string) => boolean): string[] => {
    for (let at = 0; at < lines.length; at += 1) {
      if (!matches(lines[at]!)) continue;
      const found = fromBlock(lines.slice(at, at + 3).join(' ').replace(/\s+/g, ' '));
      if (found.length) return found;
    }
    return [];
  };
  const declared = scan((line) => named.test(line));
  if (declared.length) return declared;
  return scan((line) => /^\s*-/.test(line) && /effort|reasoning|thinking/i.test(line));
}

/** Codex's per-model levels, from its own models_cache.json. */
export function codexModelEffort(cacheJson: string, model: string | null | undefined): { values: string[]; default?: string } | undefined {
  try {
    const cache = JSON.parse(cacheJson) as { models?: Array<{ slug?: unknown; default_reasoning_level?: unknown; supported_reasoning_levels?: unknown }> };
    const entry = cache.models?.find((item) => item.slug === model);
    if (!entry || !Array.isArray(entry.supported_reasoning_levels)) return undefined;
    const values = entry.supported_reasoning_levels
      .map((level) => (level && typeof level === 'object' ? (level as { effort?: unknown }).effort : undefined))
      .filter((level): level is string => typeof level === 'string' && LEVEL.test(level));
    if (!values.length) return undefined;
    const fallback = typeof entry.default_reasoning_level === 'string' && values.includes(entry.default_reasoning_level)
      ? entry.default_reasoning_level : undefined;
    return { values, ...(fallback ? { default: fallback } : {}) };
  } catch { /* fallback-ok: discovery: a listing that cannot be read or parsed lists nothing; no account or model is removed on it */
    return undefined;
  }
}

const cache = new Map<string, { identity: string; result: EffortChoices }>();

async function fileIdentity(path: string): Promise<string> {
  try {
    const info = await stat(path);
    return `${path}:${info.mtimeMs}:${info.size}`;
  } catch { /* fallback-ok: a cache key: an unreadable file reads as changed, so it is asked again */ return `${path}:absent`; }
}

/** `--help` parses, per harness, tied to the binary they were read from and
 * kept across runs: every start asked each harness for its help again. The
 * memo stays in step with the file and merges on save, so another process's
 * answer counts too and neither overwrites the other's. */
interface HelpMemo { v: 1; harnesses: Record<string, { identity: string; values: string[] }> }

const helpMemo = jsonMemo<HelpMemo>('cache/effort-help.json', () => ({ v: 1, harnesses: {} }), (parsed) => {
  const file = parsed as HelpMemo;
  return file.v === 1 && file.harnesses && typeof file.harnesses === 'object' ? file : undefined;
});

/** The help text is read once per binary, not once per model, session or run. */
async function helpChoices(harness: AiLocalHarnessDefinition): Promise<string[] | undefined> {
  // Copilot's effort flag is accepted by its ACP mode only, and its help
  // still lists the levels.
  const flag = harness.effortArgvPrefix?.[0] ?? harness.acp?.effortArgvPrefix?.[0];
  if (!flag) return undefined;
  const identity = await harnessBinaryIdentity(harness.binary);
  if (!identity) return undefined;
  const memo = await helpMemo.load();
  const remembered = memo.harnesses[harness.command];
  if (remembered?.identity === identity) return remembered.values.length ? remembered.values : undefined;
  let values: string[] = [];
  try {
    const helpArgv = harness.effortHelpArgv ?? ['--help'];
    values = parseHelpEffortChoices(await vendorCommandText({ gate: { inert: 'help text' }, binary: harness.binary, argv: helpArgv, environment: {}, deadlineMs: INERT_DEADLINE_MS }), flag);
  } catch { /* fallback-ok: nothing is remembered on a failed ask; the next call asks again */
    // A failed ask is not an answer: nothing is remembered, the next call asks again.
    return undefined;
  }
  memo.harnesses[harness.command] = { identity, values };
  helpMemo.changed();
  await helpMemo.save();
  return values.length ? values : undefined;
}

/** A per-model ACP answer is kept for as long as the binary is the same one: asking costs a
 * short-lived agent process. A question the agent did not answer is not kept. */
async function memoized(
  key: string, harness: AiLocalHarnessDefinition, ask: () => Promise<{ values: string[]; default?: string } | undefined>,
): Promise<{ values: string[]; default?: string } | undefined> {
  const identity = await harnessBinaryIdentity(harness.binary) ?? 'unknown';
  const kept = acpEfforts.get(key);
  if (kept?.identity === identity) return kept.result;
  const result = await ask().catch(quiet('harness/accounts/effort-choices'));
  if (result) acpEfforts.set(key, { identity, result });
  return result;
}
const acpEfforts = new Map<string, { identity: string; result: { values: string[]; default?: string } }>();

export async function effortChoicesFor(
  harness: AiLocalHarnessDefinition,
  account?: AiHarnessAccount,
  model?: string | null,
): Promise<EffortChoices> {
  if (harness.modelCatalogFiles?.includes('models_cache.json') && harness.nativeStateDir) {
    const root = account?.nativeProfile?.path ?? (harness.profileEnv ? process.env[harness.profileEnv]?.trim() : undefined) ?? join(homedir(), harness.nativeStateDir);
    const path = join(root, 'models_cache.json');
    const key = `codex:${path}:${model ?? ''}`;
    const identity = await fileIdentity(path);
    const cached = cache.get(key);
    if (cached?.identity === identity) return cached.result;
    const found = codexModelEffort(await readFile(path, 'utf8').catch(fallback('harness/accounts/effort-choices', '')), model);
    if (found) {
      const result: EffortChoices = { ...found, source: 'vendor-models' };
      cache.set(key, { identity, result });
      return result;
    }
  }
  const { acpEffortPerModel, acpModelEffortChoices } = await import('./model-catalog.js');
  // An agent that states effort only over ACP, per model (Droid, Command Code): its session
  // answers for the model asked about, which --help's one list for every model cannot.
  if (acpEffortPerModel(harness)) {
    const stated = await memoized(`acp:${harness.command}:${account?.id ?? ''}:${model ?? ''}`, harness, () => acpModelEffortChoices(harness, account, model));
    if (stated) return { ...stated, source: 'vendor-config' };
  }
  const fromHelp = await helpChoices(harness);
  if (fromHelp) return { values: fromHelp, source: 'vendor-help' };
  // An agent whose effort is an ACP session option (Goose `thinking_effort`)
  // lists its values in the session discovery already reads for its models.
  if (harness.acp?.effortConfigId) {
    const { nativeModelCatalog } = await import('./model-catalog.js');
    const offered = (await nativeModelCatalog(harness, account).catch(quiet('harness/accounts/effort-choices')))?.effortValues;
    if (offered?.length) return { values: [...offered], source: 'vendor-config' };
  }
  return { values: [...(harness.effortValues ?? [])], source: 'catalog' };
}
