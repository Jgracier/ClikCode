/** Lock files that survive a killed process. A lock records its owner and is
 * kept fresh while held; one that stops being refreshed, or whose owner is
 * visibly gone, is broken rather than waited on forever. */

import { randomBytes } from 'node:crypto';
import { readFileSync, readlinkSync } from 'node:fs';
import { link, open, readdir, readFile, rename, stat, unlink, utimes, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { lifecycle, quiet, fallback } from '../../runtime/lifecycle-log.js';
import { ensurePrivateDirectory } from './files.js';
import { stateDirectory } from './paths.js';

class StateLockTimeoutError extends Error {
  constructor(lockPath: string, holder: string | undefined, heldMs: number) {
    super(`ClikCode could not lock its local state: a task in this process has held it for ${Math.round(heldMs / 1000)}s without finishing (${lockPath}${holder ? `, held by ${holder}` : ''}). `
      + 'Nothing was written.');
    this.name = 'StateLockTimeoutError';
  }
}

export function pidIsAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch (error) {
    // EPERM means the process exists but belongs to another user.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
  return !isZombie(pid);
}

/** A process that has exited but was not reaped (Linux state Z, or X while it is torn down) still answers kill(pid, 0). A
 * chat restarted in place (execve) cannot reap the children of the image it replaced, so each that exits stays a zombie
 * under it for the chat's life: measured 2026-12-24, 22 such children (node workers, claude, codex, ssh) under two resumed
 * chats on one machine, every one of them read as alive by every lock and liveness check that asked. */
function isZombie(pid: number): boolean {
  let stat: string;
  try {
    stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
  } catch {
    return false; // fallback-ok: no procfs (macOS), or the process is gone between the two reads: kill(0) already answered
  }
  const state = stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3);
  return state === 'Z' || state === 'X';
}

/** `pidns` is this process's pid namespace (Linux): a pid only means
 * something to a process in the same one. */
interface LockOwner { pid: number; host: string; nonce: string; at: string; pidns?: string }

type OwnerFileWriter = (path: string, contents: string, options: {
  encoding: 'utf8'; mode: number; flag: 'wx';
}) => Promise<void>;

/** Write an exclusively-created owner file without leaving a zero-byte file
 * when the open succeeds but the write fails (ENOSPC, quota, I/O error).
 * Exported so tests can reproduce that otherwise filesystem-specific split. */
export async function writeOwnerFile(path: string, contents: string, writer: OwnerFileWriter = writeFile): Promise<void> {
  try {
    await writer(path, contents, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  } catch (error) {
    await unlink(path).catch(quiet('session/store/locks'));
    throw error;
  }
}

/** Exported for tests only; production code never changes these. */
export const LOCK_TUNING = {
  /** A lock whose file has not been refreshed for this long is stale. */
  staleMs: 30_000,
  /** A lock file with no readable owner is stale this soon. A lock is
   * created with its owner already in it (createLock), so only an older
   * build -- open, then write -- shows one empty, for the moment between
   * the two steps; one that stays empty was left by a process killed
   * there, and waiting staleMs on it stood a VS Code send 30 s. */
  ownerlessStaleMs: 1_000,
  /** A holder refreshes its lock file's mtime this often... */
  heartbeatMs: 10_000,
  /** ...for at most this long. A holder stuck past it stops refreshing, and
   * is broken staleMs later rather than stalling every ClikCode forever. */
  maxHoldMs: 5 * 60_000,
  /** A waiter behind a live holder never gives up (a holder that is alive and
   * heartbeating is only slow, and a stuck one is broken by maxHoldMs +
   * staleMs); it records a 'lock.wait' event this often so the wait is
   * visible. It never proceeds unlocked. */
  waitNoticeMs: 10_000,
};

const lockQueues = new Map<string, Promise<unknown>>();

let ownPidNamespace: string | null | undefined;
function pidNamespace(): string | undefined {
  if (ownPidNamespace === undefined) {
    try { ownPidNamespace = readlinkSync('/proc/self/ns/pid'); } catch { /* fallback-ok: no pid namespace (not Linux): owners are judged by pid and host alone */ ownPidNamespace = null; }
  }
  return ownPidNamespace ?? undefined;
}

function parseLockOwner(raw: string): LockOwner | undefined {
  try {
    const parsed = JSON.parse(raw) as Partial<LockOwner>;
    return typeof parsed.pid === 'number' && typeof parsed.nonce === 'string' && typeof parsed.host === 'string'
      ? parsed as LockOwner : undefined;
  } catch {
    // fail-open-ok: malformed lock metadata cannot identify a live owner; age still governs stale-lock handling
    return undefined;
  }
}

/** A held lock is refreshed (heartbeat), so staleness is its file's age --
 * whatever host or pid namespace the holder is in. Two shortcuts: a lock
 * with no readable owner is stale after ownerlessStaleMs, and a holder this
 * process can see is dead (same host, same pid namespace, pid gone) is stale
 * at once. A pid that merely is not visible -- a holder in
 * another container -- says nothing; only the heartbeat does. An owner
 * written without `pidns` (an older build) is judged as one in ours. */
export async function lockLooksStale(lockPath: string, raw: string): Promise<boolean> {
  const age = await stat(lockPath).then((info) => Date.now() - info.mtimeMs).catch(quiet('session/store/locks'));
  if (age === undefined) return false; // Already gone; the open will simply succeed.
  if (age > LOCK_TUNING.staleMs) return true;
  const owner = parseLockOwner(raw);
  if (!owner) return age > LOCK_TUNING.ownerlessStaleMs;
  return ownerIsVisible(owner) && !pidIsAlive(owner.pid);
}

/** The owner's pid means the same process here: same host, same pid namespace. */
function ownerIsVisible(owner: LockOwner): boolean {
  return owner.host === hostname() && (owner.pidns === undefined || owner.pidns === pidNamespace());
}

/** Removes a stale lock without ever removing a fresh one.
 *
 * Unlinking by path is racy: two waiters both judge the lock stale, the first
 * unlinks and re-acquires, the second then unlinks the *fresh* lock. So
 * breakers take turns (`.breaking`, created exclusively, held for a few file
 * operations); the one whose turn it is re-checks that the file is still the
 * one judged -- same content, and, with `stillStale`, still stale (a holder
 * may have heartbeated since) -- then renames it aside and checks by inode
 * that what it took is that file, putting it back otherwise. Without turns,
 * a second breaker could take a fresh lock and fail to put it back (a third
 * waiter having created one meanwhile): two holders. */
export async function breakStaleLock(lockPath: string, observedRaw: string, stillStale?: (raw: string) => Promise<boolean>): Promise<void> {
  const breaking = `${lockPath}.breaking`;
  try {
    await (await open(breaking, 'wx', 0o600)).close();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return;
    // A breaker killed mid-turn leaves its marker; a live one holds it for
    // milliseconds.
    const age = await stat(breaking).then((info) => Date.now() - info.mtimeMs).catch(quiet('session/store/locks'));
    if (age !== undefined && age > LOCK_TUNING.staleMs) await unlink(breaking).catch(quiet('session/store/locks'));
    return;
  }
  try {
    const judged = await stat(lockPath).catch(quiet('session/store/locks'));
    const current = await readFile(lockPath, 'utf8').catch(quiet('session/store/locks'));
    if (!judged || current !== observedRaw) return;
    if (stillStale && !await stillStale(current)) return;
    const aside = `${lockPath}.${process.pid}.${randomBytes(6).toString('hex')}.stale`;
    try {
      await rename(lockPath, aside);
    } catch { /* fallback-ok: the lock is not broken when it cannot be set aside: the conservative answer */
      return; // Released meanwhile.
    }
    const taken = await stat(aside).catch(quiet('session/store/locks'));
    if (!taken || taken.ino !== judged.ino) await link(aside, lockPath).catch(quiet('session/store/locks'));
    await unlink(aside).catch(quiet('session/store/locks'));
    await sweepOrphanTemps(lockPath);
  } finally {
    await unlink(breaking).catch(quiet('session/store/locks'));
  }
}

/** Owner temp files (createLock) and set-aside copies a killed process left
 * beside this lock. A kill is what makes a lock stale, so its break is when
 * to look; a live attempt's temp lives for milliseconds, so a minute's age
 * never touches one in use. */
async function sweepOrphanTemps(lockPath: string): Promise<void> {
  const prefix = `${basename(lockPath)}.`;
  const names = await readdir(dirname(lockPath)).catch(fallback('session/store/locks', [] as string[]));
  await Promise.all(names.filter((name) => name.startsWith(prefix) && /\.\d+\.[0-9a-f]+\.(new|stale)$/.test(name)).map(async (name) => {
    const path = join(dirname(lockPath), name);
    const age = await stat(path).then((info) => Date.now() - info.mtimeMs).catch(quiet('session/store/locks'));
    if (age !== undefined && age > ORPHAN_TEMP_MS) await unlink(path).catch(quiet('session/store/locks'));
  }));
}
const ORPHAN_TEMP_MS = 60_000;

/** Cross-process mutual exclusion on `lockPath`, serialized in-process first so
 * one process never contends with itself. Not re-entrant: code that needs a
 * lock its caller already holds takes proof of it as a parameter instead
 * (StateLockHeld). Implicit re-entrancy (AsyncLocalStorage) was tried and
 * removed: promises started inside a locked section inherited the "held"
 * mark after the section had released, and sibling tasks in one chain ran
 * past each other. */
export async function withFileLock<T>(lockPath: string, run: () => Promise<T>, options: { fair?: boolean } = {}): Promise<T> {
  const previous = lockQueues.get(lockPath) ?? Promise.resolve();
  const result = queueTurn(lockPath, previous).then(() => holdFileLock(lockPath, run, options.fair === true));
  const settled = result.catch(quiet('session/store/locks'));
  lockQueues.set(lockPath, settled);
  void settled.then(() => { if (lockQueues.get(lockPath) === settled) lockQueues.delete(lockPath); });
  return result;
}

/** In-process holders currently inside `run()`, per lock, with when they began. */
const running = new Map<string, number>();

/** Waits for this process's earlier holder of `lockPath`. Waiting behind an
 * earlier task that is itself still queued for the file (a live holder in
 * another process, however slow) is never an error: that wait ends when the
 * holder finishes or is broken as stale. Only a task in THIS process that has
 * been inside `run()` longer than maxHoldMs + staleMs -- the point at which
 * another process would break its lock -- is stuck, and the queue fails
 * loudly rather than hang every write behind it. The clock runs only while
 * `run()` executes, so load on the machine or a slow foreign holder cannot
 * trip it. */
function queueTurn(lockPath: string, previous: Promise<unknown>): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const poll = setInterval(() => {
      const since = running.get(lockPath);
      const limit = LOCK_TUNING.maxHoldMs + LOCK_TUNING.staleMs;
      if (since !== undefined && Date.now() - since > limit) {
        clearInterval(poll);
        reject(new StateLockTimeoutError(lockPath, `this process (pid ${process.pid})`, Date.now() - since));
      }
    }, Math.max(10, Math.min(1_000, Math.floor((LOCK_TUNING.maxHoldMs + LOCK_TUNING.staleMs) / 4))));
    poll.unref?.();
    void previous.then(() => { clearInterval(poll); resolve(); });
  });
}

/** Resolves at a moment this process holds and awaits no file lock. A caller
 * that then replaces the process synchronously (execve) leaves no lock behind
 * under a pid that stays alive -- such a lock is trusted for minutes and stalls
 * every other ClikCode. */
export async function fileLocksIdle(): Promise<void> {
  while (lockQueues.size) await Promise.all([...lockQueues.values()]);
}

/** Whether this process holds, or is waiting for, any file lock right now. */
export function fileLocksHeld(): boolean {
  return lockQueues.size > 0;
}

/** Creates `lockPath` holding `mine`, or returns false if it exists. The
 * owner is written to a private temp file first and linked into place, so
 * the lock never exists without its owner: a process killed between
 * creating and writing it (open 'wx', then write) left an empty lock that
 * nobody could judge. Written per attempt, not once per wait: a link shares
 * the temp file's mtime, and a temp written before a long wait would make
 * the new lock look stale on arrival. */
async function createLock(lockPath: string, mine: string): Promise<boolean> {
  const temp = `${lockPath}.${process.pid}.${randomBytes(6).toString('hex')}.new`;
  await writeOwnerFile(temp, mine);
  try {
    await link(temp, lockPath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  } finally {
    await unlink(temp).catch(quiet('session/store/locks'));
  }
}

/** A lock held for as long as its holder wants it, not around one section
 * (withFileLock): a role one process on the machine takes, such as the
 * worker that runs the machine-wide guards (worker/guardian.ts). */
export interface Lease {
  /** Still this process's: not judged stale and taken over. */
  held(): Promise<boolean>;
  release(): Promise<void>;
}

/** Takes `lockPath` as a lease when it is free or stale, or returns undefined
 * when a live holder has it. Held, it is refreshed every heartbeatMs with no
 * maxHoldMs, so it is judged by the same rule as any lock (lockLooksStale):
 * a holder that dies or stops refreshing loses it. `outranks` may take it
 * from a live holder on this machine, by pid; that one finds out from held(). */
export async function tryLease(lockPath: string, outranks?: (holderPid: number) => Promise<boolean>): Promise<Lease | undefined> {
  await ensurePrivateDirectory(dirname(lockPath));
  const pidns = pidNamespace();
  const owner: LockOwner = { pid: process.pid, host: hostname(), nonce: randomBytes(12).toString('hex'), at: new Date().toISOString(), ...(pidns ? { pidns } : {}) };
  const mine = JSON.stringify(owner);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (await createLock(lockPath, mine)) return leaseOf(lockPath, mine);
    const raw = await readFile(lockPath, 'utf8').catch(quiet('session/store/locks'));
    if (raw === undefined) continue; // Released between the two calls.
    if (await lockLooksStale(lockPath, raw)) {
      await breakStaleLock(lockPath, raw, (current) => lockLooksStale(lockPath, current));
      continue;
    }
    const holder = parseLockOwner(raw);
    if (!outranks || !holder || !ownerIsVisible(holder) || !await outranks(holder.pid)) return undefined;
    await breakStaleLock(lockPath, raw);
  }
  return undefined;
}

function leaseOf(lockPath: string, mine: string): Lease {
  const held = async (): Promise<boolean> => (await readFile(lockPath, 'utf8').catch(quiet('session/store/locks'))) === mine;
  const heartbeat = setInterval(() => {
    void held().then((still) => {
      if (!still) { clearInterval(heartbeat); return undefined; }
      const now = new Date();
      return utimes(lockPath, now, now);
    }).catch(quiet('session/store/locks'));
  }, LOCK_TUNING.heartbeatMs);
  heartbeat.unref();
  return {
    held,
    release: async () => {
      clearInterval(heartbeat);
      if (await held()) await unlink(lockPath).catch(quiet('session/store/locks'));
    },
  };
}

/** A waiter's place in line for a fair lock: a file named by when it
 * arrived, holding its owner like the lock does, so a dead or stalled
 * waiter's place is judged exactly as a dead or stalled holder is. */
async function takeTicket(lockPath: string, mine: string): Promise<string> {
  const queue = `${lockPath}.queue`;
  await ensurePrivateDirectory(queue);
  const ticket = join(queue, `${String(Date.now()).padStart(15, '0')}.${process.pid}.${randomBytes(6).toString('hex')}`);
  await writeOwnerFile(ticket, mine);
  return ticket;
}

/** No live waiter arrived before `ticket`. Places left by a killed or
 * stalled waiter are removed on the way. */
async function firstInLine(ticket: string): Promise<boolean> {
  const queue = dirname(ticket);
  const own = basename(ticket);
  const names = (await readdir(queue).catch(fallback('session/store/locks', [] as string[]))).filter((name) => name < own).sort();
  for (const name of names) {
    const path = join(queue, name);
    const raw = await readFile(path, 'utf8').catch(quiet('session/store/locks'));
    if (raw === undefined) continue; // Left the line meanwhile.
    if (!await lockLooksStale(path, raw)) return false;
    await unlink(path).catch(quiet('session/store/locks'));
  }
  return true;
}

async function holdFileLock<T>(lockPath: string, run: () => Promise<T>, fair: boolean): Promise<T> {
  await ensurePrivateDirectory(dirname(lockPath));
  const pidns = pidNamespace();
  const owner: LockOwner = { pid: process.pid, host: hostname(), nonce: randomBytes(12).toString('hex'), at: new Date().toISOString(), ...(pidns ? { pidns } : {}) };
  const mine = JSON.stringify(owner);
  const started = Date.now();
  let holder: string | undefined;
  let lastNotice = started;
  // A fair lock is taken in arrival order. Waiters used to re-poll at random
  // with no line at all, so under load one could lose every race for many
  // times the fair wait (p99 26 s on the state lock while idle).
  let ticket = fair ? await takeTicket(lockPath, mine) : undefined;
  let ticketTouched = Date.now();
  try {
    for (;;) {
      const next = !ticket || await firstInLine(ticket);
      if (next && await createLock(lockPath, mine)) break;
      const raw = await readFile(lockPath, 'utf8').catch(quiet('session/store/locks'));
      if (raw !== undefined) {
        const other = parseLockOwner(raw);
        holder = other ? `pid ${other.pid} on ${other.host}` : undefined;
        if (await lockLooksStale(lockPath, raw)) {
          await breakStaleLock(lockPath, raw, (current) => lockLooksStale(lockPath, current));
          continue;
        }
      }
      // Proceeding without the lock would make the read-merge-write below
      // non-atomic and silently drop another terminal's work, and giving up on
      // a live holder ends a vendor turn over ClikCode's own bookkeeping. So
      // wait on: the holder is alive (heartbeat) or gets broken above.
      if (Date.now() - lastNotice >= LOCK_TUNING.waitNoticeMs) {
        lastNotice = Date.now();
        lifecycle('lock.wait', { lock: basename(lockPath), ms: lastNotice - started, waiting: true, ...(holder ? { holder } : {}) });
      }
      // A waiter's place is kept fresh like a held lock (its heartbeat).
      if (ticket && Date.now() - ticketTouched > LOCK_TUNING.heartbeatMs) {
        ticketTouched = Date.now();
        const now = new Date();
        await utimes(ticket, now, now).catch(quiet('session/store/locks'));
      }
      // The next in line looks often, so the lock is not left idle between
      // holders; the rest only wait for their turn.
      await new Promise((resolve) => setTimeout(resolve, ticket && next ? 2 + Math.floor(Math.random() * 3) : 8 + Math.floor(Math.random() * 12)));
    }
  } finally {
    // Out of line once it holds the lock (or gave up): the next may go.
    if (ticket) await unlink(ticket).catch(quiet('session/store/locks'));
    ticket = undefined;
  }
  // A wait anyone would notice is recorded with whoever held it: a send in
  // VS Code once stood 30 s with nothing saying what it waited for.
  const waitedMs = Date.now() - started;
  if (waitedMs >= 1_000) lifecycle('lock.wait', { lock: basename(lockPath), ms: waitedMs, ...(holder ? { holder } : {}) });
  // The heartbeat: a held lock's file stays fresh, so other processes judge
  // it by age alone (lockLooksStale) -- up to maxHoldMs.
  const heldSince = Date.now();
  const heartbeat = setInterval(() => {
    if (Date.now() - heldSince > LOCK_TUNING.maxHoldMs) { clearInterval(heartbeat); return; }
    void readFile(lockPath, 'utf8').then((current) => {
      if (current !== mine) { clearInterval(heartbeat); return undefined; }
      const now = new Date();
      return utimes(lockPath, now, now);
    }).catch(quiet('session/store/locks'));
  }, LOCK_TUNING.heartbeatMs);
  heartbeat.unref();
  running.set(lockPath, Date.now());
  try {
    return await run();
  } finally {
    running.delete(lockPath);
    clearInterval(heartbeat);
    // Only ever remove our own lock: if it was judged stale and replaced while
    // we ran, the file now belongs to someone else.
    const current = await readFile(lockPath, 'utf8').catch(quiet('session/store/locks'));
    if (current === mine) await unlink(lockPath).catch(quiet('session/store/locks'));
  }
}

/** Same path the single-file layout used, so an older build still running in
 * another terminal keeps excluding with this one during an upgrade. */
function stateLockPath(): string {
  return join(stateDirectory(), 'harness-state.json.lock');
}

declare const stateLockBrand: unique symbol;
/** Proof, passed down explicitly, that the caller holds the state lock. Only
 * withStateLock makes one. Functions that must run under the state lock
 * (transcript writes) take it as a parameter, so holding the lock
 * is checked by the compiler and nothing ever re-takes it. */
export type StateLockHeld = { readonly [stateLockBrand]: true };
const STATE_LOCK_HELD = Object.freeze({}) as StateLockHeld;

/** The one lock every index and transcript write runs under. */
export function withStateLock<T>(run: (held: StateLockHeld) => Promise<T>): Promise<T> {
  // Taken now: after the first await the stack no longer says who asked.
  const site = new Error().stack;
  return withFileLock(stateLockPath(), async () => {
    const started = Date.now();
    try {
      return await run(STATE_LOCK_HELD);
    } finally {
      // Every other window and worker waits while this is held: a long hold is named, so the
      // waits it causes (lock.wait) can be traced to what did it.
      const ms = Date.now() - started;
      if (ms >= LONG_HOLD_MS) lifecycle('lock.held', { lock: 'harness-state.json.lock', ms, by: holdSite(site) });
    }
  }, { fair: true });
}

const LONG_HOLD_MS = 500;

/** The callers that took the lock, nearest first: `writeState < persist < runTurn`. */
function holdSite(stack: string | undefined): string | undefined {
  // Named by function: bundled, every frame is in the same file.
  return stack?.split('\n').slice(1).map((line) => line.trim()).filter((line) => !/\bwith(State|File)Lock\b|[\\/]locks\.[jt]s/.test(line))
    .slice(0, 3).map((line) => line.replace(/^at /, '').replace(/ \(.*\)$/, '')).join(' < ') || undefined;
}
