/** What the vendors last said about each account's usage, kept beside the index rather than in it.
 *
 * A usage reading is a cache: every window re-asks within a minute, and losing the last one costs
 * one more question. It is written here, one account at a time (publishAccountReading), under this
 * file's own lock and without fsync -- never through writeState. Moving only where readings were
 * stored (2026-10-18) left every probe calling writeState twice, the stamp before it asks and the
 * reading after: the shared state lock, the index loaded, merged with 240 conversations and 11k
 * invocations, and stringified, to find index.json unchanged. On 2026-12-22 that was 174 of 354
 * state.write.slow events in two hours (832 ms median), every other window waiting on the lock.
 *
 * In memory nothing changes: `account.usage` and `account.usageCheckedAt` are where they were,
 * hydrated onto each account as the index is read. index.json never holds them (withoutReadings);
 * an older build may still write them there, and the newer of the two copies wins. */

import { quiet } from '../../runtime/lifecycle-log.js';
import { join } from 'node:path';
import type { AiHarnessAccount } from '../../harness/definition.js';
import { cachedFile } from '../store/cached-file.js';
import { sameData } from '../store/data.js';
import { atomicWriteFile } from '../store/files.js';
import { withFileLock } from '../store/locks.js';
import { stateDirectory } from '../store/paths.js';

type Reading = Pick<AiHarnessAccount, 'usage' | 'usageCheckedAt'>;
export type Readings = Readonly<Record<string, Reading>>;

function readingsPath(): string {
  return join(stateDirectory(), 'account-usage.json');
}

const readingsFile = cachedFile<Readings>(readingsPath, (raw) => {
  const parsed = JSON.parse(raw) as { accounts?: unknown };
  return parsed?.accounts && typeof parsed.accounts === 'object' ? parsed.accounts as Readings : {};
});

const EMPTY: Readings = {};

export async function loadReadings(): Promise<Readings> {
  // fail-open-ok: a damaged readings file costs one usage probe per account, nothing else.
  return (await readingsFile.load().catch(quiet('session/state/account-readings'))) ?? EMPTY;
}

const time = (at: string | undefined): number => {
  const parsed = Date.parse(at ?? '');
  return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
};

/** Each field from whichever reading is newer. */
function newer(left: Reading | undefined, right: Reading | undefined): Reading {
  const usage = time(right?.usage?.at) > time(left?.usage?.at) ? right?.usage : left?.usage;
  const checked = time(right?.usageCheckedAt) > time(left?.usageCheckedAt) ? right?.usageCheckedAt : left?.usageCheckedAt;
  return { ...(usage ? { usage } : {}), ...(checked ? { usageCheckedAt: checked } : {}) };
}

/** Accounts as read, with their readings: each field from whichever copy is newer. */
export function hydrateAccountReadings(accounts: readonly AiHarnessAccount[], readings: Readings): AiHarnessAccount[] {
  if (readings === EMPTY) return accounts as AiHarnessAccount[];
  return accounts.map((account) => {
    const stored = readings[account.id];
    return stored ? { ...account, ...newer(account, stored) } : account;
  });
}

/** An account without its reading: what index.json holds, and what a write compares. */
export function withoutReading(account: AiHarnessAccount): AiHarnessAccount {
  if (account.usage === undefined && account.usageCheckedAt === undefined) return account;
  const { usage: _usage, usageCheckedAt: _checked, ...rest } = account;
  return rest as AiHarnessAccount;
}

/** Stores this account's reading as it is on the account now, beside the index, for every window.
 * Its own lock and no fsync: a 16 KB file, held for one read and one write. Newest per field wins,
 * so a window publishing an older reading cannot replace a newer one. */
export async function publishAccountReading(account: Pick<AiHarnessAccount, 'id' | 'usage' | 'usageCheckedAt'>): Promise<void> {
  const path = readingsPath();
  await withFileLock(`${path}.lock`, async () => {
    const stored = await loadReadings();
    const next = newer(stored[account.id], account);
    if (sameData(stored[account.id], next)) return;
    const readings = { ...stored, [account.id]: next };
    const raw = JSON.stringify({ accounts: readings });
    await atomicWriteFile(path, raw, { durable: false });
    await readingsFile.remember(raw, readings);
  });
}
