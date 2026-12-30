/** What is queued in a chat waits while every account of its provider is out of usage, rather than running
 * one turn after another into the same refusal (2026-12-23 03:16: seven background-agent notices, each failed
 * on spent accounts). The queue, the rule and the state store are real; the turn itself is not run. */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AiHarnessAccount } from '../harness/definition.js';
import type { HarnessSession } from '../session/model.js';
import { readState } from '../session/state/read.js';
import { writeState } from '../session/state/write.js';
import { publishAccountReading } from '../session/state/account-readings.js';
import { queueWaitsForUsage } from '../session/exhaustion.js';
import { QUOTA_MARK_DEFAULT_MS } from '../harness/accounts/usage-reading.js';
import { waitsForQuota, type WorkerContext } from './worker-context.js';
import { ModelRefusedError, modelChoiceKey, modelHoldAfter, turnModelError } from '../turn/model-refusal.js';

const build = vi.hoisted(() => ({ installed: undefined as string | undefined }));
vi.mock('./registry.js', async (importOriginal) => ({ ...await importOriginal<typeof import('./registry.js')>(), currentWorkerBuild: () => build.installed }));

const { createWorkerQueue } = await import('./worker-queue.js');

const HOUR = 3_600_000;
const reading = (usedPct: number, resetsAt: number): AiHarnessAccount['usage'] =>
  ({ at: new Date().toISOString(), windows: [{ name: '5h', usedPct, resetsAt: new Date(resetsAt).toISOString() }] }) as AiHarnessAccount['usage'];
const account = (id: string, fields: Partial<AiHarnessAccount> = {}): AiHarnessAccount => ({
  id, provider: 'anthropic', label: id, authKind: 'vendor-cli', models: [], status: 'ready', credentialRef: 'native:claude', ...fields,
} as unknown as AiHarnessAccount);

describe('the rule: a queue waits only while its provider has no account that can take a turn', () => {
  const now = Date.now();
  it('waits until the soonest reset of its own spent accounts', () => {
    const wait = queueWaitsForUsage([account('a', { usage: reading(100, now + 2 * HOUR) }), account('b', { usage: reading(100, now + HOUR) }),
      account('c', { provider: 'openai', usage: reading(100, now + 0.5 * HOUR) })], 'anthropic', now);
    expect(wait?.until?.getTime()).toBe(now + HOUR);
  });
  it('does not wait while one account has usage, nor when none is signed in', () => {
    expect(queueWaitsForUsage([account('a', { usage: reading(100, now + HOUR) }), account('b', { usage: reading(20, now + HOUR) })], 'anthropic', now)).toBeUndefined();
    expect(queueWaitsForUsage([account('a', { status: 'needs_login', usage: reading(100, now + HOUR) } as Partial<AiHarnessAccount>)], 'anthropic', now)).toBeUndefined();
  });
  it('waits for the refusal mark to lapse when the vendor named no reset, and an account back only when all it spent is back', () => {
    const marked = account('a', { quotaState: 'exhausted', quotaExhaustedAt: new Date(now).toISOString() });
    expect(queueWaitsForUsage([marked], 'anthropic', now)?.until?.getTime()).toBe(now + QUOTA_MARK_DEFAULT_MS);
    const both = account('b', { usage: { at: new Date(now).toISOString(), windows: [{ name: '5h', usedPct: 100, resetsAt: new Date(now + HOUR).toISOString() }, { name: 'weekly', usedPct: 100, resetsAt: new Date(now + 48 * HOUR).toISOString() }] } as AiHarnessAccount['usage'] });
    expect(queueWaitsForUsage([both], 'anthropic', now)?.until?.getTime()).toBe(now + 48 * HOUR);
  });
  it('waits with no time only when a spent window named no reset: a new reading lifts it', () => {
    const balance = account('a', { usage: { at: new Date(now).toISOString(), windows: [{ name: 'credits', usedPct: 100 }] } as AiHarnessAccount['usage'] });
    expect(queueWaitsForUsage([balance], 'anthropic', now)).toEqual({});
  });
});

describe('the worker queue on spent accounts', () => {
  const saved = process.env.CLIKCODE_HOME;
  let root: string;
  let ctx: WorkerContext;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'cc-queue-usage-'));
    process.env.CLIKCODE_HOME = root;
  });
  afterEach(async () => {
    if (ctx?.usageWait) clearTimeout(ctx.usageWait);
    if (saved === undefined) delete process.env.CLIKCODE_HOME;
    else process.env.CLIKCODE_HOME = saved;
    await rm(root, { recursive: true, force: true });
  });

  it('holds the queued notices until an account can take them, keeping the worker up meanwhile', async () => {
    const spent = account('a', { usage: reading(100, Date.now() + HOUR) });
    const state = await readState();
    state.accounts.push(spent);
    const queuedTurns = [1, 2, 3].map((n) => ({ id: `n${n}`, text: `agent ${n} finished`, submittedAt: new Date(Date.now() + 1_000).toISOString(), kind: 'notification' as const, durable: true }));
    const session = { id: 's1', provider: 'anthropic', accountId: 'a', status: 'active', queuedTurns } as unknown as HarnessSession;
    state.sessions.push(session);
    await writeState(state);
    await publishAccountReading(spent);

    const runTurn = vi.fn(async () => undefined);
    const queueChanged = vi.fn();
    ctx = {
      sessionId: 's1', observer: { noteTurnSender: () => undefined }, agentSession: { notifications: [] },
      turnRunning: false, draining: false, shuttingDown: false, queuedUserTurn: false, stalledQueuedTurnId: undefined, usageWait: undefined,
      resumeWaiter: { pending: false },
      idle: { scheduleIdleExit: () => undefined },
      io: { currentSessionAndAccount: async () => ({ session }), broadcastQueueChanged: queueChanged, recordNotifications: async () => undefined },
      runTurn,
    } as unknown as WorkerContext;
    ctx.queue = createWorkerQueue(ctx);

    await ctx.queue.drainQueue();
    expect(runTurn).not.toHaveBeenCalled();
    expect(ctx.usageWait).toBeDefined();
    expect(waitsForQuota(ctx)).toBe(true);
    expect(queueChanged).toHaveBeenCalled();

    // The window came back: the next drain (the wait's own timer, or a turn's end) runs the head.
    await publishAccountReading({ id: 'a', usage: reading(10, Date.now() + 5 * HOUR) });
    await ctx.queue.drainQueue();
    expect(runTurn).toHaveBeenCalledTimes(1);
    expect(runTurn).toHaveBeenCalledWith(expect.objectContaining({ queuedTurnId: 'n1' }));
    expect(ctx.usageWait).toBeUndefined();
  });
});

describe('the worker queue after its model refused a turn for capacity', () => {
  const saved = process.env.CLIKCODE_HOME;
  let root: string;
  let ctx: WorkerContext;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'cc-queue-model-'));
    process.env.CLIKCODE_HOME = root;
  });
  afterEach(async () => {
    if (ctx?.usageWait) clearTimeout(ctx.usageWait);
    if (saved === undefined) delete process.env.CLIKCODE_HOME;
    else process.env.CLIKCODE_HOME = saved;
    await rm(root, { recursive: true, force: true });
  });

  const GATEWAY_PICK = { route: 'gateway', provider: 'gateway', model: 'subq-savant-1.4' };
  const held = (error: ModelRefusedError): WorkerContext['modelHold'] => ({ ...modelHoldAfter(error)!, of: modelChoiceKey(GATEWAY_PICK) });
  const queueOn = async (modelHold: WorkerContext['modelHold'], model = GATEWAY_PICK.model) => {
    const queuedTurns = [1, 2].map((n) => ({ id: `n${n}`, text: `chat ${n} finished`, submittedAt: new Date(Date.now() + 1_000).toISOString(), kind: 'notification' as const, durable: true }));
    const session = { id: 's1', route: 'gateway', provider: 'gateway', model, status: 'active', queuedTurns } as unknown as HarnessSession;
    const state = await readState();
    state.sessions.push(session);
    await writeState(state);
    const runTurn = vi.fn(async () => undefined);
    ctx = {
      sessionId: 's1', observer: { noteTurnSender: () => undefined }, agentSession: { notifications: [] },
      turnRunning: false, draining: false, shuttingDown: false, queuedUserTurn: false, stalledQueuedTurnId: undefined, usageWait: undefined, modelHold,
      resumeWaiter: { pending: false },
      idle: { scheduleIdleExit: () => undefined },
      io: { currentSessionAndAccount: async () => ({ session }), broadcastQueueChanged: vi.fn(), recordNotifications: async () => undefined },
      runTurn,
    } as unknown as WorkerContext;
    ctx.queue = createWorkerQueue(ctx);
    return runTurn;
  };

  it('waits for the time the model named, keeping the worker up for it, then runs the head', async () => {
    const runTurn = await queueOn(held(new ModelRefusedError('subq is paused for a moment', 429, 40)));
    await ctx.queue.drainQueue();
    expect(runTurn).not.toHaveBeenCalled();
    expect(waitsForQuota(ctx)).toBe(true);
    ctx.modelHold = { until: Date.now() - 1, of: modelChoiceKey(GATEWAY_PICK) };
    await ctx.queue.drainQueue();
    expect(runTurn).toHaveBeenCalledWith(expect.objectContaining({ queuedTurnId: 'n1' }));
    expect(ctx.modelHold).toBeUndefined();
  });

  it('with no time named (out of credit), waits without holding the worker up', async () => {
    const runTurn = await queueOn({ ...held(new ModelRefusedError('out of credit right now', 503))!, detail: 'Every provider is out of credit' });
    await ctx.queue.drainQueue();
    expect(runTurn).not.toHaveBeenCalled();
    expect(waitsForQuota(ctx)).toBe(false);
    // Said on the conversation, where the window and active_conversations read it.
    const saved = (await readState({ transcripts: ['s1'] })).sessions.find((item) => item.id === 's1');
    expect(saved?.queueWait).toEqual({ reason: 'model', detail: 'Every provider is out of credit' });
  });

  it('runs the notices waiting at its head as one turn, the others taken out with it', async () => {
    const runTurn = await queueOn(undefined);
    await ctx.queue.drainQueue();
    expect(runTurn).toHaveBeenCalledTimes(1);
    expect(runTurn).toHaveBeenCalledWith(expect.objectContaining({ queuedTurnId: 'n1', foldedQueuedTurnIds: ['n2'], text: 'chat 1 finished\n\nchat 2 finished' }));
  });

  it('hands its queue to a successor on the installed build when it runs an older one and nobody is attached', async () => {
    const runTurn = await queueOn(undefined);
    const shutdown = vi.fn(async () => undefined);
    Object.assign(ctx, { spawnedBuild: 'program-old', shutdown });
    Object.assign(ctx.observer, { attachedCount: 0 });
    build.installed = 'program-new';
    try {
      await ctx.queue.drainQueue();
    } finally {
      build.installed = undefined;
    }
    expect(runTurn).not.toHaveBeenCalled();
    expect(ctx.queueHandover).toBe(true);
    expect(shutdown).toHaveBeenCalledWith('replaced by a newer ClikCode build');
  });

  it('holds nothing once the chat runs on another model', async () => {
    const runTurn = await queueOn(held(new ModelRefusedError('out of credit right now', 503)), 'auto');
    await ctx.queue.drainQueue();
    expect(runTurn).toHaveBeenCalledWith(expect.objectContaining({ queuedTurnId: 'n1' }));
    expect(ctx.modelHold).toBeUndefined();
  });
});

describe('a failed agent turn\'s error', () => {
  it('keeps a capacity refusal\'s status and retry time, and nothing else is one', () => {
    const paused = turnModelError('paused', { statusCode: 429, retryAfter: 30 });
    expect(paused).toBeInstanceOf(ModelRefusedError);
    expect(modelHoldAfter(paused, 1_000)).toEqual({ until: 31_000 });
    expect(modelHoldAfter(turnModelError('no credit', { statusCode: 503 }))).toEqual({});
    expect(modelHoldAfter(turnModelError('spent', { statusCode: 429, errorKind: 'quota' }))).toBeUndefined();
    expect(modelHoldAfter(turnModelError('bad request', { statusCode: 400 }))).toBeUndefined();
    expect(modelHoldAfter(new Error('paused'))).toBeUndefined();
  });
});

describe('completion updates in the worker queue', () => {
  const saved = process.env.CLIKCODE_HOME;
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'cc-queue-updates-'));
    process.env.CLIKCODE_HOME = root;
  });
  afterEach(async () => {
    if (saved === undefined) delete process.env.CLIKCODE_HOME;
    else process.env.CLIKCODE_HOME = saved;
    await rm(root, { recursive: true, force: true });
  });

  it('drops, unrun, the updates queued for a chat that no longer holds the Orchestrator role', async () => {
    const at = new Date(Date.now() + 1_000).toISOString();
    const queuedTurns = [
      { id: 'u1', text: '[ClikCode] Chat finished: "x" (chat-x) done.', submittedAt: at, kind: 'notification' as const, durable: true, about: 'chat-x' },
      { id: 'n1', text: 'a shell finished', submittedAt: at, kind: 'notification' as const, durable: true },
    ];
    const state = await readState();
    state.sessions.push({ id: 's1', provider: 'anthropic', status: 'active', queuedTurns } as unknown as HarnessSession);
    await writeState(state);
    const current = async () => ({ session: (await readState({ transcripts: [] })).sessions.find((item) => item.id === 's1')! });
    const runTurn = vi.fn(async () => undefined);
    const ctx = {
      sessionId: 's1', observer: { noteTurnSender: () => undefined }, agentSession: { notifications: [] },
      turnRunning: false, draining: false, shuttingDown: false, queuedUserTurn: false, stalledQueuedTurnId: undefined, usageWait: undefined,
      resumeWaiter: { pending: false },
      idle: { scheduleIdleExit: () => undefined },
      io: { currentSessionAndAccount: current, broadcastQueueChanged: vi.fn(), recordNotifications: async () => undefined },
      runTurn,
    } as unknown as WorkerContext;
    ctx.queue = createWorkerQueue(ctx);

    await ctx.queue.drainQueue();
    expect(runTurn).toHaveBeenCalledTimes(1);
    expect(runTurn).toHaveBeenCalledWith(expect.objectContaining({ queuedTurnId: 'n1', text: 'a shell finished' }));
    expect((await current()).session.queuedTurns?.map((item) => item.id)).toEqual(['n1']);
  });
});
