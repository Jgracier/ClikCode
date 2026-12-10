/** ClikCode cleans up what it leaves under its own state directory, so that
 * nothing it writes grows without bound and no other tool has to know about it.
 *
 * - `t/<conversation>/`: the temp directory every worker and everything its
 *   agent runs writes into (conversation-tmp.ts). MEASURED 2026-10-14: 2.4 GB
 *   and ~1,500 entries after a day of one agent's build loop, nothing ever
 *   removed. Entries older than three days go, unless a live process has one
 *   open or as its working directory (Linux, where /proc says so); where that
 *   cannot be told, only entries older than a week go. The conversation
 *   directories themselves stay: a tool that creates its temp file there
 *   fails if the directory is gone.
 * - `resource-notes/`: notes held for a next turn that never came. Advice
 *   from a week ago about memory is not advice.
 * - `io-guard-warnings/`: per-conversation warning timestamps older than a
 *   week, long past their rate limit.
 * - `workers/`: what workers that are gone left (registry.ts
 *   sweepWorkersDirectory) -- dead records, old handoff requests, unrefreshed
 *   leases, dead sockets, orphaned temps and start logs. Only graceful
 *   shutdown removed a record, so a killed worker's stayed for ever.
 *
 * It does not touch anything it did not make: vendor profiles, chat history,
 * and downloaded models are the user's. A sweep runs in the guardian worker
 * (guardian.ts) shortly after it takes the role and every six hours; a marker
 * keeps a sweep from running twice within the hour. */
import { lstat, readdir, readlink, rm, utimes, writeFile } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { lifecycle, fallback } from '../runtime/lifecycle-log.js';
import { stateDirectory } from '../session/store/paths.js';
import { sweepWorkersDirectory } from './registry.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const TMP_MAX_AGE_MS = 3 * DAY_MS;
/** When nothing can say whether a process is still using an entry. */
const TMP_MAX_AGE_BLIND_MS = 7 * DAY_MS;
const NOTE_MAX_AGE_MS = 7 * DAY_MS;
const SWEEP_INTERVAL_MS = 6 * 60 * 60 * 1000;
const SWEEP_MIN_GAP_MS = 60 * 60 * 1000;
const FIRST_SWEEP_DELAY_MS = 60_000;

/** Every path under `root` that a live process has open or as its working
 * directory; undefined where /proc cannot say (macOS, Windows). Processes of
 * other users are not visible, which errs toward removing -- only ever
 * something already three days old. Read asynchronously: a machine with
 * thousands of processes and open files held the worker's event loop for
 * the whole scan. */
export async function pathsInUse(root: string): Promise<string[] | undefined> {
  let pids: string[];
  try { pids = (await readdir('/proc')).filter((name) => /^\d+$/.test(name)); } catch { /* fallback-ok: no /proc: tmp is swept blind, with the longer age (TMP_MAX_AGE_BLIND_MS) */ return undefined; }
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
  const found = new Set<string>();
  const check = async (link: string): Promise<void> => {
    try {
      const target = await readlink(link);
      if (target.startsWith(prefix)) found.add(target);
    } catch { /* fail-open-ok: the process exited, or is not ours to see */ }
  };
  for (const pid of pids) {
    await check(`/proc/${pid}/cwd`);
    let fds: string[] = [];
    try { fds = await readdir(`/proc/${pid}/fd`); } catch { /* fail-open-ok: same */ }
    await Promise.all(fds.map((fd) => check(`/proc/${pid}/fd/${fd}`)));
  }
  return [...found];
}

function inUse(used: readonly string[], entry: string): boolean {
  return used.some((path) => path === entry || path.startsWith(`${entry}${sep}`));
}

async function directories(path: string): Promise<string[]> {
  try {
    return (await readdir(path, { withFileTypes: true })).filter((item) => item.isDirectory()).map((item) => item.name);
  } catch { /* fallback-ok: cleanup: a directory that cannot be listed is not swept */ return []; }
}

async function ageMs(path: string, now: number): Promise<number | undefined> {
  try { return now - (await lstat(path)).mtimeMs; } catch { /* fallback-ok: cleanup: an age that cannot be read is not removed */ return undefined; }
}

interface SweepOptions {
  now?: number;
  /** Test seam: what is in use under a root. */
  used?: (root: string) => string[] | undefined | Promise<string[] | undefined>;
  /** Sweep even if one ran within the hour. */
  force?: boolean;
}

export async function sweepState(options: SweepOptions = {}): Promise<{ ran: boolean; removed: number }> {
  const now = options.now ?? Date.now();
  const home = stateDirectory();
  const marker = join(home, 'state-sweep.last');
  const last = await ageMs(marker, now);
  if (!options.force && last !== undefined && last < SWEEP_MIN_GAP_MS) return { ran: false, removed: 0 };
  try {
    await writeFile(marker, String(now));
    await utimes(marker, new Date(now), new Date(now));
  } catch { /* fallback-ok: cleanup: the sweep does not run when its marker cannot be claimed */ return { ran: false, removed: 0 }; }

  let removed = 0;
  const remove = async (path: string): Promise<void> => {
    try { await rm(path, { recursive: true, force: true }); removed += 1; } catch { /* fail-open-ok: in use or already gone; the next sweep tries again */ }
  };

  const tmpRoot = join(home, 't');
  const used = await (options.used ?? pathsInUse)(tmpRoot);
  const maxAge = used ? TMP_MAX_AGE_MS : TMP_MAX_AGE_BLIND_MS;
  for (const conversation of await directories(tmpRoot)) {
    const dir = join(tmpRoot, conversation);
    let entries: string[] = [];
    try { entries = await readdir(dir); } catch { /* fallback-ok: cleanup: a directory that cannot be listed is not swept */ continue; }
    for (const name of entries) {
      const entry = join(dir, name);
      const age = await ageMs(entry, now);
      if (age === undefined || age < maxAge) continue;
      if (used && inUse(used, entry)) continue;
      await remove(entry);
    }
  }

  for (const root of ['resource-notes', 'io-guard-warnings']) {
    const path = join(home, root);
    try {
      for (const name of await readdir(path)) {
        const age = await ageMs(join(path, name), now);
        if (age !== undefined && age >= NOTE_MAX_AGE_MS) await remove(join(path, name));
      }
    } catch { /* fail-open-ok: this kind of state was never written */ }
  }

  removed += await sweepWorkersDirectory(now).catch(fallback('worker/state-sweep', 0));

  lifecycle('state.sweep', { removed });
  return { ran: true, removed };
}

/** The sweep on its schedule. Returns what stops it. */
export function startStateSweep(): () => void {
  const run = (): void => {
    void sweepState().catch((error: unknown) => lifecycle('state.sweep.error', { message: error instanceof Error ? error.message : String(error) }));
  };
  const first = setTimeout(run, FIRST_SWEEP_DELAY_MS);
  const every = setInterval(run, SWEEP_INTERVAL_MS);
  first.unref();
  every.unref();
  return () => { clearTimeout(first); clearInterval(every); };
}
