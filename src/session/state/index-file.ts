/** The state index file itself: parsing it, its version gate, and the single
 * cached copy every read shares. */

import { quiet, fallback } from '../../runtime/lifecycle-log.js';
import { readFile, readdir, stat, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type { AiHarnessAccount } from '../../harness/definition.js';
import type { HarnessDefaultSettings, HarnessState } from '../model.js';
import { cloneData } from '../store/data.js';
import { atomicWriteFile } from '../store/files.js';
import { cachedFile } from '../store/cached-file.js';
import { pidIsAlive } from '../store/locks.js';
import { resetSessionStoreCache } from '../store/records.js';
import { appendInvocations, freezeInvocation, loadInvocationLog, resetInvocationLogCache, rewriteInvocationLog, type Invocation, type InvocationLog, type InvocationRollup } from './invocations.js';
import { hydrateAccountModels, resetAccountModelsCache, storeAccountModels } from './model-lists.js';
import { hydrateAccountReadings, loadReadings, type Readings } from './account-readings.js';
import type { SessionMeta } from './merge.js';
import { HARNESS_STATE_VERSION, harnessIndexPath } from './paths.js';

export interface StateIndex {
  version: number;
  installationId: string;
  devicePublicKey?: Record<string, unknown>;
  accounts: AiHarnessAccount[];
  sessions: SessionMeta[];
  /** Conversations deleted on purpose, by id, with when (deletions.ts). A conversation is
   * never taken to be deleted for being absent from this list. */
  deletedSessions?: Record<string, string>;
  /** Every invocation on record, frozen and shared (invocations.ts). Stored in invocations.jsonl, not in index.json. */
  invocations: readonly Invocation[];
  invocationRollups: Record<string, InvocationRollup>;
  /** Newest `at` ever folded into a rollup; guards a re-import from double counting. */
  rolledThrough?: string;
  globalSettings: HarnessDefaultSettings;
  providerSettings: HarnessState['providerSettings'];
}

/** The index as a write stores it: index.json's part. The invocations go to the log on their own (InvocationChange). */
export type StoredIndex = Omit<StateIndex, 'invocations'>;

/** What a write does to the invocation log: add calls at its end -- every write but a rare one --
 * or replace it whole (a record changed or removed, old ones folded, a damaged file repaired). */
export type InvocationChange = { append: readonly Invocation[] } | { rewrite: readonly Invocation[] };

export class HarnessStateVersionError extends Error {
  constructor(found: number) {
    super(`Local ClikCode state is version ${found}, written by a newer ClikCode than this one (supports up to ${HARNESS_STATE_VERSION}). `
      + 'It can be read but not changed from here. Update ClikCode to continue.');
    this.name = 'HarnessStateVersionError';
  }
}

const HARNESS_STATE_STATS = { indexWrites: 0 };

function parseIndex(raw: string): StateIndex {
  const parsed = JSON.parse(raw) as Partial<StateIndex>;
  if (typeof parsed?.version !== 'number' || !Array.isArray(parsed.accounts) || !Array.isArray(parsed.sessions)) {
    throw new Error('unsupported local AI harness state');
  }
  return {
    ...parsed,
    // Only an index from before the log moved out (or one an older build
    // still running wrote) holds invocations; loadIndex folds them in.
    invocations: Array.isArray(parsed.invocations) ? parsed.invocations : [],
    invocationRollups: parsed.invocationRollups && typeof parsed.invocationRollups === 'object' ? parsed.invocationRollups : {},
  } as StateIndex;
}

/** The index file as stored: parsed once per version of it. */
const indexFile = cachedFile(harnessIndexPath, parseIndex);

/** The assembled index -- index.json, the invocation log, the model lists --
 * kept while none of its parts changed. Treated as immutable. */
let assembled: { file: StateIndex; log: InvocationLog; index: StateIndex; readings: Readings } | undefined;

async function assemble(file: StateIndex): Promise<StateIndex> {
  const log = await loadInvocationLog();
  const readings = await loadReadings();
  if (assembled && assembled.file === file && assembled.log === log && assembled.readings === readings) return assembled.index;
  let invocations = log.invocations;
  if (file.invocations.length) {
    const logged = new Set(invocations.map((invocation) => invocation.id));
    invocations = [...invocations, ...file.invocations.filter((invocation) => !logged.has(invocation.id)).map(freezeInvocation)];
  }
  const index = { ...file, accounts: hydrateAccountReadings(await hydrateAccountModels(file.accounts), readings), invocations };
  assembled = { file, log, index, readings };
  return index;
}

/** The merge base for a write, and the source for a read.
 *
 * Only a genuinely absent file means "nothing there". Any other failure must
 * NOT fall back to the caller's copy: that would replace the registry and erase
 * every other terminal's work. A damaged primary falls back to the backup
 * written beside it; if neither can be read the operation refuses. */
export async function loadIndex(): Promise<StateIndex | undefined> {
  let file: StateIndex | undefined;
  try {
    file = await indexFile.load();
  } catch (error) {
    try {
      file = parseIndex(await readFile(`${harnessIndexPath()}.bak`, 'utf8'));
    } catch (backupError) {
      if ((backupError as NodeJS.ErrnoException).code === 'ENOENT') throw error;
      throw backupError;
    }
  }
  return file ? assemble(file) : undefined;
}

/** Whether `next` adds, removes or reorders a conversation or an account
 * relative to `previous`: the changes a damaged index would be costly to lose. */
export function indexStructureChanged(previous: StoredIndex | undefined, next: StoredIndex): boolean {
  if (!previous) return true;
  const ids = (list: readonly { id: string }[]): string => list.map((item) => item.id).join('\n');
  return ids(previous.sessions) !== ids(next.sessions) || ids(previous.accounts) !== ids(next.accounts);
}

/** Writes the index and the files beside it, under the caller's state lock.
 * Its parts go first (the invocation log, the model lists), index.json last:
 * a record moved out of the index is always somewhere. Accounts come without
 * their usage readings (writeState): those are published on their own
 * (account-readings.ts), never here.
 *
 * `backup` also refreshes `index.json.bak`, loadIndex's fallback for a
 * damaged primary -- written atomically like the primary, and only when
 * asked (a structural change): copying it beside every field edit doubled
 * every index write for a file that is only read after damage. */
export async function storeIndex(index: StoredIndex, invocations: InvocationChange, options: { backup: boolean; durable?: boolean }): Promise<void> {
  const path = harnessIndexPath();
  if ('rewrite' in invocations) await rewriteInvocationLog(invocations.rewrite);
  else await appendInvocations(invocations.append);
  // index.json never holds the calls, whatever index is passed (a loaded one lists them).
  const { invocations: _logged, ...rest } = index as StoredIndex & { invocations?: unknown };
  const replacing = await indexFile.load().catch(quiet('session/state/index-file'));
  const file = { ...rest, accounts: await storeAccountModels(index.accounts, replacing?.accounts) };
  const raw = `${JSON.stringify(file)}\n`;
  // What is there already says the same: a rename would only wake every
  // list watching the directory, and the backup is no newer either.
  if (replacing && raw === indexFile.raw()) return;
  // A recency write (updatedAt, lastUsage) is still atomic, and a crash may
  // lose that one timestamp. It is not fsynced: fsync of the whole index was
  // 70-700 ms under the lock every window waits on.
  await atomicWriteFile(path, raw, { durable: options.durable !== false });
  HARNESS_STATE_STATS.indexWrites += 1;
  if (Date.now() - tempsSweptAt > TEMP_SWEEP_EVERY_MS) {
    tempsSweptAt = Date.now();
    await sweepDeadWriterTemps(path).catch(quiet('session/state/index-file'));
  }
  await indexFile.remember(raw, { ...cloneData(file), invocations: [] } as StateIndex);
  if (options.backup) await atomicWriteFile(`${path}.bak`, raw).catch(quiet('session/state/index-file'));
}

/** A writer killed mid-write leaves its `index.json.<pid>.<hex>.tmp` -- a
 * whole index each (717 KB of them were found). The daily sweep removes
 * stale temporaries too, but a day of them adds up; this looks while
 * writing anyway, at most every few minutes. Only a temp whose writer is
 * gone, and a minute old: a live write's lasts milliseconds. */
let tempsSweptAt = 0;
const TEMP_SWEEP_EVERY_MS = 5 * 60_000;
const DEAD_TEMP_MIN_AGE_MS = 60_000;

export async function sweepDeadWriterTemps(path: string, now = Date.now()): Promise<number> {
  const prefix = `${basename(path)}.`;
  let removed = 0;
  for (const name of await readdir(dirname(path)).catch(fallback('session/state/index-file', [] as string[]))) {
    const pid = name.startsWith(prefix) ? /^(\d+)\.[0-9a-f]+\.tmp$/.exec(name.slice(prefix.length))?.[1] : undefined;
    if (!pid || Number(pid) === process.pid || pidIsAlive(Number(pid))) continue;
    const temp = join(dirname(path), name);
    const info = await stat(temp).catch(quiet('session/state/index-file'));
    if (!info || now - info.mtimeMs < DEAD_TEMP_MIN_AGE_MS) continue;
    await unlink(temp).then(() => { removed += 1; }, fallback('session/state/index-file', undefined));
  }
  return removed;
}

export function resetHarnessStateCaches(): void {
  indexFile.reset();
  assembled = undefined;
  resetInvocationLogCache();
  resetAccountModelsCache();
  resetSessionStoreCache();
}
