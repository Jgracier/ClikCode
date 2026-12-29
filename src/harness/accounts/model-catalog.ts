/** Which models an account can actually use: discovered from the harness
 * itself -- its CLI, its config, or its own bundled table -- and cached only
 * for as long as what it was derived from stays the same. */

import { accountRefusesModel } from './model-refusals.js';
import { quiet, swallowed } from '../../runtime/lifecycle-log.js';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { readFile, stat } from 'node:fs/promises';
import { PROBE_DEADLINE_MS, mayRunInBackground, vendorCommandText } from './vendor-probe.js';
import { heldOff, markAccountNeedsSignIn, recordBackgroundOutcome } from './background-outcome.js';
import { createHash } from 'node:crypto';
import { nativeAccountEnvironment, nativeProfileEnvironment } from '../transport/profile-environment.js';
import { resolveBinaryPath } from '../transport/native/binary.js';
import type { AiHarnessAccount, AiLocalHarnessDefinition, ModelCatalogConnect, ModelCatalogResult } from '../definition.js';
import { claudeCatalogFiles, claudeModelAliases, claudeModelLabel, claudeModelTable } from './claude-models.js';
import { discoverHermesModels, hermesCachedModels } from './hermes-discovery.js';
import { discoverOpenClawModels } from './openclaw-discovery.js';
import { discoverOpencodeConnect, opencodeVerboseModels } from './opencode-discovery.js';
import { freePlanModels, planIsFree, preferredFreeModel } from './free-plan.js';
import { copilotAccountModels } from './cli-usage-probes.js';
import { discoverPiProviders, piConfiguredModel, piConnect, piModels } from './pi-discovery.js';
import { discoverGooseProviders, providerKeyNames, GOOSE_DRIVEN_HARNESSES, gooseConnect, gooseModelsDevModels, modelsDevCache, modelsDevFiles, modelsDevProvider } from './goose-discovery.js';
import { expandAuthPaths } from './auth-files.js';
import { discoverAiderModels, openRouterCacheFile } from './aider-discovery.js';
import { acpConfigOptionValues, acpDiscoverySession, acpProbeArgv, acpSessionModels, queryAcp } from './acp-query.js';
import { localHarnessForCommand, modelDisplayId, modelIdFromDisplay } from '../../runtime/lazy-bridge.js';
import { modelLabel } from '../model-label.js';
import { jsonMemo } from '../../session/store/json-memo.js';
import { stripAnsi } from '../../tui/render/width.js';

/** Provider-specific model naming belongs to account metadata, not generic
 * session pickers or terminal renderers. Unknown models always pass through. */
export function nativeModelLabel(
  harnessCommand: string | undefined,
  model: string | null | undefined,
): string | undefined {
  if (!model) return undefined;
  // From the installed Claude Code's own table (claude-models.ts), never a
  // constant: a constant is how the picker kept saying "Opus 5" after Claude
  // Code shipped Opus 5.5.
  if (harnessCommand === 'claude') return modelLabel(claudeModelLabel(model) ?? model, harnessCommand);
  // A harness that drives other providers names them one way everywhere:
  // `provider/model`, and never by its own name again, which is on screen.
  try {
    const harness = harnessCommand ? localHarnessForCommand(harnessCommand) : undefined;
    return harness ? harnessModelLabel(harness, model) : model;
  } catch {
    return model; // fail-open-ok: a label only; without the catalog the id is still the truth.
  }
}

/** Cursor's ids carry the variant's settings in brackets -- `default[]` is
 * Auto, `claude-opus-5-5[context=300k,effort=medium,fast=false]` -- and its
 * ACP list names each one ("Auto", "claude-opus-5-5"). The id is what goes
 * back to the vendor; the name is what a person reads. */
const BRACKETED_MODEL = /^([^[\]]+)\[([^\]]*)\]$/;
const vendorModelNames = new Map<string, string>();

/** Remember the names a catalog carries for bracketed ids, so every label --
 * the status line included, which has no catalog in hand -- can use them. */
export function rememberVendorModelNames(harness: AiLocalHarnessDefinition, catalog: Pick<ModelCatalogResult, 'labels'> | undefined): void {
  for (const [model, name] of Object.entries(catalog?.labels ?? {})) {
    if (BRACKETED_MODEL.test(model) && name) vendorModelNames.set(`${harness.command}\0${model}`, name);
  }
}

/** A bracketed id's settings, readable: `effort high · 300k context · fast`.
 * A flag set false says nothing worth reading and is left out. */
export function modelSettingsDetail(model: string): string | undefined {
  const inner = BRACKETED_MODEL.exec(model)?.[2];
  if (!inner) return undefined;
  const parts = inner.split(',').flatMap((pair) => {
    const [key, value] = pair.split('=').map((part) => part.trim()) as [string, string | undefined];
    if (!key || value === 'false') return [];
    if (value === undefined || value === 'true') return [key.replace(/_/g, ' ')];
    if (key === 'context') return [`${value} context`];
    return [`${key.replace(/_/g, ' ')} ${value}`];
  });
  return parts.length ? parts.join(' · ') : undefined;
}

/** One model of `harness` as its lists and status lines show it. */
export function harnessModelLabel(harness: AiLocalHarnessDefinition, model: string): string {
  const bracketed = BRACKETED_MODEL.exec(model);
  if (bracketed) return vendorModelNames.get(`${harness.command}\0${model}`) ?? bracketed[1]!.trim();
  return modelLabel(modelDisplayId(harness, model), harness.command, harness.provider);
}

/** The catalog id a model typed the way it is shown names: itself when the
 * harness publishes it, else the one model whose label it is (`big-pickle`
 * for OpenCode's `opencode/big-pickle`), else the harness's own spelling of
 * the display form (`claude-code:sonnet` is Goose's `claude-code/sonnet`).
 * With no catalog in hand (`models` empty) it is that spelling alone. */
export function modelIdFromLabel(harness: AiLocalHarnessDefinition, models: readonly string[], typed: string): string {
  if (models.includes(typed)) return typed;
  const spelled = modelIdFromDisplay(harness, typed);
  if (models.includes(spelled)) return spelled;
  const matches = models.filter((model) => harnessModelLabel(harness, model) === typed || modelDisplayId(harness, model) === typed);
  return matches.length === 1 ? matches[0]! : spelled;
}

/** A catalog is cached for exactly as long as what it was derived from.
 *
 * It used to be five minutes for everything, keyed on the harness alone. That
 * is wrong in both directions: a Claude Code update showed the old models for
 * the rest of the window, and an unchanged machine re-ran every `models`
 * subprocess on the clock anyway.
 *
 * Most of a catalog is derived from FILES -- the vendor binary, its config,
 * its own model cache -- and a file's identity (path, mtime, size) is a stat
 * away. So the key is those identities: any change and the entry simply does
 * not match, however recent it is; no change and it stays good indefinitely.
 *
 * The one input no file can witness is a vendor's model list, which may
 * change on its server. A list read over ACP needs no clock: every session
 * the agent opens reports it, and recordLiveModelCatalog keeps the entry
 * current from there. A list only a `models` command prints gets a time
 * limit. */
interface CatalogMemoEntry {
  at: number;
  fingerprint: string;
  result: ModelCatalogResult;
}

interface ModelCatalogMemoFile {
  v: 2;
  entries: Record<string, CatalogMemoEntry>;
}

const memo = jsonMemo<ModelCatalogMemoFile>('model-catalog.json', () => ({ v: 2, entries: {} }), (parsed) => {
  const file = parsed as ModelCatalogMemoFile;
  // v2: entries carry `aliases`; a v1 entry would answer without them.
  return file.v === 2 && file.entries && typeof file.entries === 'object' ? file : undefined;
});

/** Discoveries running now, by harness+account and the identity of what
 * they read (catalogFingerprint). A chat opening asks for its catalog from
 * several places at once -- the warm-up, the session's model, the effort
 * list -- and each used to run the vendor's `models` itself: three `grok
 * models` at every start. They now share one; a changed binary or sign-in
 * is a different identity, so it is never answered by a run that predates it. */
const discoveries = new Map<string, Promise<ModelCatalogResult>>();

export function resetModelCatalogMemo(): void {
  memo.reset();
  discoveries.clear();
}

/** How long a model list printed by a vendor's `models` command is trusted. */
const SERVER_LIST_TTL_MS = 300_000;

function serverModelList(harness: AiLocalHarnessDefinition): boolean {
  // Copilot's account list moves with its quota (spent chat lists `auto` alone).
  return Boolean(harness.modelsDevCatalog) || (!listsModelsLive(harness) && !harness.acp?.liveModelList && Boolean(harness.modelDiscoveryArgv || (harness.acp && harness.acp.listsModels !== false)));
}

/** The catalog is the list an ACP session offers, so each live session
 * reports it and discovery has to start the agent only when none has yet.
 * Not a harness with a `models` command, which is read from that instead
 * (its ACP list can differ: OpenCode's `models` printed 8, its session 10),
 * nor one that picks a provider first (Goose), whose session lists only
 * that provider's models. */
function listsModelsLive(harness: AiLocalHarnessDefinition): boolean {
  // Codex: its running app-server answers `model/list` (transport/codex-app-server.ts).
  if (harness.nativeOperations?.includes('model-list')) return true;
  if (harness.acp?.liveModelList) return true;
  return Boolean(harness.acp && harness.acp.listsModels !== false && !harness.acp.providerConfigId && !harness.modelDiscoveryArgv);
}

async function fileIdentity(path: string | undefined): Promise<string> {
  if (!path) return '-';
  try {
    const info = await stat(path);
    return `${path}:${info.mtimeMs}:${info.size}`;
  } catch { /* fallback-ok: a cache key: an unreadable file reads as changed, so it is asked again */ return `${path}:absent`; }
}

function catalogProfileRoot(harness: AiLocalHarnessDefinition, account?: AiHarnessAccount): string | undefined {
  return account?.nativeProfile?.path
    ?? (harness.profileEnv ? process.env[harness.profileEnv]?.trim() : undefined)
    ?? (harness.nativeStateDir ? join(homedir(), harness.nativeStateDir) : undefined);
}

/** Every file nativeModelCatalogUncached reads, as identities. Kept beside the reader it describes: a file read
 * there and not listed here is a value that can go stale unnoticed. */
async function catalogFingerprint(harness: AiLocalHarnessDefinition, account?: AiHarnessAccount): Promise<string> {
  const root = catalogProfileRoot(harness, account);
  const files = [
    // The binary: an update changes what `models` prints.
    await resolveBinaryPath(harness.binary),
    // Claude Code's model catalog: a newer one names new models for its aliases.
    ...(root && harness.modelStrategy === 'claude-table' ? await claudeCatalogFiles(root) : []),
    ...(harness.acp?.binary ? [await resolveBinaryPath(harness.acp.binary)] : []),
    ...(root ? (harness.modelCatalogFiles ?? []).map((file) => join(root, ...file.split('/'))) : []),
    ...(harness.modelCatalogHomeFiles ?? []).map((file) => join(homedir(), ...file.split('/'))),
    // OpenClaw's sign-ins live in the agent's SQLite auth store.
    // The models.dev catalog a list was read from: a newer copy is a new list.
    ...(harness.modelsDevCatalog ? modelsDevFiles() : []),
    ...(harness.modelStrategy === 'aider-providers' ? [openRouterCacheFile()] : []),
    // A sign-in changes which models a vendor lists (Pi, Qwen, Cline): its
    // credential files are part of what the list was read from.
    ...(await Promise.all((harness.authFiles ?? []).map((entry) => expandAuthPaths(entry.path.replace(/\/$/, ''), {
      ...process.env, ...(account?.nativeProfile ? { [account.nativeProfile.env]: account.nativeProfile.path } : {}),
    })))).flat(),
  ];
  const identities = await Promise.all(files.map(fileIdentity));
  // Goose lists the models of the CLIs it drives, so their lists are its too.
  const driven = harness.modelStrategy === 'goose-providers'
    ? await Promise.all([...new Set(Object.values(GOOSE_DRIVEN_HARNESSES))].map(async (command) => {
      const drivenHarness = localHarnessForCommand(command);
      return drivenHarness ? catalogFingerprint(drivenHarness) : '';
    }))
    : [];
  // A ClikCode update can change a harness from CLI discovery to ACP without
  // changing either vendor binary. Cached CLI IDs must not then be offered to
  // an ACP session (Cursor's IDs, for example, have a different shape).
  const discoveryContract = JSON.stringify({
    modelMetadataVersion: 2,
    transport: harness.transport,
    acp: harness.acp && { binary: harness.acp.binary, argv: harness.acp.argv, listsModels: harness.acp.listsModels },
    modelDiscoveryArgv: harness.modelDiscoveryArgv,
    modelDiscoveryAuthoritative: harness.modelDiscoveryAuthoritative,
    liveModelList: listsModelsLive(harness),
  });
  // Not the account's own model list: discovery writes its answer there
  // (syncAccountModels), so a fingerprint holding it invalidated its own
  // entry -- the next ask, a moment later, ran the vendor's `models` again.
  // cachedCatalog checks the account's models against the entry instead.
  // Goose's list also depends on which provider keys the process holds: a
  // list read in a shell that had one must not be served in one that has not.
  const keys = harness.modelStrategy === 'goose-providers' ? [`keys:${providerKeyNames().join(',')}`] : [];
  return [discoveryContract, ...identities, ...driven, ...keys].join('|');
}

function cacheKey(harness: AiLocalHarnessDefinition, account?: AiHarnessAccount): string {
  return `${harness.command}:${account?.nativeProfile?.path ?? account?.id ?? 'default'}`;
}

/** The cached catalog, only if it still describes what is on disk now. */
async function cachedCatalog(
  harness: AiLocalHarnessDefinition,
  account?: AiHarnessAccount,
  options?: { allowStale?: boolean; fingerprint?: string },
): Promise<ModelCatalogResult | undefined> {
  // The memo follows the file (json-memo.ts), so an entry another ClikCode
  // process discovered is found here: one discovery per machine, not one per
  // window.
  const cached = (await memo.load()).entries[cacheKey(harness, account)];
  if (!cached) return undefined;
  if (cached.fingerprint !== (options?.fingerprint ?? await catalogFingerprint(harness, account))) return undefined;
  // A model the account lists that the entry lacks was added since: the
  // list is read again with it.
  if (account?.models?.some((model) => !cached.result.models.includes(model))) return undefined;
  if (harness.acp && cached.result.models.length === 0) return undefined;
  const isExpired = serverModelList(harness) && Date.now() - cached.at >= SERVER_LIST_TTL_MS;
  if (isExpired && !options?.allowStale) return undefined;
  rememberVendorModelNames(harness, cached.result);
  return cached.result;
}

/** How long the model picker will wait for a vendor's own model list before
 * opening with whatever it already has. Measured on the installed harnesses:
 * `grok models` 708ms, `cursor-agent models` 1307ms, `agy models` 1807ms.
 * Each vendor run of a discovery is ended at PROBE_DEADLINE_MS (vendor-probe.ts),
 * a worst case for a harness that hangs, not a typical cost. Three seconds
 * clears every measured harness with room to spare and still bounds a bad one;
 * the discovery itself keeps going and fills the cache. */
const MODEL_CATALOG_PICKER_WAIT_MS = 3_000;

/** Claude Code's family aliases, for when its own table cannot be read:
 * Claude Code resolves each to its latest model itself. */
const CLAUDE_FALLBACK_ALIASES = ['fable', 'opus', 'sonnet', 'haiku'];

function defaultModelCatalogFallback(
  harness: AiLocalHarnessDefinition,
  account?: AiHarnessAccount,
): ModelCatalogResult {
  const models = new Set(account?.models ?? []);
  if (harness.modelStrategy === 'claude-table') CLAUDE_FALLBACK_ALIASES.forEach((model) => models.add(model));
  return { models: [...models] };
}

/** Fire-and-forget fill of the model cache so `/model` is warm when opened.
 * Called when a chat opens and when its provider or account changes. A warm
 * cache makes the picker instant; a cold one still waits briefly inside
 * nativeModelCatalogForPicker. */
export function warmNativeModelCatalog(
  harness: AiLocalHarnessDefinition | undefined,
  account?: AiHarnessAccount,
): void {
  if (!harness) return;
  void nativeModelCatalog(harness, account).catch(quiet('harness/accounts/model-catalog'));
}

/** The model list for a picker that is about to open.
 *
 * A warm cache returns instantly. A cold one used to return `account.models`
 * -- usually empty -- and kick discovery off in the background, so the first
 * /model of a session showed nothing and the list only appeared if the user
 * backed out and opened it again. Now the picker waits, but only briefly:
 * past the deadline it opens with what it has and the background fill still
 * warms the cache for next time. */
export async function nativeModelCatalogForPicker(
  harness: AiLocalHarnessDefinition,
  account?: AiHarnessAccount,
  waitMs = harness.acp?.listsModels ? 10_000 : MODEL_CATALOG_PICKER_WAIT_MS,
): Promise<ModelCatalogResult> {
  const cached = await cachedCatalog(harness, account, { allowStale: true });
  if (cached) {
    if (serverModelList(harness) && !(await cachedCatalog(harness, account))) {
      nativeModelCatalog(harness, account).catch(quiet('harness/accounts/model-catalog'));
    }
    return cached;
  }
  const fallback = defaultModelCatalogFallback(harness, account);
  // The discovery promise is never abandoned, only outrun: it keeps going and
  // populates the cache whether or not this picker still cares.
  const discovery = nativeModelCatalog(harness, account).catch(quiet('harness/accounts/model-catalog'));
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), waitMs);
    timer.unref?.();
  });
  try {
    return (await Promise.race([discovery, deadline])) ?? fallback;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** The model a session will actually run with, resolved to one the harness
 * really publishes.
 *
 * Resolution order: what the user configured the harness itself to use
 * (Claude's settings.json `model`, Codex's config.toml, an ACP agent's
 * current model), then the catalog's `defaultModel` when the harness lists
 * it, then the first model it publishes. The user's own setting wins over a
 * catalog default: it is the one choice made deliberately. `configured` is
 * taken even when it is not in `models`, because a vendor reporting its own
 * current setting is better evidence than a list its discovery command may
 * have truncated. A free plan then moves off any choice it cannot run.
 *
 * There is deliberately no placeholder at the end of that chain -- "default"
 * and "automatic" are not models, and a session displaying one is a session
 * whose real model nobody knows. Returns undefined ONLY when the harness
 * publishes nothing at all (not installed, or its discovery command failed);
 * callers then show nothing rather than invent a name. */
export async function resolveNativeModel(
  harness: AiLocalHarnessDefinition,
  account?: AiHarnessAccount,
): Promise<string | undefined> {
  const catalog = await nativeModelCatalog(harness, account);
  // A model the vendor refused on this account is no start for it, however
  // it was chosen (model-refusals.ts).
  const runs = (model: string | undefined): string | undefined => model && !accountRefusesModel(account, model) ? model : undefined;
  const free = new Set([...freePlanModels(harness, account, catalog)].filter((model) => runs(model)));
  const chosen = runs(catalog.configured?.trim())
    || (harness.defaultModel && catalog.models.includes(harness.defaultModel) ? runs(harness.defaultModel) : undefined);
  // A free plan starts on a model it runs, not on a default it refuses
  // (Cursor's ACP session opens on a named model a Free plan cannot use).
  if (planIsFree(account?.plan) && free.size && !(chosen && free.has(chosen))) return preferredFreeModel(free);
  return chosen ?? catalog.models.find((model) => model.trim().length > 0 && runs(model));
}

async function syncAccountModels(accountId: string, models: readonly string[]): Promise<void> {
  try {
    const { readState } = await import('../../session/state/read.js');
    const { writeState } = await import('../../session/state/write.js');
    // Accounts only: opening every transcript for a background model sync
    // was paying the full library cost on every cold catalog.
    const state = await readState({ transcripts: [] });
    const account = state.accounts.find((item) => item.id === accountId);
    // An empty answer is a discovery that failed, not a vendor with no
    // models: it must not wipe what the account had.
    if (!account || models.length === 0) return;
    // The vendor's current list replaces the stored one. Appending kept every
    // model any past discovery ever produced -- retired models, and lines an
    // older parser misread as models ('Repo-map', a docs URL) -- forever.
    const next = [...new Set(models)];
    if (next.length === account.models.length && next.every((model, index) => model === account.models[index])) return;
    account.models = next;
    await writeState(state);
  } catch (error) {
    // Non-critical background sync
    swallowed('harness/accounts/model-catalog', error);
  }
}

export async function nativeModelCatalog(
  harness: AiLocalHarnessDefinition,
  account?: AiHarnessAccount,
): Promise<ModelCatalogResult> {
  // Fingerprinted BEFORE reading, so a file that changes mid-read leaves an
  // entry that no longer matches rather than one that looks current.
  const fingerprint = await catalogFingerprint(harness, account);
  const cached = await cachedCatalog(harness, account, { fingerprint });
  if (cached) return cached;
  const key = [cacheKey(harness, account), fingerprint, ...(account?.models ?? [])].join('\n');
  const running = discoveries.get(key);
  if (running) return running;
  const discovery = discoverModelCatalog(harness, account, fingerprint, key)
    .finally(() => { if (discoveries.get(key) === discovery) discoveries.delete(key); });
  discoveries.set(key, discovery);
  return discovery;
}

async function discoverModelCatalog(
  harness: AiLocalHarnessDefinition,
  account: AiHarnessAccount | undefined,
  fingerprint: string,
  key: string,
): Promise<ModelCatalogResult> {
  // A discovery that failed a moment ago (every vendor run timed out, the
  // agent crashed) is held off rather than run again at the next warm-up:
  // what is on disk and on the account answers meanwhile. The fingerprint is
  // in the key, so a sign-in or an update asks again at once.
  const held = `catalog:${createHash('sha256').update(key).digest('hex').slice(0, 32)}`;
  const offline = await heldOff(held);
  const outcome: DiscoveryOutcome = { signedOut: false };
  const result = await nativeModelCatalogUncached(harness, account, undefined, { offline, outcome });
  rememberVendorModelNames(harness, result);
  // No sign-in on disk: nothing was started, and the account says it needs one.
  if (outcome.signedOut) await markAccountNeedsSignIn(account);
  // A list read from a server (Copilot's, from models.dev) that came back
  // empty was offline, not empty: remembered, it stayed empty until Copilot
  // itself was updated. Asked again next time instead (a failed `models`
  // run is the same: no list is not an empty list) -- after the hold.
  if (!result.models.length && (harness.modelsDevCatalog || harness.modelStrategy === 'aider-providers' || harness.acp || harness.modelDiscoveryArgv)) {
    if (!offline && !outcome.signedOut) await recordBackgroundOutcome(held, 'failed');
    return result;
  }
  // Held off, nothing was asked: what is on disk stands in, and is not
  // remembered as the vendor's answer.
  if (offline) return result;
  await recordBackgroundOutcome(held, 'ok');
  await rememberCatalog(harness, account, fingerprint, result);
  return result;
}

/** What a discovery learnt besides its list. */
interface DiscoveryOutcome { signedOut: boolean }

/** Strategies that start the vendor (or its server) to read the list. */
const SPAWNING_STRATEGIES: ReadonlySet<NonNullable<AiLocalHarnessDefinition['modelStrategy']>> = new Set([
  'hermes-inventory', 'openclaw-inventory', 'aider-providers', 'copilot-server', 'goose-providers',
]);

async function rememberCatalog(
  harness: AiLocalHarnessDefinition, account: AiHarnessAccount | undefined, fingerprint: string, result: ModelCatalogResult,
): Promise<void> {
  // The save keeps what other processes wrote meanwhile (json-memo.ts).
  (await memo.load()).entries[cacheKey(harness, account)] = { at: Date.now(), fingerprint, result };
  memo.changed();
  await memo.save();
  if (account?.id && result.models.length) {
    syncAccountModels(account.id, result.models).catch(quiet('harness/accounts/model-catalog'));
  }
}

/** The models a live ACP session just offered (its session/new or
 * session/load answer), taken as this harness's catalog for this account:
 * the same list discovery would start the agent to read, so with a session
 * open nothing is spawned for it. Keyed like discovery, on the binary and
 * sign-in it came from. A loaded session's current model is the one that
 * chat last used, not the agent's default, so only a new session's is
 * taken as `configured`. */
export async function recordLiveModelCatalog(
  harness: AiLocalHarnessDefinition,
  account: AiHarnessAccount | undefined,
  answer: Readonly<Record<string, unknown>>,
  fresh: boolean,
): Promise<void> {
  if (!listsModelsLive(harness)) return;
  const listed = acpSessionModels(answer);
  if (!listed.models.length) return;
  const fingerprint = await catalogFingerprint(harness, account);
  const previous = (await memo.load()).entries[cacheKey(harness, account)];
  const configured = fresh ? listed.current : previous?.fingerprint === fingerprint ? previous.result.configured : undefined;
  const result = await nativeModelCatalogUncached(harness, account, { ...listed, current: configured }, { windows: previous?.result.windows });
  rememberVendorModelNames(harness, result);
  if (previous?.fingerprint === fingerprint && JSON.stringify(previous.result) === JSON.stringify(result)) return;
  await rememberCatalog(harness, account, fingerprint, result);
}

/** Model identifiers in whatever a vendor's `models` command printed.
 *
 * JSON first (any `id`/`model`/`modelId`/`slug` at any depth), then a line
 * reading, because several CLIs print a human list and nothing else. */
function discoveredModelsFrom(raw: string): string[] {
  const models = new Set<string>();
  const add = (value: unknown): void => {
    if (typeof value !== 'string') return;
    const model = value.trim();
    if (/^[a-z0-9][a-z0-9._:/-]{1,127}$/i.test(model)) models.add(model);
  };
  try {
    const visit = (value: unknown): void => {
      if (Array.isArray(value)) return value.forEach(visit);
      if (!value || typeof value !== 'object') return;
      for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
        if (/^(?:id|model|modelId|slug)$/i.test(key)) add(child);
        else visit(child);
      }
    };
    visit(JSON.parse(raw));
  } catch {
    for (const line of stripAnsi(raw).split(/\r?\n/)) {
      const clean = line.trim().replace(/^[•*✓✔❯>\-]+\s*/, '');
      if (!clean) continue;
      // "Claude Fable 5.1 [fable-5.1]" -- the display name leads and the real
      // slug is bracketed (Augment Auggie prints exactly this). Taking the
      // first token alone found "Claude" and threw the slug away. Status words
      // get bracketed too, so only a slug-shaped one counts.
      const bracketed = /\[([a-z0-9][a-z0-9._:/-]*)\]\s*$/i.exec(clean)?.[1];
      if (bracketed && !/^(?:default|current|active|selected|recommended|beta|new|free)$/i.test(bracketed)) {
        add(bracketed);
        continue;
      }
      const token = clean.split(/\s+/, 1)[0]?.replace(/^['"`]|['"`,:]$/g, '');
      if (token && (clean === token || /[\/.\d:_-]/.test(token))) add(token);
    }
  }
  return [...models];
}

/** What each vendor-specific discovery reads and writes of the catalog being built. */
interface DiscoveryState {
  models: Set<string>;
  labels?: Record<string, string>;
  configured?: string;
  connect?: ModelCatalogConnect[];
  free?: string[];
  effortValues?: string[];
  windows?: Record<string, number>;
  modelInfo?: ModelCatalogResult['modelInfo'];
  aliases?: Record<string, string>;
}
interface DiscoveryContext {
  harness: AiLocalHarnessDefinition;
  account: AiHarnessAccount | undefined;
  profileRoot: string | undefined;
  liveListed: { models: string[]; labels: Record<string, string>; current?: string; efforts?: string[] } | undefined;
  state: DiscoveryState;
}

/** Hermes' and OpenClaw's inventories are the whole truth: ids remembered on
 * the account from before (bare, or from a provider since signed out) would
 * run wrong. */
function adoptInventory(d: DiscoveryState, inventory: { models: readonly string[]; labels: Record<string, string>; configured?: string; connect: ModelCatalogConnect[] }): void {
  d.models.clear();
  inventory.models.forEach((model) => d.models.add(model));
  d.labels = { ...d.labels, ...inventory.labels };
  if (inventory.configured) d.configured = inventory.configured;
  d.connect = inventory.connect;
}

type VendorModelDiscovery = (context: DiscoveryContext) => Promise<void>;

/** The catalog's `modelStrategy`, each strategy's own reading of its vendor's state. */
const VENDOR_MODEL_DISCOVERY: Readonly<Record<NonNullable<AiLocalHarnessDefinition['modelStrategy']>, VendorModelDiscovery>> = {
  'codex-cache': async ({ profileRoot, liveListed, state: d }) => {
    if (!profileRoot) return;
    try {
      const config = await readFile(join(profileRoot, 'config.toml'), 'utf8');
      d.configured = /^\s*model\s*=\s*["']([^"']+)["']/m.exec(config)?.[1]?.trim();
    } catch (error) { /* Codex will choose its own default when no config exists. */ swallowed('harness/accounts/model-catalog', error); }
    if (liveListed?.models.length) {
      // The running app-server's own `model/list`: the cache file is only the fallback below.
      liveListed.models.forEach((model) => d.models.add(model));
      d.labels = { ...d.labels, ...liveListed.labels };
    }
    try {
      const cache = JSON.parse(await readFile(join(profileRoot, 'models_cache.json'), 'utf8')) as { models?: Array<{ slug?: unknown; visibility?: unknown; input_modalities?: unknown }> };
      const info: Record<string, { images?: boolean }> = {};
      for (const model of cache.models ?? []) {
        if (typeof model.slug !== 'string' || !model.slug.trim() || model.visibility === 'hide') continue;
        if (!liveListed?.models.length) d.models.add(model.slug.trim());
        if (Array.isArray(model.input_modalities)) info[model.slug.trim()] = { images: model.input_modalities.includes('image') };
      }
      if (Object.keys(info).length) d.modelInfo = info;
    } catch (error) { /* The cache is optional and vendor-owned. */ swallowed('harness/accounts/model-catalog', error); }
  },
  'claude-table': async ({ harness, profileRoot, state: d }) => {
    if (!profileRoot) return;
    try {
      const settings = JSON.parse(await readFile(join(profileRoot, 'settings.json'), 'utf8')) as { model?: unknown };
      if (typeof settings.model === 'string' && settings.model.trim()) d.configured = settings.model.trim();
    } catch (error) { /* Claude will choose its own default when no setting exists. */ swallowed('harness/accounts/model-catalog', error); }
    // The aliases and their names come from the catalog this account's Claude
    // Code fetched (claude-models.ts). Before it has one, the aliases alone are still right --
    // Claude Code resolves them to its latest per family itself -- and they
    // are shown bare rather than with a label that may be a release behind.
    const table = await claudeModelTable(profileRoot);
    const aliases = claudeModelAliases(table);
    (aliases.length ? aliases : CLAUDE_FALLBACK_ALIASES).forEach((model) => d.models.add(model));
    if (table) {
      d.labels = {};
      d.aliases = { ...table.aliases };
      for (const alias of aliases) {
        const name = table.displayNames[table.aliases[alias]!];
        if (name) d.labels[alias] = name;
      }
    }
  },
  // Hermes has no `models` command. `hermes model` is an interactive picker;
  // its list (signed-in providers only) is read from the install's inventory,
  // with the provider cache as the fallback. Every id is `provider:model`, so
  // the choice keeps its provider. The configured model is `config get model
  // --json`'s `default` plus `provider` (`{"default":"gpt-6-astra","provider":"openai-codex",...}`).
  'hermes-inventory': async ({ harness, account, profileRoot, state: d }) => {
    const environment = nativeProfileEnvironment(account?.nativeProfile);
    const inventory = await discoverHermesModels(harness, account).catch(quiet('harness/accounts/model-catalog'));
    if (inventory) {
      adoptInventory(d, inventory);
    } else if (profileRoot) {
      try {
        for (const model of hermesCachedModels(await readFile(join(profileRoot, 'provider_models_cache.json'), 'utf8'))) d.models.add(model);
      } catch (error) { /* The cache is optional and only holds providers that have been fetched. */ swallowed('harness/accounts/model-catalog', error); }
    }
    try {
      if (!d.configured) {
        const parsed = JSON.parse(await vendorCommandText({ gate: harness, argv: ['config', 'get', 'model', '--json'], environment, deadlineMs: PROBE_DEADLINE_MS })) as { default?: unknown; provider?: unknown };
        const model = typeof parsed.default === 'string' ? parsed.default.trim() : '';
        const provider = typeof parsed.provider === 'string' ? parsed.provider.trim() : '';
        if (model) d.configured = provider ? `${provider}:${model}` : model;
      }
    } catch (error) { /* Keep account models. A missing config is not an empty catalog. */ swallowed('harness/accounts/model-catalog', error); }
  },
  'openclaw-inventory': async ({ harness, account, state: d }) => {
    const inventory = await discoverOpenClawModels(harness, account).catch(quiet('harness/accounts/model-catalog'));
    if (inventory) adoptInventory(d, inventory);
  },
  // Aider: the models of each provider it has a key for (aider-discovery.ts).
  'aider-providers': async ({ harness, account, state: d }) => {
    const found = await discoverAiderModels(harness, nativeAccountEnvironment(harness, account)).catch(quiet('harness/accounts/model-catalog'));
    if (!found) return;
    found.models.forEach((model) => d.models.add(model));
    d.labels = { ...d.labels, ...found.labels };
    if (found.connect.length) d.connect = found.connect;
  },
  // Copilot: the models its own server offers this account (`models.list`
  // on `copilot --headless`, which only its own sign-in may ask). The public
  // models.dev catalog, what Copilot offers anyone, only when that fails. It
  // has no `copilot models` command (github/copilot-cli#700, #1356, #236), so
  // no hardcoded list stands in for them.
  'copilot-server': async ({ account, state: d }) => {
    const own = await copilotAccountModels(nativeProfileEnvironment(account?.nativeProfile)).catch(quiet('harness/accounts/model-catalog'));
    const listed = copilotModelList(own, own ? undefined : modelsDevProvider(await modelsDevCache(), 'github-copilot'));
    // The account's own list is the whole truth; ids remembered from the
    // public catalog would offer models this plan refuses.
    if (own) d.models.clear();
    listed.models.forEach((model) => d.models.add(model));
    d.labels = { ...d.labels, ...listed.labels };
  },
  // Goose: its configured providers' models, and the rest to set up. A
  // provider that is another agent CLI (claude-code) lists that harness's own
  // models, so its sign-in carries over with nothing more to do.
  'goose-providers': async ({ harness, account, state: d }) => {
    const providers = await discoverGooseProviders(harness, nativeProfileEnvironment(account?.nativeProfile)).catch(quiet('harness/accounts/model-catalog'));
    if (!providers) return;
    // Goose answered, so its answer is the list. The models kept on the
    // account are what an EARLIER answer listed: left in, a provider no
    // longer configured (a key that shell had, this one has not) kept all its
    // models, and the first of them stayed Goose's default.
    d.models.clear();
    const modelsDev = await modelsDevCache();
    const labels = { ...d.labels };
    for (const provider of providers.filter((item) => item.configured)) {
      const drivenCommand = GOOSE_DRIVEN_HARNESSES[provider.id];
      const drivenHarness = drivenCommand ? localHarnessForCommand(drivenCommand) : undefined;
      if (drivenHarness) {
        const driven = await nativeModelCatalog(drivenHarness).catch(quiet('harness/accounts/model-catalog'));
        for (const model of driven?.models ?? []) {
          d.models.add(`${provider.id}/${model}`);
          const name = driven?.labels?.[model];
          if (name) labels[`${provider.id}/${model}`] = name;
        }
      } else {
        gooseModelsDevModels(modelsDev, provider.id).forEach((model) => d.models.add(model));
      }
    }
    d.labels = labels;
    d.connect = gooseConnect(providers);
  },
};

/** Copilot's models: the account's own list (`models.list`), else the
 * public catalog with `auto` first. `auto` is what every plan runs -- a Free
 * account with its chat spent lists it alone -- and the public catalog does
 * not list it: without it the first id there (gpt-5.6-sol) became the
 * default, and a Free plan refused every turn with "Model ... is not
 * available" whenever its own list could not be read (2026-11-24). */
export function copilotModelList(
  own: { models: string[]; labels: Record<string, string> } | undefined,
  publicList: { models: readonly string[]; labels: Record<string, string> } | undefined,
): { models: string[]; labels: Record<string, string> } {
  if (own) return own;
  return {
    models: ['auto', ...(publicList?.models ?? []).filter((model) => model !== 'auto')],
    labels: { auto: 'Auto', ...publicList?.labels },
  };
}

/** The catalog's `modelListFormat`: how a vendor's printed list is read. */
const PRINTED_MODEL_LIST: Readonly<Record<NonNullable<AiLocalHarnessDefinition['modelListFormat']>, (context: DiscoveryContext, printed: string) => Promise<void>>> = {
  // OpenCode and Kilo print only connected providers' models, each with its
  // price and (Kilo) whether it is free; the rest of what they know is
  // offered as a sign-in.
  'opencode-verbose': async ({ harness, profileRoot, state: d }, printed) => {
    const verbose = opencodeVerboseModels(printed);
    verbose.models.forEach((model) => d.models.add(model));
    d.free = verbose.free;
    d.modelInfo = verbose.modelInfo;
    // The model the vendor itself is set to (`model` in ~/.config/opencode/opencode.json), while it still offers it. Not read, a chat
    // started on whichever model sorts first (OpenCode's free `big-pickle`, on an account whose Go plan it never used).
    if (profileRoot) {
      const raw = await readFile(join(profileRoot, '.config', harness.command, `${harness.command}.json`), 'utf8').catch(quiet('harness/accounts/model-catalog'));
      let set: unknown;
      try { set = raw ? (JSON.parse(raw) as { model?: unknown }).model : undefined; } catch { set = undefined; } // fail-open-ok: a damaged config names no model
      if (typeof set === 'string' && verbose.models.includes(set)) d.configured ??= set;
    }
    d.connect = await discoverOpencodeConnect(harness, verbose.models);
  },
  // Pi prints a provider/model table; the generic reader cannot see a model
  // in it. Its other providers are signed in to inside Pi.
  'pi-table': async ({ harness, profileRoot, state: d }, printed) => {
    // Whatever the generic reader made of the table is not a model: it reads
    // the provider column. Left in the list, "openai-codex" came first and
    // was the default every Pi turn was started on (`--model openai-codex`:
    // "Model not found"). Only Pi's own rows are models.
    for (const misread of discoveredModelsFrom(printed)) d.models.delete(misread);
    for (const model of [...d.models]) if (model.startsWith('/')) d.models.delete(model);
    const piListed = piModels(printed);
    piListed.forEach((model) => d.models.add(model));
    const settings = profileRoot ? await readFile(join(profileRoot, 'settings.json'), 'utf8').catch(quiet('harness/accounts/model-catalog')) : undefined;
    d.configured ??= piConfiguredModel(settings, piListed);
    d.connect = piConnect(await discoverPiProviders(harness), piListed);
  },
};

async function nativeModelCatalogUncached(
  harness: AiLocalHarnessDefinition,
  account?: AiHarnessAccount,
  /** What a live session already offered: then no agent is started for it. */
  liveListed?: { models: string[]; labels: Record<string, string>; current?: string; efforts?: string[] },
  /** `offline`: start no vendor process (a hold after a failure). */
  run: { offline?: boolean; outcome?: DiscoveryOutcome; windows?: Readonly<Record<string, number>> } = {},
): Promise<ModelCatalogResult> {
  const d: DiscoveryState = { models: new Set(account?.models ?? []) };
  const { models } = d;
  const profileRoot = catalogProfileRoot(harness, account);
  const context: DiscoveryContext = { harness, account, profileRoot, liveListed, state: d };
  // Every vendor run below sits behind the background gate on its own; asked
  // once here, a signed-out profile starts nothing and says so.
  const mayRun = !run.offline && await mayRunInBackground(harness, nativeAccountEnvironment(harness, account));
  if (!run.offline && !mayRun && run.outcome) run.outcome.signedOut = true;
  // What the vendor's own state says, by the catalog's declared strategy.
  if (harness.modelStrategy && (mayRun || !SPAWNING_STRATEGIES.has(harness.modelStrategy))) await VENDOR_MODEL_DISCOVERY[harness.modelStrategy](context);
  // No list command, but the ACP session says (Cline: 318 models through its
  // own gateway, none of which ClikCode could offer before).
  const liveOnly = Boolean(liveListed && harness.acp?.liveModelList);
  if (harness.acp && harness.acp.listsModels !== false && (!harness.modelDiscoveryArgv || liveOnly) && (liveListed || mayRun)) {
    const listed = liveListed ?? await queryAcp(harness.acp.binary ?? harness.binary, [...harness.acp.argv, ...await acpProbeArgv(harness, account)], nativeProfileEnvironment(account?.nativeProfile),
      async (request) => {
        const session = await acpDiscoverySession(request);
        const efforts = harness.acp?.effortConfigId ? acpConfigOptionValues(session, harness.acp.effortConfigId) : [];
        return { ...acpSessionModels(session), ...(efforts.length ? { efforts } : {}) };
      }, undefined, { gate: harness, discovery: harness }).catch(quiet('harness/accounts/model-catalog'));
    if (listed?.models.length) {
      // A declared ACP model list is authoritative for ACP sessions. Keeping
      // persisted CLI ids alongside it can select an id this transport does
      // not accept after an upgrade (Cursor's `auto` vs `default[]`).
      if (harness.acp.listsModels === true) models.clear();
      listed.models.forEach((model) => models.add(model));
      d.labels = { ...d.labels, ...listed.labels };
      // Current only if listed: a model ClikCode set on the session is
      // reported back as current even when the plan refuses it (Kiro), and
      // added here it read as one the account's plan offers.
      if (listed.current && listed.models.includes(listed.current)) d.configured ??= listed.current;
    }
    if (listed?.efforts?.length) d.effortValues = listed.efforts;
  }
  if (harness.modelDiscoveryArgv && !liveOnly && mayRun) {
    const environment = nativeProfileEnvironment(account?.nativeProfile);
    try {
      const printed = await vendorCommandText({ gate: harness, argv: harness.modelDiscoveryArgv, environment, deadlineMs: PROBE_DEADLINE_MS });
      // A vendor whose list is not plain ids declares how to read it.
      if (harness.modelListFormat) await PRINTED_MODEL_LIST[harness.modelListFormat](context, printed);
      else {
        const listed = discoveredModelsFrom(printed);
        if (listed.length && harness.modelDiscoveryAuthoritative) models.clear();
        listed.forEach((model) => models.add(model));
      }
    } catch (error) { /* Keep configured/account models and the custom-ID option available. */ swallowed('harness/accounts/model-catalog', error); }
  }
  // Windows already read are kept: a live session's list reports none, and
  // re-reading them at every session start would start the vendor each time.
  if (run.windows && Object.keys(run.windows).length) d.windows = { ...run.windows };
  else if (harness.modelWindowArgv && mayRun) {
    try {
      const printed = await vendorCommandText({ gate: harness, argv: harness.modelWindowArgv, environment: nativeProfileEnvironment(account?.nativeProfile), deadlineMs: PROBE_DEADLINE_MS });
      const windows = modelWindowsFrom(printed);
      if (Object.keys(windows).length) d.windows = windows;
    } catch (error) { /* No windows: a share of the window stays unread, as before. */ swallowed('harness/accounts/model-catalog', error); }
  }
  if (d.configured) models.add(d.configured);
  return {
    ...(d.configured ? { configured: d.configured } : {}),
    models: [...models],
    ...(d.labels ? { labels: d.labels } : {}),
    ...(d.free?.length ? { free: d.free } : {}),
    ...(d.connect?.length ? { connect: d.connect } : {}),
    ...(d.effortValues?.length ? { effortValues: d.effortValues } : {}),
    ...(d.windows ? { windows: d.windows } : {}),
    ...(d.modelInfo ? { modelInfo: d.modelInfo } : {}),
    ...(d.aliases ? { aliases: d.aliases } : {}),
  };
}

/** The context window `model` (the vendor's default where none is chosen) has, as the vendor's
 * catalog states it (`modelWindowArgv`). Undefined where it states none. */
export async function catalogContextWindow(
  harness: AiLocalHarnessDefinition, account: AiHarnessAccount | undefined, model: string | null | undefined,
): Promise<number | undefined> {
  if (!harness.modelWindowArgv) return undefined;
  const catalog = await nativeModelCatalog(harness, account);
  const id = model || catalog.configured;
  return id ? catalog.windows?.[id] : undefined;
}

/** `modelWindowArgv`'s answer, `{models: [{model_id, context_window_tokens}]}` (kiro-cli 2.23
 * `chat --list-models --format json`), as model id to window. */
export function modelWindowsFrom(printed: string): Record<string, number> {
  let parsed: unknown;
  try { parsed = JSON.parse(printed.slice(Math.max(0, printed.indexOf('{')))); } catch { return {}; } // fail-open-ok: a list that is not JSON states no window
  const listed = (parsed as { models?: unknown })?.models;
  const windows: Record<string, number> = {};
  for (const entry of Array.isArray(listed) ? listed as Record<string, unknown>[] : []) {
    const id = entry?.model_id ?? entry?.model_name;
    const tokens = entry?.context_window_tokens;
    if (typeof id === 'string' && id && typeof tokens === 'number' && Number.isFinite(tokens) && tokens > 0) windows[id] = tokens;
  }
  return windows;
}

/** A harness whose effort levels depend on the model and which states them only over ACP (Droid,
 * Command Code: `reasoning_effort` / `effort` options re-listed after the model is set). */
export function acpEffortPerModel(harness: AiLocalHarnessDefinition): boolean {
  return Boolean(harness.acp?.effortConfigId && harness.acp.inheritCliOptions === false && harness.acp.listsModels !== false);
}

/** The effort levels `model` offers, as the agent lists them once that model is set on a session. The
 * discovery session is the reusable out-of-the-way one (acpDiscoverySession), under its own key so
 * choosing a model on it never changes what the catalog reads as the agent's default; the agent is
 * stopped when the question is answered. Undefined when the agent will not say. */
export async function acpModelEffortChoices(
  harness: AiLocalHarnessDefinition, account: AiHarnessAccount | undefined, model: string | null | undefined,
): Promise<{ values: string[]; default?: string } | undefined> {
  const effortConfigId = harness.acp?.effortConfigId;
  if (!harness.acp || !effortConfigId) return undefined;
  return queryAcp(harness.acp.binary ?? harness.binary, [...harness.acp.argv, ...await acpProbeArgv(harness, account)], nativeProfileEnvironment(account?.nativeProfile),
    async (request) => {
      const session = await acpDiscoverySession(request);
      let answer: Record<string, any> = session;
      const modelOption = Array.isArray(session.configOptions) ? session.configOptions.find((option: Record<string, any>) => (option?.id ?? option?.configId) === 'model') : undefined;
      const current = session.models?.currentModelId ?? modelOption?.currentValue;
      if (model && model !== current && typeof session.sessionId === 'string') {
        const updated = modelOption
          ? await request('session/set_config_option', { sessionId: session.sessionId, configId: 'model', value: model })
          : await request('session/set_model', { sessionId: session.sessionId, modelId: model });
        if (Array.isArray(updated?.configOptions)) answer = updated;
      }
      const values = acpConfigOptionValues(answer, effortConfigId);
      if (!values.length) return undefined;
      const option = (answer.configOptions as Record<string, any>[] | undefined)?.find((entry) => (entry?.id ?? entry?.configId) === effortConfigId);
      const fallback = typeof option?.currentValue === 'string' && values.includes(option.currentValue) ? option.currentValue : undefined;
      return { values, ...(fallback ? { default: fallback } : {}) };
    }, undefined, { gate: harness, discovery: harness });
}
