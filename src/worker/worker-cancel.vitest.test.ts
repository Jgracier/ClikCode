/** Stop and the terminal event, at the worker: the one place that knows
 * whether a turn is running. In-process, with the turn itself faked. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Socket } from 'node:net';
import type { HarnessSession } from '../session/model.js';
import { turnCancelledError } from '../agent/cancellation.js';
import type { WorkerEvent } from './protocol.js';

const turn = vi.hoisted(() => ({
  run: undefined as undefined | ((signal: AbortSignal) => Promise<void>),
  signals: [] as AbortSignal[],
  checkpoint: undefined as undefined | { close: () => Promise<void> },
}));
vi.mock('../turn/session-turn.js', () => ({
  runSessionTurn: async (_config: unknown, _id: string, _text: string, signal: AbortSignal, options: { onCheckpoint?: (checkpoint: unknown) => void } = {}) => {
    turn.signals.push(signal);
    if (turn.checkpoint) options.onCheckpoint?.(turn.checkpoint);
    await turn.run?.(signal);
  },
}));
vi.mock('../turn/turn-journal.js', () => ({
  discardInterruptedTurn: vi.fn(async () => undefined), preserveInterruptedTurn: vi.fn(async () => undefined), markFailedTurn: vi.fn(async () => undefined),
}));
vi.mock('../agent/mcp/manager.js', () => ({ releaseMcp: vi.fn(async () => undefined), prepareMcp: vi.fn() }));
vi.mock('../harness/transport/native/held-vendor.js', () => ({ hasHeldVendorProcess: () => false, stopHeldVendorProcess: vi.fn(async () => undefined) }));
const vendor = vi.hoisted(() => ({ running: false, reaped: [] as Array<{ command: { pid: number; label: string }; reason: string; kill: { how: string } }>, calls: [] as string[] }));
vi.mock('../turn/vendor-process.js', () => ({
  persistentWorkRunning: async () => vendor.running, closePersistentTransport: vi.fn(async () => { vendor.calls.push('close'); }), leavePersistentTransport: vi.fn(async () => { vendor.calls.push('leave'); }),
  reapPersistentCommands: vi.fn(async (_id: string, which: string, reason: string) => { vendor.calls.push(`reap:${which}:${reason}`); return vendor.reaped; }),
}));
const logged = vi.hoisted(() => [] as Array<[string, Record<string, unknown>]>);
vi.mock('../runtime/lifecycle-log.js', async (original) => ({ ...(await original<object>()), lifecycle: (event: string, fields: Record<string, unknown> = {}) => { logged.push([event, fields]); } }));
vi.mock('./consume-queued.js', () => ({ consumeQueuedTurn: vi.fn(async () => undefined) }));

const { BroadcastObserver } = await import('./broadcast-observer.js');
const { createWorkerQueue } = await import('./worker-queue.js');
const { createTurnRunner } = await import('./worker-turn.js');
const { createCommandHandler } = await import('./worker-commands.js');

// A command entry: the worker never drains one (a window runs it), so a turn's end here starts no further turn the mocked store would never consume.
const session = { id: 's1', queuedTurns: [{ id: 'q1', text: 'hello', kind: 'command' }] } as unknown as HarnessSession;

function fakeSocket(): { socket: Socket; events: WorkerEvent[] } {
  const events: WorkerEvent[] = [];
  const socket = { destroyed: false, writableLength: 0, write: (frame: string) => { events.push(JSON.parse(frame) as WorkerEvent); return true; }, end: () => undefined } as unknown as Socket;
  return { socket, events };
}

function build(options: { sessionReadMs?: number; sessionFails?: boolean } = {}) {
  const observer = new BroadcastObserver();
  const alice = fakeSocket();
  observer.attach(alice.socket);
  const ctx = {
    sessionId: 's1', config: {}, observer, token: 't', agentSession: { notifications: [], wakeups: new Map() },
    turnRunning: false, activeQueuedTurnId: undefined, draining: false, stalledQueuedTurnId: undefined, idleTimer: undefined,
    activeController: undefined, activeLiveInput: undefined, activeSubmissions: undefined, activeRestoreDraft: undefined,
    submitsInFlight: 0, shuttingDown: false, pendingCancel: undefined, stopAnnounced: false, resumingTurn: false, retireWhenIdle: false,
    vendorBackground: { busy: false, settled: async () => undefined, saveSuperseded: async () => undefined, userTurnEnded: () => undefined },
    outOfTurn: { relay: () => undefined, active: false, settle: async () => undefined },
    resumeWaiter: { pending: false, cancel: async () => undefined, check: async () => undefined },
    idle: { vendorUsed: () => undefined, scheduleIdleExit: () => undefined, retireBlocker: () => undefined },
    io: {
      currentSessionAndAccount: async () => {
        if (options.sessionReadMs) await new Promise((resolveRead) => setTimeout(resolveRead, options.sessionReadMs));
        if (options.sessionFails) throw new Error('conversation not found');
        return { session };
      },
      note: (message: string) => observer.activity(message), broadcastNotice: () => undefined, broadcastQueueChanged: () => undefined, showEveryWindow: () => undefined, recordNotifications: async () => undefined, holdQueue: async () => undefined,
    },
  } as never as import('./worker-context.js').WorkerContext;
  ctx.queue = createWorkerQueue(ctx);
  ctx.runTurn = createTurnRunner(ctx);
  const handle = createCommandHandler(ctx);
  const connection = { socket: alice.socket, attached: true } as never;
  const send = (command: import('./protocol.js').ClientCommand, from = alice.socket): Promise<void> => handle(from, command, connection);
  const types = (): string[] => alice.events.map((event) => event.type);
  return { ctx, send, alice, types };
}

const settle = (ms = 30): Promise<void> => new Promise((resolveWait) => setTimeout(resolveWait, ms));
const waitForTurnEnd = (types: () => string[]): Promise<void> => vi.waitFor(() => {
  expect(types().filter((type) => type === 'waiting-stop')).toHaveLength(1);
}, { timeout: 5_000 });

beforeEach(() => { turn.run = undefined; turn.signals = []; turn.checkpoint = undefined; vendor.running = false; vendor.reaped = []; vendor.calls = []; });

describe('a Stop before the turn has started', () => {
  it('aborts the turn the moment it starts, and ends it cancelled with the draft restored', async () => {
    const { ctx, send, alice, types } = build({ sessionReadMs: 40 });
    turn.run = async (signal) => { if (signal.aborted) throw turnCancelledError(); await new Promise<void>((_, reject) => signal.addEventListener('abort', () => reject(turnCancelledError()))); };
    // The submit is still reading the conversation when the Stop arrives.
    const submitted = send({ type: 'submit', text: 'hello', echo: true, queuedTurnId: 'q1' } as never);
    await settle(5);
    expect(ctx.activeController).toBeUndefined();
    await send({ type: 'cancel', restoreDraft: true });
    await submitted;
    await waitForTurnEnd(types);
    expect(types()).toContain('stopping');
    expect(alice.events.some((event) => event.type === 'restore-draft' && event.text === 'hello')).toBe(true);
    expect(alice.events.filter((event) => event.type === 'waiting-stop')).toEqual([{ type: 'waiting-stop', stopped: true, turn: { queuedTurnId: 'q1', turnId: expect.any(String) } }]);
    expect(ctx.turnRunning).toBe(false);
    expect(ctx.pendingCancel).toBeUndefined();
  });

  it('repeated Stops are idempotent and keep the first draft decision', async () => {
    const { ctx, send, alice, types } = build({ sessionReadMs: 40 });
    turn.run = async (signal) => { if (signal.aborted) throw turnCancelledError(); };
    const submitted = send({ type: 'submit', text: 'hello', echo: true, queuedTurnId: 'q1' } as never);
    await settle(5);
    await send({ type: 'cancel', restoreDraft: false });
    await send({ type: 'cancel', restoreDraft: true });
    await send({ type: 'cancel', restoreDraft: true });
    await submitted;
    await waitForTurnEnd(types);
    expect(types().filter((type) => type === 'stopping')).toHaveLength(1);
    expect(alice.events.some((event) => event.type === 'restore-draft')).toBe(false);
    expect(types().filter((type) => type === 'waiting-stop')).toHaveLength(1);
    expect(ctx.turnRunning).toBe(false);
  });

  it('is told the Stop had nothing to end when the submit is rejected', async () => {
    const { ctx, send, alice, types } = build({ sessionReadMs: 30, sessionFails: true });
    const submitted = send({ type: 'submit', text: 'hello', echo: true, queuedTurnId: 'q1' } as never);
    await settle(5);
    await send({ type: 'cancel', restoreDraft: false });
    await submitted;
    expect(types()).toContain('submit-rejected');
    expect(alice.events).toContainEqual({ type: 'stop-done', nothing: true });
    expect(ctx.pendingCancel).toBeUndefined();
  });
});

describe('a Stop with nothing in flight', () => {
  it('answers that there is nothing to stop', async () => {
    const { send, alice } = build();
    await send({ type: 'cancel', restoreDraft: false });
    expect(alice.events).toEqual([{ type: 'stop-done', nothing: true }]);
  });
});

describe('every accepted submit ends in one waiting-stop', () => {
  it('when the conversation cannot be read at the turn\'s end', async () => {
    const { ctx, send, alice, types } = build({ sessionFails: true });
    // The submit itself cannot read it either: rejected, one terminal event.
    await send({ type: 'submit', text: 'x', echo: true, queuedTurnId: 'q1' } as never);
    expect(types().filter((type) => type === 'waiting-stop')).toHaveLength(1);
    expect(alice.events.some((event) => event.type === 'submit-rejected')).toBe(true);
    expect(ctx.turnRunning).toBe(false);
  });

  it('when the end-of-turn read fails after a turn that ran', async () => {
    const { ctx, send, types } = build();
    let reads = 0;
    const read = ctx.io.currentSessionAndAccount;
    ctx.io.currentSessionAndAccount = async () => { reads++; if (reads > 1) throw new Error('state gone'); return read(); };
    await send({ type: 'submit', text: 'x', echo: true } as never);
    await waitForTurnEnd(types);
    expect(types().filter((type) => type === 'waiting-stop')).toHaveLength(1);
    expect(ctx.turnRunning).toBe(false);
  });

  it('when a failed turn cannot even be journaled as failed', async () => {
    const { markFailedTurn } = await import('../turn/turn-journal.js');
    vi.mocked(markFailedTurn).mockRejectedValueOnce(new Error('disk full'));
    const { ctx, send, types } = build();
    turn.run = async () => { throw new Error('model down'); };
    await send({ type: 'submit', text: 'x', echo: true } as never);
    await waitForTurnEnd(types);
    expect(types().filter((type) => type === 'waiting-stop')).toHaveLength(1);
    expect(types()).toContain('turn-error');
    expect(ctx.turnRunning).toBe(false);
  });

  it('when the settling of a stopped turn throws', async () => {
    const { discardInterruptedTurn } = await import('../turn/turn-journal.js');
    vi.mocked(discardInterruptedTurn).mockRejectedValueOnce(new Error('disk full'));
    const { ctx, send, types } = build();
    turn.run = async () => { throw turnCancelledError(); };
    await send({ type: 'submit', text: 'x', echo: true } as never);
    await waitForTurnEnd(types);
    expect(types().filter((type) => type === 'waiting-stop')).toHaveLength(1);
    expect(ctx.turnRunning).toBe(false);
  });
});

describe('settings-changed', () => {
  it('is held by the worker for the running turn', async () => {
    const { ctx, send } = build();
    (ctx as { liveSettings: unknown }).liveSettings = new (await import('../turn/live-settings.js')).LiveSettings({ route: 'gateway', accountId: null, model: null, effort: 'low', speed: undefined, permissionMode: 'ask' });
    await send({ type: 'settings-changed', settings: { effort: 'high', permissionMode: 'bypass' } });
    expect(ctx.liveSettings.effort).toBe('high');
    expect(ctx.liveSettings.permissionMode).toBe('bypass');
  });
});

describe('a Stop that fails while stopping vendor work', () => {
  it('still says it is done, so a window is not left stopping', async () => {
    const { ctx, send, alice } = build();
    ctx.vendorBackground = { ...ctx.vendorBackground, busy: true } as never;
    const { closePersistentTransport } = await import('../turn/vendor-process.js');
    vi.mocked(closePersistentTransport).mockRejectedValueOnce(new Error('vendor gone'));
    await expect(send({ type: 'cancel', restoreDraft: false, origin: { client: 'window', trigger: 'stop-command' } })).rejects.toThrow('vendor gone');
    expect(alice.events.map((event) => event.type)).toEqual(['stopping', 'stop-done']);
  });
});

describe('a Stop the turn does not honour', () => {
  it('a second Stop ends the turn by force, as stopped', async () => {
    const { ctx, send, types } = build();
    turn.run = () => new Promise<void>(() => undefined);
    await send({ type: 'submit', text: 'x', echo: true } as never);
    await settle(20);
    await send({ type: 'cancel', restoreDraft: false });
    await settle(20);
    expect(ctx.turnRunning).toBe(true);
    await send({ type: 'cancel', restoreDraft: false });
    await waitForTurnEnd(types);
    expect(ctx.turnRunning).toBe(false);
    expect(types().filter((type) => type === 'waiting-stop')).toHaveLength(1);
    expect(types().filter((type) => type === 'stopping')).toHaveLength(1);
    // The second press is the user asking to end it all: the turn by force, and what the chat started (a server) with it.
    expect(vendor.calls).toContain('leave');
    expect(vendor.calls).toContain('reap:all:stopped by the user');
    expect(vendor.calls).toContain('close');
  });

  it('closes the stopped turn\'s checkpoint before the stop is settled, so the turn running on writes nothing', async () => {
    const { send, types } = build();
    const order: string[] = [];
    turn.checkpoint = { close: async () => { order.push('closed'); } };
    const { preserveInterruptedTurn, discardInterruptedTurn } = await import('../turn/turn-journal.js');
    vi.mocked(discardInterruptedTurn).mockImplementationOnce(async () => { order.push('settled'); });
    vi.mocked(preserveInterruptedTurn).mockImplementationOnce(async () => { order.push('settled'); });
    turn.run = () => new Promise<void>(() => undefined);
    await send({ type: 'submit', text: 'x', echo: true } as never);
    await settle(20);
    await send({ type: 'cancel', restoreDraft: false });
    await settle(20);
    await send({ type: 'cancel', restoreDraft: false });
    await waitForTurnEnd(types);
    expect(order).toEqual(['closed', 'settled']);
  });
});

describe('a Stop after the vendor finished', () => {
  it('has nothing to stop and does not abort', async () => {
    const { ctx, send, alice } = build();
    let release: (() => void) | undefined;
    turn.run = () => new Promise<void>((resolveRun) => { release = resolveRun; });
    await send({ type: 'submit', text: 'x', echo: true } as never);
    await settle(20);
    ctx.turnWorkDone = true;
    await send({ type: 'cancel', restoreDraft: true });
    expect(turn.signals[0]!.aborted).toBe(false);
    expect(alice.events).toContainEqual({ type: 'stop-done', nothing: true });
    expect(alice.events.some((event) => event.type === 'stopping')).toBe(false);
    release?.();
    await settle(50);
  });
});

describe('a pending Stop whose submit ends without a turn', () => {
  it('tells every window it is over, not only the asker', async () => {
    const { ctx, send, alice } = build({ sessionReadMs: 30, sessionFails: true });
    const bob = fakeSocket();
    ctx.observer.attach(bob.socket);
    const submitted = send({ type: 'submit', text: 'hello', echo: true, queuedTurnId: 'q1' } as never);
    await settle(5);
    await send({ type: 'cancel', restoreDraft: false });
    await submitted;
    expect(alice.events).toContainEqual({ type: 'stop-done', nothing: true });
    expect(bob.events).toContainEqual({ type: 'stop-done', nothing: true });
    expect(ctx.stopAnnounced).toBe(false);
  });
});

describe('the origin of a Stop is recorded', () => {
  it('logs which client and trigger asked, and says unknown for an old client', async () => {
    logged.length = 0;
    const { send } = build();
    await send({ type: 'cancel', restoreDraft: false, origin: { client: 'window', pid: 4242, trigger: 'esc' } });
    await send({ type: 'cancel', restoreDraft: false });
    const cancels = logged.filter(([event]) => event === 'worker.cancel').map(([, fields]) => fields);
    expect(cancels[0]).toMatchObject({ client: 'window', clientPid: 4242, trigger: 'esc' });
    expect(cancels[1]).toMatchObject({ client: 'unknown', trigger: 'unknown' });
  });
});

describe('a Stop while sub-agents are running', () => {
  const start = async () => {
    const built = build();
    turn.run = async (signal) => { await new Promise<void>((_, reject) => signal.addEventListener('abort', () => reject(turnCancelledError()))); };
    const submitted = built.send({ type: 'submit', text: 'hello', echo: true, queuedTurnId: 'q1' } as never);
    await settle(80);
    expect(built.ctx.activeController).toBeDefined();
    built.ctx.observer.activityEvent({ kind: 'tool-start', label: 'Explore the repo', id: 'a1', agent: true } as never);
    return { ...built, submitted };
  };

  it('is held: a plain Esc does not interrupt them, says so, and a second Esc confirms', async () => {
    logged.length = 0;
    const { ctx, send, alice, submitted } = await start();
    const esc = { type: 'cancel', restoreDraft: false, origin: { client: 'window', pid: 1, trigger: 'esc' } } as const;
    await send(esc);
    expect(ctx.activeController!.signal.aborted).toBe(false);
    expect(alice.events.some((event) => event.type === 'note' && /Stop held: 1 sub-agent is running .*Explore the repo/.test(event.message))).toBe(true);
    expect(logged.some(([event, fields]) => event === 'worker.cancel' && String(fields.stopped).startsWith('held'))).toBe(true);
    await send(esc);
    expect(ctx.activeController!.signal.aborted).toBe(true);
    await submitted;
  });

  it('a script\'s abort signal is a decision already made: it stops at once', async () => {
    const { ctx, send, submitted } = await start();
    await send({ type: 'cancel', restoreDraft: false, origin: { client: 'scripted', pid: 1, trigger: 'abort-signal' } });
    expect(ctx.activeController!.signal.aborted).toBe(true);
    await submitted;
  });
});

describe('a prompt that reaches a worker that is being replaced', () => {
  it('is refused with a retry and never started, so its sender takes it to the replacement', async () => {
    const { ctx, send, alice, types } = build();
    ctx.shuttingDown = true;
    await send({ type: 'submit', text: 'hello', echo: true } as never);
    expect(alice.events).toContainEqual({ type: 'submit-rejected', message: expect.stringContaining('being replaced'), retry: true });
    expect(types()).not.toContain('turn-error');
    expect(types()).not.toContain('waiting-stop');
    expect(turn.signals).toHaveLength(0);
    expect(ctx.turnRunning).toBe(false);
    expect(ctx.submitsInFlight).toBe(0);
  });

  it('is refused the same way when the shutdown begins while the submit is being read', async () => {
    const { ctx, send, alice, types } = build({ sessionReadMs: 40 });
    const submitted = send({ type: 'submit', text: 'hello', echo: true, queuedTurnId: 'q1' } as never);
    await settle(5);
    ctx.shuttingDown = true;
    await submitted;
    expect(alice.events.some((event) => event.type === 'submit-rejected' && 'retry' in event && event.retry === true)).toBe(true);
    expect(types()).not.toContain('turn-error');
    expect(types()).not.toContain('waiting-stop');
    expect(turn.signals).toHaveLength(0);
    expect(ctx.turnRunning).toBe(false);
  });

  it('still starts the turn when nothing is shutting down', async () => {
    const { ctx, send, types } = build();
    turn.run = async () => undefined;
    await send({ type: 'submit', text: 'hello', echo: true } as never);
    await waitForTurnEnd(types);
    expect(turn.signals).toHaveLength(1);
    expect(ctx.shuttingDown).toBe(false);
  });
});

describe('a Stop while only vendor background work runs', () => {
  it.each(['esc', 'editor-stop', 'programmatic'] as const)('the first %s leaves servers and background commands running, says nothing, and the second ends them', async (trigger) => {
    vendor.running = true;
    vendor.reaped = [{ command: { pid: 41, label: 'node server.js' }, reason: 'stopped by the user', kill: { how: 'group' } }];
    const { send, alice } = build();
    await send({ type: 'cancel', restoreDraft: false, origin: { client: 'window', trigger } });
    expect(vendor.calls).toEqual([]);
    expect(alice.events).toContainEqual({ type: 'stop-done', nothing: true });
    expect(alice.events.some((event) => event.type === 'note' || JSON.stringify(event).includes('/stop') || JSON.stringify(event).includes('Press Stop'))).toBe(false);
    await send({ type: 'cancel', restoreDraft: false, origin: { client: 'window', trigger } });
    expect(vendor.calls).toEqual(['reap:all:stopped by the user', 'close']);
  });

  it('Ctrl+C once ends the background commands and servers too', async () => {
    vendor.running = true;
    vendor.reaped = [{ command: { pid: 41, label: 'node server.js' }, reason: 'stopped by the user', kill: { how: 'group' } }];
    const { send } = build();
    await send({ type: 'cancel', restoreDraft: false, origin: { client: 'window', trigger: 'ctrl-c' } });
    expect(vendor.calls).toEqual(['reap:all:stopped by the user', 'close']);
  });

  it('/stop ends the background commands by pid before closing the vendor, and says which', async () => {
    vendor.running = true;
    vendor.reaped = [{ command: { pid: 3555608, label: 'node scripts/pre-push-related.mjs --all' }, reason: 'stopped by the user', kill: { how: 'group' } }];
    const { send, alice } = build();
    await send({ type: 'cancel', restoreDraft: false, origin: { client: 'window', trigger: 'stop-command' } });
    expect(vendor.calls).toEqual(['reap:all:stopped by the user', 'close']);
    expect(logged).toContainEqual(['worker.cancel', expect.objectContaining({ stopped: 'vendor background work', killed: '3555608 (group) node scripts/pre-push-related.mjs --all' })]);
    const said = alice.events.map((event) => JSON.stringify(event)).join('\n');
    expect(said).toContain('Stopped 1 background command and their process groups: 3555608 \\"node scripts/pre-push-related.mjs --all\\"');
    expect(alice.events.some((event) => event.type === 'stop-done')).toBe(true);
  });

  it('says nothing about commands when none ran', async () => {
    vendor.running = true;
    const { send, alice } = build();
    await send({ type: 'cancel', restoreDraft: false, origin: { client: 'window', trigger: 'stop-command' } });
    expect(logged.at(-1)).toEqual(['worker.cancel', expect.objectContaining({ killed: 'no commands' })]);
    expect(alice.events.map((event) => JSON.stringify(event)).join('')).not.toContain('Stopped ');
  });
});


describe('targeted scripted cancellation', () => {
  it('cannot cancel a different turn, including when the send id matches but the turn id does not', async () => {
    const { ctx, send, alice, types } = build();
    let release!: () => void;
    turn.run = () => new Promise<void>((resolve) => { release = resolve; });
    await send({ type: 'submit', text: 'x', echo: true, turnId: 'current', sendId: 'sender' });
    await settle();
    await send({ type: 'cancel', restoreDraft: false, target: { turnId: 'previous', sendId: 'sender' } });
    expect(ctx.activeController?.signal.aborted).toBe(false);
    expect(alice.events.at(-1)).toEqual({ type: 'stop-done', nothing: true });
    release();
    await waitForTurnEnd(types);
  });
});
