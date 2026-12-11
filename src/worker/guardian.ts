/** One worker on the machine runs the guards that watch the machine, not a
 * conversation: the memory guard (resource-guard.ts), the CPU guard
 * (cpu-guard.ts) and the state sweep (state-sweep.ts). Every worker used to run its own copy, idle or not, for
 * as long as it lived -- a memory sample every 2 s per worker (on macOS a
 * `sysctl` spawned per tick), of which only one ever acted, and a scan of
 * every process's open files per sweep.
 *
 * The role is a lease (session/store/locks.ts tryLease) in the workers
 * directory: the first worker to take it is the guardian, and when it exits
 * or stalls another takes it at its next look. A worker of the installed build
 * takes it from one of an older build (outranksHolder): a worker in a long turn
 * outlives an install by hours, and the machine was guarded by the old build
 * for all of them. */
import { connect } from 'node:net';
import { join } from 'node:path';
import { lifecycle, quiet } from '../runtime/lifecycle-log.js';
import { tryLease, type Lease } from '../session/store/locks.js';
import { holdResourceNote } from '../turn/resource-notes.js';
import { encodeFrame, type ClientCommand } from './protocol.js';
import { currentWorkerBuild, listWorkerRecords, liveWorkerRecords, workersDirectory } from './registry.js';

/** How often a worker that is not the guardian looks whether the role is
 * free, and the guardian checks it still holds it. */
const GUARDIAN_CHECK_MS = 10_000;

function guardianLeasePath(): string {
  return join(workersDirectory(), 'guardian.lease');
}

/** This worker runs the installed build, and the holder runs another and
 * started before it. The order of starting is what makes this one-way: two
 * builds in use at once never take the role back and forth. */
export async function outranksHolder(holderPid: number): Promise<boolean> {
  const records = await listWorkerRecords();
  const self = records.find((record) => record.pid === process.pid);
  const holder = records.find((record) => record.pid === holderPid);
  return Boolean(self?.build && holder && self.build === currentWorkerBuild() && holder.build !== self.build && holder.startedAt < self.startedAt);
}

interface GuardianOptions {
  /** Starts the machine-wide guards; returns what stops them. */
  guard: () => () => void;
  lockPath?: string;
  checkMs?: number;
}

/** Takes the guardian role when it is free, and runs `guard` for as long as
 * it is held. Returns what stops it (the lease is released). */
export function startGuardian(options: GuardianOptions): () => Promise<void> {
  const lockPath = options.lockPath ?? guardianLeasePath();
  let lease: Lease | undefined;
  let stopGuards: (() => void) | undefined;
  let checking = false;
  let stopped = false;
  const check = async (): Promise<void> => {
    if (checking || stopped) return;
    checking = true;
    try {
      if (lease) {
        if (await lease.held()) return;
        // Taken: this process stalled, or a worker of a newer build is there. The other one guards now.
        lifecycle('worker.guardian', { held: false });
        stopGuards?.();
        stopGuards = undefined;
        lease = undefined;
        return;
      }
      const taken = await tryLease(lockPath, outranksHolder);
      if (!taken) return;
      if (stopped) { await taken.release(); return; }
      lease = taken;
      lifecycle('worker.guardian', { held: true });
      stopGuards = options.guard();
    } finally {
      checking = false;
    }
  };
  void check().catch(quiet('worker/guardian'));
  const timer = setInterval(() => { void check().catch(quiet('worker/guardian')); }, options.checkMs ?? GUARDIAN_CHECK_MS);
  timer.unref();
  return async () => {
    stopped = true;
    clearInterval(timer);
    stopGuards?.();
    stopGuards = undefined;
    await lease?.release();
    lease = undefined;
  };
}

/** A note the guardian's guards have for another conversation: sent to its
 * worker, which delivers it as its own (resource-note-delivery.ts), or, with
 * no worker, kept for the conversation's next turn. */
export async function sendResourceNote(sessionId: string, note: string): Promise<void> {
  const record = (await liveWorkerRecords()).find((item) => item.sessionId === sessionId);
  if (!record) return holdResourceNote(sessionId, note);
  await new Promise<void>((resolveSent) => {
    const socket = connect(record.socketPath);
    const done = (): void => { clearTimeout(timer); socket.destroy(); resolveSent(); };
    const timer = setTimeout(done, 2_000);
    socket.on('connect', () => { socket.end(encodeFrame({ type: 'resource-note', token: record.token, note } satisfies ClientCommand)); });
    socket.on('close', done);
    socket.on('error', done);
  });
}
