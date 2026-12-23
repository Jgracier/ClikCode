import { afterEach, describe, expect, it } from 'vitest';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { liveWorkers, livePendingTurns, sessionActivity } from './liveness.js';
import { conversationRows } from './conversation-rows.js';
import { conversationState, turnFacts } from './conversation-state.js';
import type { HarnessSession } from './model.js';
import { ensureWorkersDirectory, listWorkerRecords, takeConversation, writeWorkerRecord } from '../worker/registry.js';

const previousHome = process.env.CLIKCODE_HOME;
let root: string | undefined;

afterEach(async () => {
  if (previousHome === undefined) delete process.env.CLIKCODE_HOME;
  else process.env.CLIKCODE_HOME = previousHome;
  if (root) await chmod(join(root, 'workers'), 0o700).catch(() => undefined); // fallback-ok: cleanup, the directory may not exist
  if (root) await rm(root, { recursive: true, force: true });
  root = undefined;
});

describe('liveWorkers reads the worker directory once', () => {
  it('is not known when the directory cannot be read, and a list says unknown rather than idle', async () => {
    root = await mkdtemp(join(tmpdir(), 'clikcode-live-unknown-'));
    process.env.CLIKCODE_HOME = root;
    await ensureWorkersDirectory();
    expect((await liveWorkers()).known).toBe(true);
    await chmod(join(root, 'workers'), 0o000);
    const workers = await liveWorkers();
    expect(workers.known).toBe(false);
    const now = new Date().toISOString();
    const session = { id: 'c1', route: 'gateway', status: 'active', createdAt: now, updatedAt: now, messages: [{ role: 'user', content: 'hi' }] } as unknown as HarnessSession;
    const [row] = conversationRows([session], { workerIsLive: workers.isLive, livenessKnown: workers.known });
    expect(row).toMatchObject({ liveness: 'unknown' });
    expect(row?.activity).toBeUndefined();
    const [knownRow] = conversationRows([session], { workerIsLive: workers.isLive, livenessKnown: true });
    expect(knownRow?.liveness).toBeUndefined();
  });


  it('reports only workers whose process is still alive', async () => {
    root = await mkdtemp(join(tmpdir(), 'clikcode-live-workers-'));
    process.env.CLIKCODE_HOME = root;
    await ensureWorkersDirectory();
    await writeWorkerRecord({
      sessionId: 'alive',
      pid: process.pid,
      socketPath: join(root, 'alive.sock'),
      token: 't',
      installationId: 'install',
      build: 'test',
      startedAt: new Date().toISOString(),
    });
    await takeConversation('alive', 'worker');
    await writeWorkerRecord({
      sessionId: 'dead',
      pid: 2_147_483_646,
      socketPath: join(root, 'dead.sock'),
      token: 't',
      installationId: 'install',
      build: 'test',
      startedAt: new Date().toISOString(),
    });
    const live = (await liveWorkers()).isLive;
    expect(live('alive')).toBe(true);
    expect(live('dead')).toBe(false);
    expect(live('chat-0')).toBe(false);
  });

  it('does not take a record for a live worker on its pid alone, and removes a record whose worker is gone', async () => {
    root = await mkdtemp(join(tmpdir(), 'clikcode-live-lease-'));
    process.env.CLIKCODE_HOME = root;
    await ensureWorkersDirectory();
    const base = { socketPath: join(root, 'x.sock'), token: 't', installationId: 'install', build: 'test', startedAt: new Date().toISOString() };
    // The pid is alive (this process: a reused pid), but no worker holds the conversation: the stuck
    // watchdog SIGKILLed it, and the record stayed with its runningTurn mark.
    await writeWorkerRecord({ ...base, sessionId: 'reused', pid: process.pid, runningTurn: { since: base.startedAt } });
    // A lease that is another process's: the record is an older worker's.
    await writeWorkerRecord({ ...base, sessionId: 'replaced', pid: process.pid + 1 });
    await takeConversation('replaced', 'worker');
    const workers = await liveWorkers();
    expect(workers.isLive('reused')).toBe(false);
    expect(workers.runningTurn('reused')).toBeUndefined();
    expect(workers.isLive('replaced')).toBe(false);
    const session = { id: 'reused', status: 'active' } as HarnessSession;
    expect(sessionActivity(session, workers.isLive, undefined, workers.isOpen, workers.runningTurn)).toBeUndefined();
    expect((await listWorkerRecords()).map((record) => record.sessionId)).toEqual([]);
  });
});

it('does not call a failed turn working when its worker remains open', () => {
  const now = new Date().toISOString();
  const session = {
    id: 'chat', status: 'active', pendingTurn: { prompt: 'go', startedAt: now, updatedAt: now, outputStarted: true, failedAt: now },
  } as HarnessSession;
  const marked = () => now;
  expect(sessionActivity(session, () => true, session.pendingTurn, () => false, marked)).toBe('idle');
  delete session.pendingTurn!.failedAt;
  expect(sessionActivity(session, () => true, session.pendingTurn, () => false, marked)).toBe('working');
});

describe('a chat whose turn is over but whose background work runs', () => {
  it('stays among the working ones, its agents counted, until the worker says the work is done', async () => {
    root = await mkdtemp(join(tmpdir(), 'clikcode-live-background-'));
    process.env.CLIKCODE_HOME = root;
    await ensureWorkersDirectory();
    const record = { sessionId: 'waiting', pid: process.pid, socketPath: join(root, 'w.sock'), token: 't', installationId: 'install', build: 'test', startedAt: new Date().toISOString() };
    await takeConversation('waiting', 'worker');
    await writeWorkerRecord({ ...record, background: { agents: 2, terminals: 1, since: '2026-10-17T10:00:00.000Z' } });
    const session = { id: 'waiting', status: 'active' } as HarnessSession;
    let workers = await liveWorkers();
    let pending = await livePendingTurns([session], workers.isLive, workers.background, workers.runningTurn);
    expect(pending.get('waiting')).toMatchObject({ startedAt: '2026-10-17T10:00:00.000Z' });
    expect(pending.get('waiting')?.subagents).toHaveLength(2);
    expect(pending.get('waiting')?.waitingOn).toBe('1 background command');
    expect(sessionActivity(session, workers.isLive, pending.get('waiting'), workers.isOpen, workers.runningTurn, workers.background)).toBe('working');
    await writeWorkerRecord(record);
    workers = await liveWorkers();
    pending = await livePendingTurns([session], workers.isLive, workers.background, workers.runningTurn);
    expect(pending.has('waiting')).toBe(false);
  });

  it('says what it waits on when the worker names the background commands, by pid', async () => {
    root = await mkdtemp(join(tmpdir(), 'clikcode-live-commands-'));
    process.env.CLIKCODE_HOME = root;
    await ensureWorkersDirectory();
    const record = { sessionId: 'spinning', pid: process.pid, socketPath: join(root, 's.sock'), token: 't', installationId: 'install', build: 'test', startedAt: new Date().toISOString() };
    await takeConversation('spinning', 'worker');
    await writeWorkerRecord({ ...record, background: { terminals: 1, since: '2026-10-17T10:00:00.000Z', commands: [{ pid: 3555608, label: 'node scripts/pre-push-related.mjs', startedAt: Date.now() - 32 * 3_600_000, cpuPercent: 100 }] } });
    const workers = await liveWorkers();
    expect(workers.background('spinning')?.commands?.[0]?.pid).toBe(3555608);
    const pending = await livePendingTurns([{ id: 'spinning', status: 'active' } as HarnessSession], workers.isLive, workers.background, workers.runningTurn);
    expect(pending.get('spinning')?.waitingOn).toBe('node scripts/pre-push-related.mjs · quiet 32h');
  });

  it('does not treat a stale pending journal as a live turn without the worker turn marker', async () => {
    root = await mkdtemp(join(tmpdir(), 'clikcode-idle-worker-'));
    process.env.CLIKCODE_HOME = root;
    await ensureWorkersDirectory();
    await takeConversation('idle', 'worker');
    await writeWorkerRecord({ sessionId: 'idle', pid: process.pid, socketPath: join(root, 'idle.sock'), token: 't', installationId: 'install', build: 'test', startedAt: new Date().toISOString() });
    const session = { id: 'idle', status: 'active', pendingTurn: { prompt: 'stale', startedAt: '2026-10-26T12:00:00.000Z', updatedAt: '2026-10-26T12:00:00.000Z', outputStarted: true } } as HarnessSession;
    const workers = await liveWorkers();
    const pending = await livePendingTurns([session], workers.isLive, workers.background, workers.runningTurn);
    expect(pending.has('idle')).toBe(false);
    expect(sessionActivity(session, workers.isLive, pending.get('idle'), workers.isOpen, workers.runningTurn)).toBe('idle');
  });

  it('says a running turn whose saved progress cannot be read is running and unreadable, not a turn that has done nothing', async () => {
    root = await mkdtemp(join(tmpdir(), 'clikcode-live-unreadable-'));
    process.env.CLIKCODE_HOME = root;
    await ensureWorkersDirectory();
    await takeConversation('locked', 'worker');
    const since = new Date(Date.now() - 5 * 60_000).toISOString();
    await writeWorkerRecord({ sessionId: 'locked', pid: process.pid, socketPath: join(root, 'l.sock'), token: 't', installationId: 'install', build: 'test', startedAt: since, runningTurn: { since } });
    await mkdir(join(root, 'sessions'), { recursive: true });
    const log = join(root, 'sessions', 'locked.jsonl');
    await writeFile(log, '');
    await chmod(log, 0o000);
    try {
      const session = { id: 'locked', status: 'active' } as HarnessSession;
      const workers = await liveWorkers();
      const pending = await livePendingTurns([session], workers.isLive, workers.background, workers.runningTurn);
      expect(pending.get('locked')).toMatchObject({ startedAt: since, unreadable: true });
      expect(conversationState({ updatedAt: since, turn: turnFacts(pending.get('locked')!) }, Date.now()).text).toBe('working 5m · its progress cannot be read');
    } finally {
      await chmod(log, 0o600);
    }
  });
});
