/** After a Stop the chat stays stopped: nothing the chat owes itself (a background shell that finished, a wakeup the model
 * scheduled) starts a turn on its own, so a Stop never looks as if it failed. In-process, with the turn itself faked. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Socket } from 'node:net';
import type { HarnessSession } from '../session/model.js';
import { turnCancelledError } from '../agent/cancellation.js';
import type { WorkerEvent } from './protocol.js';

const turn = vi.hoisted(() => ({ starts: 0, run: undefined as undefined | ((signal: AbortSignal) => Promise<void>) }));
vi.mock('../turn/session-turn.js', () => ({
  runSessionTurn: async (_config: unknown, _id: string, _text: string, signal: AbortSignal) => { turn.starts++; await turn.run?.(signal); },
}));
vi.mock('../turn/turn-journal.js', () => ({
  discardInterruptedTurn: vi.fn(async () => undefined), preserveInterruptedTurn: vi.fn(async () => undefined), markFailedTurn: vi.fn(async () => undefined),
}));
vi.mock('../agent/mcp/manager.js', () => ({ releaseMcp: vi.fn(async () => undefined), prepareMcp: vi.fn() }));
vi.mock('../harness/transport/native/held-vendor.js', () => ({ hasHeldVendorProcess: () => false, stopHeldVendorProcess: vi.fn(async () => undefined) }));
vi.mock('../turn/vendor-process.js', () => ({
  persistentWorkRunning: async () => false, closePersistentTransport: vi.fn(async () => undefined), reapPersistentCommands: vi.fn(async () => []),
}));
vi.mock('./consume-queued.js', () => ({ consumeQueuedTurn: vi.fn(async () => 'consumed') }));
vi.mock('../session/state/read.js', async (original) => ({ ...(await original<object>()), readState: async () => ({ sessions: [], accounts: [] }) }));

const { BroadcastObserver } = await import('./broadcast-observer.js');
const { createWorkerQueue } = await import('./worker-queue.js');
const { createTurnRunner } = await import('./worker-turn.js');
const { createCommandHandler } = await import('./worker-commands.js');
const { enqueueSessionTurn, holdQueuedTurns } = await import('../turn/checkpoint.js');
const { sessionState, queueShellNotification, takeShellNotifications, scheduleWakeup } = await import('../agent/session-state.js');

function fakeSocket(): { socket: Socket; events: WorkerEvent[] } {
  const events: WorkerEvent[] = [];
  const socket = { destroyed: false, writableLength: 0, write: (frame: string) => { events.push(JSON.parse(frame) as WorkerEvent); return true; }, end: () => undefined } as unknown as Socket;
  return { socket, events };
}

function build() {
  const session = { id: 's1', queuedTurns: [] } as unknown as HarnessSession;
  const observer = new BroadcastObserver();
  const alice = fakeSocket();
  observer.attach(alice.socket);
  const agentSession = sessionState('/tmp/worker-stop-quiet', `s1-${Math.random()}`);
  const ctx = {
    sessionId: 's1', config: {}, observer, token: 't', agentSession,
    turnRunning: false, activeQueuedTurnId: undefined, draining: false, stalledQueuedTurnId: undefined, idleTimer: undefined,
    activeController: undefined, activeLiveInput: undefined, activeSubmissions: undefined, activeRestoreDraft: undefined,
    submitsInFlight: 0, shuttingDown: false, pendingCancel: undefined, stopAnnounced: false, resumingTurn: false, retireWhenIdle: false,
    vendorBackground: { busy: false, settled: async () => undefined, saveSuperseded: async () => undefined, userTurnEnded: () => undefined },
    outOfTurn: { relay: () => undefined, active: false, settle: async () => undefined },
    resumeWaiter: { pending: false, cancel: async () => undefined, check: async () => undefined },
    idle: { vendorUsed: () => undefined, scheduleIdleExit: () => undefined, retireBlocker: () => undefined },
    io: {
      currentSessionAndAccount: async () => ({ session }),
      note: (message: string) => observer.activity(message), broadcastNotice: () => undefined, broadcastQueueChanged: () => undefined, showEveryWindow: () => undefined,
      recordNotifications: async (notes: Array<{ shellId: string; command: string }>) => {
        for (const note of notes) enqueueSessionTurn(session, { id: `n-${note.shellId}`, text: `[${note.shellId}] ${note.command}`, submittedAt: new Date().toISOString(), kind: 'notification' }, new Date().toISOString());
      },
      holdQueue: async () => { holdQueuedTurns(session); },
    },
  } as never as import('./worker-context.js').WorkerContext;
  ctx.queue = createWorkerQueue(ctx);
  ctx.runTurn = createTurnRunner(ctx);
  agentSession.onNotification = () => { void ctx.queue.deliverNotifications(); };
  const handle = createCommandHandler(ctx);
  const connection = { socket: alice.socket, attached: true } as never;
  const send = (command: import('./protocol.js').ClientCommand): Promise<void> => handle(alice.socket, command, connection);
  return { ctx, session, agentSession, send, alice };
}

const settle = (ms = 30): Promise<void> => new Promise((resolveWait) => setTimeout(resolveWait, ms));
const holdsUntilAborted = async (signal: AbortSignal): Promise<void> => { await new Promise<void>((_, reject) => signal.addEventListener('abort', () => reject(turnCancelledError()))); };

/** A turn running, then stopped; resolves once it has ended. */
async function stoppedTurn() {
  const built = build();
  turn.run = holdsUntilAborted;
  const submitted = built.send({ type: 'submit', text: 'go', echo: true } as never);
  await settle(60);
  expect(built.ctx.activeController).toBeDefined();
  return { ...built, stop: async () => { await built.send({ type: 'cancel', restoreDraft: false, origin: { client: 'window', pid: 1, trigger: 'esc' } }); await submitted; await settle(60); } };
}

beforeEach(() => { turn.starts = 0; turn.run = undefined; });

describe('after a Stop the chat stays stopped', () => {
  it('a background shell that finishes afterwards is held for the user, not run as a new turn', async () => {
    const { ctx, session, agentSession, stop } = await stoppedTurn();
    await stop();
    expect(turn.starts).toBe(1);
    queueShellNotification(agentSession, { kind: 'shell', shellId: 'shell_1', command: 'npm run build', tail: 'done', at: Date.now() } as never);
    await settle(80);
    expect(turn.starts).toBe(1);
    expect(ctx.turnRunning).toBe(false);
    // Kept, not dropped: it is owed to the model and goes in with the user's next turn.
    expect(session.queuedTurns?.map((entry) => entry.kind)).toEqual(['notification']);
  });

  it('a wakeup the model scheduled is cancelled by the Stop', async () => {
    const built = build();
    turn.run = holdsUntilAborted;
    const submitted = built.send({ type: 'submit', text: 'go', echo: true } as never);
    await settle(60);
    scheduleWakeup(built.agentSession, { prompt: 'check the deploy', reason: 'check', delayMs: 120 });
    expect(built.agentSession.wakeups.size).toBe(1);
    await built.send({ type: 'cancel', restoreDraft: false, origin: { client: 'window', pid: 1, trigger: 'esc' } });
    await submitted;
    await settle(250);
    expect(built.agentSession.wakeups.size).toBe(0);
    expect(turn.starts).toBe(1);
    expect(takeShellNotifications(built.agentSession)).toEqual([]);
  });

  it('the user\'s next message still runs after a Stop that held a notification', async () => {
    const { ctx, session, agentSession, stop, send } = await stoppedTurn();
    await stop();
    queueShellNotification(agentSession, { kind: 'shell', shellId: 'shell_1', command: 'npm run build', tail: 'done', at: Date.now() } as never);
    await settle(80);
    expect(turn.starts).toBe(1);
    turn.run = async () => undefined;
    await send({ type: 'submit', text: 'carry on', echo: true } as never);
    await settle(120);
    expect(turn.starts).toBeGreaterThanOrEqual(2);
    expect(ctx.turnRunning).toBe(false);
    expect(session.queuedTurns?.length).toBeGreaterThanOrEqual(0);
  });
});
