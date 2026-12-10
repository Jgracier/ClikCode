/** Finding the chats a vendor CLI started outside ClikCode (its own listing, its session files): the slow half of /resume, shared and
 * cached so a picker that reopens does not start another. */
import { lifecycle, quiet } from '../../runtime/lifecycle-log.js';
import { inspectNativeHarnessForPicker } from '../../harness/transport/native/inspect.js';
import { discoverNativeSessions, lastSeenNativeSessions } from '../../session/discovery/cli-listing.js';
import { FS_SESSION_DISCOVERY } from '../../session/discovery/registry.js';
import { saveDiscoveryCache } from '../../session/discovery/cache.js';
import { acpDiscoveryDirectory } from '../../harness/accounts/acp-query.js';
import { type DiscoveredNativeSession } from '../../session/discovery/discovered-session.js';
import { adoptableNativeSessions } from '../../session/discovery/owned.js';
import type { AiHarnessAccount, AiLocalHarnessDefinition } from '../../harness/definition.js';
import type { HarnessState } from '../../session/model.js';
import { nativeProfileEnvironment } from '../../harness/transport/profile-environment.js';
import { allLocalHarnesses, localHarnessForCommand } from '../../runtime/lazy-bridge.js';

export type AdoptableNativeSession = {
  harness: AiLocalHarnessDefinition;
  item: DiscoveredNativeSession;
  accountId?: string;
};

/** Conversations that exist only inside a vendor's own history -- never
 * opened through ClikCode -- are otherwise invisible in /resume, which only
 * ever looked at ClikCode's own tracked sessions. Two mechanisms feed this,
 * because vendors expose their history in different ways: the vendor CLI's
 * own listing, for each harness whose catalog entry declares `discoverArgv`
 * (OpenCode, Kilo, Qwen Code, Goose, Kiro, Hermes, OpenClaw today), or its
 * on-disk session files read directly, for each harness in
 * FS_SESSION_DISCOVERY (Claude Code, Codex, Cursor, Pi). Neither list is
 * repeated here so it cannot go stale: a harness is wired by adding it there.
 *
 * Every one of those spawns a real vendor CLI (once per signed-in account
 * profile, each ended at LISTING_DEADLINE_MS, cli-listing.ts) or walks a
 * vendor's on-disk store, so this is slower than the rest of /resume by
 * orders of magnitude and must never be awaited before the picker is on
 * screen. */
async function discoverAdoptableSessions(
  state: HarnessState, workspace: string,
  /** Called once, early, with the vendor files plus what each CLI listed LAST
   * time -- so the list shows them at once instead of after the slowest CLI
   * (kilo takes 1.5-1.8s here). The real listings then replace them. */
  early?: (found: AdoptableNativeSession[]) => void,
): Promise<AdoptableNativeSession[]> {
  const discoveryProfiles = (harness: AiLocalHarnessDefinition): Array<AiHarnessAccount | undefined> => {
    const accounts = state.accounts.filter((item) => item.provider === harness.provider && item.status === 'ready');
    if (!accounts.length) return [undefined];
    const unique = new Map<string, AiHarnessAccount>();
    for (const account of accounts) unique.set(account.nativeProfile?.path ?? 'default', account);
    return [...unique.values()];
  };
  const discoverable = allLocalHarnesses().filter((harness) => harness.session?.discoverArgv);
  // The session ClikCode reads a model list from is its own, not the user's.
  const discovery = acpDiscoveryDirectory();
  // Not ClikCode's own threads (session/discovery/owned.ts).
  const profileOf = new Map(state.accounts.map((account) => [account.id, account.nativeProfile]));
  const notAdopted = (found: AdoptableNativeSession[]): Promise<AdoptableNativeSession[]> => adoptableNativeSessions(
    state, found.filter(({ item }) => item.workspace !== discovery),
    (accountId) => nativeProfileEnvironment(accountId ? profileOf.get(accountId) : undefined),
  );
  const seen = (async () => (await Promise.all(discoverable.map(async (harness) => {
    const profiles = discoveryProfiles(harness);
    if (profiles[0] === undefined) return [];
    return (await Promise.all(profiles.map(async (account) => (await lastSeenNativeSessions(harness, workspace, account?.nativeProfile?.path))
      .map((item) => ({ harness, item, accountId: account?.id }))))).flat();
  }))).flat())().catch(discoveryFailed('adoptable', [] as AdoptableNativeSession[]));
  const shell = (async () => (await Promise.all(discoverable.map(async (harness) => {
    // Only a vendor the user has signed in to through ClikCode. The listing
    // is a real run of the vendor's CLI, and a signed-out one does not just
    // fail: Kiro CLI's `chat --list-sessions` starts its own login, so every
    // /resume popped a Kiro sign-in for someone who never used Kiro. The
    // file-based discovery below only reads, so it keeps its default profile.
    const profiles = discoveryProfiles(harness);
    if (profiles[0] === undefined) return [];
    return (await Promise.all(profiles.map(async (account) => {
      const environment = nativeProfileEnvironment(account?.nativeProfile);
      const found = await discoverNativeSessions(harness, environment, workspace, account?.nativeProfile?.path, account);
      return found.map((item) => ({ harness, item, accountId: account?.id }));
    }))).flat();
  }))).flat())();
  const files = (async () => (await Promise.all(Object.entries(FS_SESSION_DISCOVERY).map(async ([command, discover]) => {
    const harness = localHarnessForCommand(command);
    if (!harness) return [];
    const inspection = await inspectNativeHarnessForPicker(harness);
    if (!inspection.installed) return [];
    return (await Promise.all(discoveryProfiles(harness).map(async (account) => {
      // Every folder, not just this one: a chat started in the vendor's own
      // CLI elsewhere was invisible unless ClikCode opened in that folder.
      // Its folder is on the row, and adopting it opens it there.
      const found = await discover('', nativeProfileEnvironment(account?.nativeProfile)).catch(discoveryFailed('discover', []));
      return found.map((item) => ({ harness, item, accountId: account?.id }));
    }))).flat();
  }))).flat())();
  // The two halves are independent and were awaited one after the other, so
  // the filesystem walk waited on six subprocesses that had nothing to do
  // with it. They run together now, and the cache is flushed once when both
  // are done rather than relying on whichever vendor discoverer happened to
  // save it on the way past.
  if (early) void Promise.all([seen, files]).then(async ([seenShell, fsDiscovered]) => early(await notAdopted([...seenShell, ...fsDiscovered])), quiet('tui/pickers/native-discovery'));
  const [shellDiscovered, fsDiscovered] = await Promise.all([shell, files]);
  await saveDiscoveryCache().catch(quiet('tui/pickers/session'));
  return notAdopted([...shellDiscovered, ...fsDiscovered]);
}

/** Indirection so tests can hold discovery open and observe the picker while
 * it is still pending. */
const NATIVE_SESSION_DISCOVERY = { run: discoverAdoptableSessions };

let nativeDiscoveryCache: { key: string; result: Promise<AdoptableNativeSession[]> } | undefined;

/** Passive discovery of vendor chats failing is not fatal to the list, but it is never silent: logged with where and why (the error's
 * kind and message, never chat text) and counted, then the empty answer. */
let discoveryFailures = 0;
export function discoveryFailed<T>(where: string, empty: T): (error: unknown) => T {
  return (error) => {
    discoveryFailures++;
    lifecycle('picker.discovery.failed', { where, failures: discoveryFailures, error: error instanceof Error ? `${error.name}: ${error.message}`.slice(0, 200) : String(error).slice(0, 200) });
    return empty;
  };
}

/** One discovery at a time for the same inputs -- a picker that reopens while
 * the last one is still running shares it rather than starting another.
 *
 * No longer held for a minute afterwards. File facts follow the directory's
 * mtime. A vendor CLI's own list is reused for two minutes (see
 * SEEN_LISTING_TTL_MS), then asked again. */
export function cachedAdoptableSessions(
  state: HarnessState, workspace: string, early?: (found: AdoptableNativeSession[]) => void,
): Promise<AdoptableNativeSession[]> {
  const key = [workspace, ...state.accounts.map((item) => `${item.id}:${item.nativeProfile?.path ?? ''}`).sort()].join('\u0000');
  const cached = nativeDiscoveryCache;
  if (cached && cached.key === key) return cached.result;
  const result = NATIVE_SESSION_DISCOVERY.run(state, workspace, early).catch(
    // fail-open-ok: discovery is passive enrichment of a list that is already
    // complete for ClikCode's own conversations. A vendor CLI that fails must
    // not take /resume down with it, and must not be cached as an answer. Logged and counted.
    discoveryFailed('cached', [] as AdoptableNativeSession[]),
  ).finally(() => {
    if (nativeDiscoveryCache?.result === result) nativeDiscoveryCache = undefined;
  });
  nativeDiscoveryCache = { key, result };
  return result;
}
