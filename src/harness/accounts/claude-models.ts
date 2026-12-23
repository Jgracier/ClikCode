/** Claude Code's own model table, read from the catalog Claude Code itself reads.
 *
 * ClikCode used to carry this as a constant -- `opus: 'Opus 5'` -- and so the
 * picker went on saying Opus 5 after Claude Code shipped Opus 5.5. It then read
 * the table out of the installed bundle (`latest_per_family:{...}`), until
 * Claude Code stopped compiling it in: from 2.1.3xx the table is a catalog
 * document Claude Code fetches and keeps in its config directory, and the
 * bundle scan found nothing (2.1.357: every alias shown bare).
 *
 *     <config dir>/cache/model-catalog/
 *       <user>-<org>-cc.json     the catalog the model-selector service served this user  { catalog: { config } }
 *       published-<hash>.json    the signed document Anthropic publishes                  { document: { surfaces: { cc: { model_selector_config: [config] } } } }
 *
 *     config.provider_alias_targets.opus.default = "claude-opus-5-5"
 *     config.models[] = { id: "claude-opus-5-5", name: "Opus 5.5", section: "main", ... }
 *
 * That is the vendor's own answer to "what does `opus` mean for this account",
 * so it is read rather than reconstructed: the served copy first (what this
 * user's Claude Code shows), else the published one; newest first.
 */
import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { quiet } from '../../runtime/lifecycle-log.js';

interface ClaudeModelTable {
  /** Alias -> the model id it resolves to, in the order Claude Code lists the models. */
  aliases: Record<string, string>;
  /** Model id -> the name Claude Code itself shows for it. */
  displayNames: Record<string, string>;
}

interface CatalogConfig {
  models?: Array<{ id?: unknown; name?: unknown }>;
  provider_alias_targets?: Record<string, { default?: unknown } | undefined>;
}

/** The table in one catalog config, or undefined when it names no alias. Pure: tested on the real shapes. */
export function parseClaudeCatalogConfig(config: CatalogConfig | undefined): ClaudeModelTable | undefined {
  if (!config || typeof config !== 'object') return undefined;
  const displayNames: Record<string, string> = {};
  const order: string[] = [];
  for (const model of Array.isArray(config.models) ? config.models : []) {
    if (typeof model?.id !== 'string') continue;
    order.push(model.id);
    if (typeof model.name === 'string' && model.name.trim()) displayNames[model.id] ??= model.name.trim();
  }
  const targets = Object.entries(config.provider_alias_targets ?? {})
    .flatMap(([alias, target]) => (typeof target?.default === 'string' ? [[alias, target.default] as const] : []));
  if (!targets.length) return undefined;
  // Listed in the order the catalog lists the models the aliases resolve to (its picker's order).
  const rank = (id: string): number => { const at = order.indexOf(id); return at < 0 ? order.length : at; };
  targets.sort((left, right) => rank(left[1]) - rank(right[1]));
  return { aliases: Object.fromEntries(targets), displayNames };
}

/** The cc config in one cached catalog file, of either kind, with when it was fetched. */
export function claudeCatalogFile(parsed: unknown): { config: CatalogConfig; fetchedAt: number; served: boolean } | undefined {
  const file = parsed as { fetchedAt?: unknown; catalog?: { config?: CatalogConfig }; document?: { surfaces?: { cc?: { model_selector_config?: CatalogConfig[] } } } };
  const fetchedAt = typeof file?.fetchedAt === 'number' ? file.fetchedAt : 0;
  if (file?.catalog?.config) return { config: file.catalog.config, fetchedAt, served: true };
  const published = file?.document?.surfaces?.cc?.model_selector_config?.[0];
  return published ? { config: published, fetchedAt, served: false } : undefined;
}

let current: { key: string; table: ClaudeModelTable } | undefined;

/** The catalog files Claude Code keeps in `configDir`: what the table is read from, so a listing read from them
 * is read again when one changes (model-catalog.ts catalogFingerprint). */
export async function claudeCatalogFiles(configDir: string): Promise<string[]> {
  const directory = join(configDir, 'cache', 'model-catalog');
  // fail-open-ok: no catalog directory yet (Claude Code never fetched one here) is no table.
  const names = (await readdir(directory).catch(quiet('harness/accounts/claude-models'))) ?? [];
  return names.filter((name) => name.endsWith('.json') && name !== 'published-floor.json' && !name.endsWith('.badges.json')).sort().map((name) => join(directory, name));
}

/** The table for the Claude Code config directory `configDir`, or undefined
 * when it holds no catalog yet -- in which case the caller shows bare aliases,
 * which are always correct, rather than labels that may not be. */
export async function claudeModelTable(configDir: string): Promise<ClaudeModelTable | undefined> {
  const files = await claudeCatalogFiles(configDir);
  const stats = await Promise.all(files.map(async (path) => ({ path, info: await stat(path).catch(quiet('harness/accounts/claude-models')) })));
  const key = stats.map(({ path, info }) => `${path}:${info?.mtimeMs}:${info?.size}`).join(',');
  if (current?.key === key) return current.table;
  const read = await Promise.all(files.map(async (path) => {
    const text = await readFile(path, 'utf8').catch(quiet('harness/accounts/claude-models'));
    let parsed: unknown;
    try { parsed = text ? JSON.parse(text) : undefined; } catch { parsed = undefined; } // fallback-ok: a file being rewritten is read next time
    const file = claudeCatalogFile(parsed);
    const table = file && parseClaudeCatalogConfig(file.config);
    return table && file ? { table, fetchedAt: file.fetchedAt, served: file.served } : undefined;
  }));
  const best = read.filter((entry) => entry !== undefined)
    .sort((left, right) => Number(right.served) - Number(left.served) || right.fetchedAt - left.fetchedAt)[0];
  if (!best) return undefined;
  current = { key, table: best.table };
  return best.table;
}

/** What Claude Code calls a model, from the table read last.
 * Synchronous on purpose: renderers label a model on every frame and must not
 * wait on a file. Before the first read it answers undefined, and the caller
 * shows the model as it is named. */
export function claudeModelLabel(model: string): string | undefined {
  const table = current?.table;
  if (!table) return undefined;
  const id = table.aliases[model] ?? model;
  return table.displayNames[id];
}

/** The aliases the catalog resolves, in the order Claude Code lists them. */
export function claudeModelAliases(table: ClaudeModelTable | undefined): string[] {
  return table ? Object.keys(table.aliases) : [];
}
