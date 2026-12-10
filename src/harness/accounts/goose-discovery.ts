import { quiet, fallback } from '../../runtime/lifecycle-log.js';
import { readFile, stat } from 'node:fs/promises';
import { atomicWriteFile } from '../../session/store/files.js';
import { stateDirectory } from '../../session/store/paths.js';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { AiLocalHarnessDefinition, ModelCatalogConnect } from '../definition.js';
import { queryAcp } from './acp-query.js';

/** Goose's providers, which of them are signed in, and their models.
 *
 * Goose has no command that lists providers; its ACP server does:
 * `_goose/unstable/providers/config/status` gives every built-in provider and
 * whether it is configured, and the two catalog methods give display names.
 * No session is opened, so nothing is left in Goose's history.
 *
 * Goose also drives other agent CLIs as providers (`claude-code`, `codex`,
 * `gemini-cli`, `cursor-agent`), signed in by that CLI's own login. Their
 * models are the ones ClikCode already lists for that harness, so a Claude
 * Code sign-in is a Goose provider with no second login. API providers take
 * their models from the models.dev cache OpenCode keeps, where the ids match.
 * Model ids are `provider/model`; the turn passes them as `--provider` and
 * `--model`. Checked against Goose 1.51. */

/** Goose provider id -> the ClikCode harness whose CLI it drives. */
export const GOOSE_DRIVEN_HARNESSES: Readonly<Record<string, string>> = {
  'claude-code': 'claude', 'claude-acp': 'claude', codex: 'codex', 'codex-acp': 'codex', 'gemini-cli': 'gemini',
  'cursor-agent': 'cursor', 'copilot-acp': 'copilot', 'amp-acp': 'amp', 'pi-acp': 'pi',
};

interface GooseProvider { id: string; label: string; configured: boolean }

export function gooseProviders(status: unknown, ...catalogs: unknown[]): GooseProvider[] {
  const names = new Map<string, string>();
  for (const catalog of catalogs) {
    for (const entry of (catalog as { providers?: unknown[] } | undefined)?.providers ?? []) {
      const { providerId, name } = (entry ?? {}) as { providerId?: unknown; name?: unknown };
      if (typeof providerId === 'string' && typeof name === 'string' && name) names.set(providerId, name);
    }
  }
  const providers: GooseProvider[] = [];
  for (const entry of (status as { statuses?: unknown[] } | undefined)?.statuses ?? []) {
    const { providerId, isConfigured } = (entry ?? {}) as { providerId?: unknown; isConfigured?: unknown };
    if (typeof providerId !== 'string' || !providerId) continue;
    providers.push({ id: providerId, label: names.get(providerId) ?? providerId, configured: isConfigured === true });
  }
  return providers;
}

/** The COMMON providers first; the long tail follows by name. */
const COMMON = ['anthropic', 'openai', 'chatgpt_codex', 'github_copilot', 'google', 'gemini_oauth', 'openrouter', 'claude-acp', 'codex-acp', 'ollama'];

export function gooseConnect(providers: readonly GooseProvider[]): ModelCatalogConnect[] {
  const rank = (id: string): number => {
    const index = COMMON.indexOf(id);
    return index < 0 ? COMMON.length : index;
  };
  return providers
    .filter((provider) => !provider.configured)
    .map((provider) => ({
      id: provider.id, label: provider.label, detail: 'set up in goose configure',
      argv: ['configure'],
    }))
    .sort((left, right) => rank(left.id) - rank(right.id) || left.label.localeCompare(right.label));
}

/** Models for an API provider from the models.dev cache, as `provider/model`. */
export function gooseModelsDevModels(cacheJson: string, providerId: string): string[] {
  try {
    const cache = JSON.parse(cacheJson) as Record<string, { models?: Record<string, unknown> }>;
    return Object.keys(cache[providerId]?.models ?? {}).map((model) => `${providerId}/${model}`);
  } catch { /* fallback-ok: discovery: a listing that cannot be read or parsed lists nothing; no account or model is removed on it */
    return [];
  }
}

/** The provider keys this process was started with, by name: Goose counts a
 * provider as configured from them, so the list it gives depends on them. */
export function providerKeyNames(environment: Readonly<Record<string, string | undefined>> = process.env): string[] {
  return Object.keys(environment).filter((name) => /_API_KEY$/.test(name) && environment[name]?.trim()).sort();
}

/** Goose takes a key variable that is set but EMPTY for a configured provider
 * (Claude Code starts its shells with `ANTHROPIC_API_KEY=`): every Anthropic
 * model was then listed, the first of them became Goose's default, and each
 * turn on it failed as not signed in. An empty variable is no key, so the
 * question is asked without it -- `-u` cannot be said through an environment
 * that is merged over this process's, hence the launcher. */
function withoutEmptyKeys(binary: string, argv: readonly string[]): { binary: string; argv: string[] } {
  const empty = Object.keys(process.env).filter((name) => /_API_KEY$/.test(name) && !process.env[name]?.trim());
  if (!empty.length || process.platform === 'win32') return { binary, argv: [...argv] };
  return { binary: 'env', argv: [...empty.flatMap((name) => ['-u', name]), binary, ...argv] };
}

export async function discoverGooseProviders(
  harness: AiLocalHarnessDefinition, environment: Readonly<Record<string, string>>,
): Promise<GooseProvider[] | undefined> {
  const launch = withoutEmptyKeys(harness.binary, harness.acp?.argv ?? ['acp']);
  return queryAcp(launch.binary, launch.argv, environment, async (request) => {
    const status = await request('_goose/unstable/providers/config/status');
    const setup = await request('_goose/unstable/providers/setup/catalog/list').catch(quiet('harness/accounts/goose-discovery'));
    const catalog = await request('_goose/unstable/providers/catalog/list').catch(quiet('harness/accounts/goose-discovery'));
    return gooseProviders(status, setup, catalog);
  }, undefined, { gate: harness });
}

/** The models.dev catalog: OpenCode's copy when it keeps one, else fetched
 * from models.dev and kept a day -- a server's list, so a clock is the only
 * freshness rule there is. Empty when neither is reachable. */
export function modelsDevFiles(): [opencode: string, own: string] {
  const cacheRoot = process.env.XDG_CACHE_HOME?.trim() || join(homedir(), '.cache');
  return [join(cacheRoot, 'opencode', 'models.json'), join(stateDirectory(), 'models-dev.json')];
}

export async function modelsDevCache(): Promise<string> {
  const [opencodeFile, own] = modelsDevFiles();
  const opencode = await readFile(opencodeFile, 'utf8').catch(fallback('harness/accounts/goose-discovery', ''));
  if (opencode) return opencode;
  const kept = await stat(own).catch(quiet('harness/accounts/goose-discovery'));
  if (kept && Date.now() - kept.mtimeMs < 24 * 60 * 60_000) return readFile(own, 'utf8').catch(fallback('harness/accounts/goose-discovery', ''));
  try {
    const response = await fetch('https://models.dev/api.json');
    if (!response.ok) throw new Error(String(response.status));
    const body = await response.text();
    await atomicWriteFile(own, body).catch(quiet('harness/accounts/goose-discovery'));
    return body;
  } catch {
    return kept ? readFile(own, 'utf8').catch(fallback('harness/accounts/goose-discovery', '')) : '';
  }
}

/** A provider's models in the models.dev catalog, with their names. */
export function modelsDevProvider(cacheJson: string, providerId: string): { models: string[]; labels: Record<string, string> } {
  try {
    const provider = (JSON.parse(cacheJson) as Record<string, { models?: Record<string, { name?: unknown }> }>)[providerId];
    const entries = Object.entries(provider?.models ?? {});
    return {
      models: entries.map(([id]) => id),
      labels: Object.fromEntries(entries.filter(([, model]) => typeof model.name === 'string').map(([id, model]) => [id, model.name as string])),
    };
  } catch { /* fallback-ok: discovery: a listing that cannot be parsed lists nothing; no model is removed on it */
    return { models: [], labels: {} };
  }
}
