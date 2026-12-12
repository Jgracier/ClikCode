import type { Socket } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import { MarkSequencer } from '../turn/turn-marks.js';

/** Where a history stands in its log: every one placed, but the ones a test marks as not. */
const unplaced = vi.hoisted(() => new WeakSet<object>());
/** Histories the log holds only the start of: how many of their messages it has. */
const logHolds = vi.hoisted(() => new WeakMap<object, number>());
vi.mock('../session/store/transcripts.js', () => ({
  transcriptPrefix: (messages: unknown[]) => unplaced.has(messages) ? undefined : { gen: 'g1', end: logHolds.get(messages) ?? messages.length },
}));
import { BroadcastObserver, windowReadsSaved } from './broadcast-observer.js';

function fakeClient(): { socket: Socket; frames: Record<string, unknown>[] } {
  const frames: Record<string, unknown>[] = [];
  const socket = { write: (frame: string) => { frames.push(JSON.parse(frame)); return true; } } as unknown as Socket;
  return { socket, frames };
}

describe('sign-in from a worker', () => {
  const request = { command: 'hermes', argv: ['auth', 'add', 'nous'], environment: {}, name: 'Hermes › nous' };
  const requests = (client: { frames: Record<string, unknown>[] }) => client.frames.filter((frame) => frame.type === 'sign-in-request') as ({ id: string } & typeof request)[];
  const pendings = (client: { frames: Record<string, unknown>[] }) => client.frames.filter((frame) => frame.type === 'sign-in-pending') as { id: string; name: string }[];

  it('asks the window that sent the turn to run the sign-in and waits for its answer', async () => {
    const observer = new BroadcastObserver();
    const client = fakeClient();
    observer.attach(client.socket);
    observer.noteTurnSender(client.socket);
    const signedIn = observer.signIn(request);
    const [sent] = requests(client);
    expect(sent).toMatchObject(request);
    observer.answerSignIn(sent!.id, client.socket);
    await expect(signedIn).resolves.toBeUndefined();
  });

  it('fails the sign-in the window reports failed', async () => {
    const observer = new BroadcastObserver();
    const client = fakeClient();
    observer.attach(client.socket);
    observer.noteTurnSender(client.socket);
    const signedIn = observer.signIn(request);
    observer.answerSignIn(requests(client)[0]!.id, client.socket, { error: 'hermes exited with status 1' });
    await expect(signedIn).rejects.toThrow('hermes exited with status 1');
  });

  it('tells every window attached that the sign-in is over once one answers it', async () => {
    const observer = new BroadcastObserver();
    const first = fakeClient();
    const second = fakeClient();
    observer.attach(first.socket);
    observer.attach(second.socket);
    observer.noteTurnSender(second.socket);
    const signedIn = observer.signIn(request);
    const [sent] = requests(second);
    observer.answerSignIn(sent!.id, second.socket);
    await signedIn;
    expect(first.frames).toContainEqual({ type: 'request-closed', id: sent!.id });
    expect(second.frames).toContainEqual({ type: 'request-closed', id: sent!.id });
  });

  // Two windows on one conversation each started their own `claude auth
  // login`: two links, two codes, two screens, and only one could work.
  it('runs in the window that sent the turn; the others are only told it waits', () => {
    const observer = new BroadcastObserver();
    const sender = fakeClient();
    const watcher = fakeClient();
    observer.attach(watcher.socket);
    observer.attach(sender.socket);
    observer.noteTurnSender(sender.socket);
    void observer.signIn(request).catch(() => undefined);
    expect(requests(sender)).toHaveLength(1);
    expect(requests(watcher)).toHaveLength(0);
    expect(pendings(watcher)).toEqual([{ type: 'sign-in-pending', id: requests(sender)[0]!.id, name: request.name }]);
    // The watcher shows the conversation too and claims it: one runs it already.
    observer.claimSignIn(requests(sender)[0]!.id, watcher.socket);
    expect(requests(watcher)).toHaveLength(0);
  });

  it('a window attaching later is told it waits, not asked to run it', () => {
    const observer = new BroadcastObserver();
    const sender = fakeClient();
    observer.attach(sender.socket);
    observer.noteTurnSender(sender.socket);
    void observer.signIn(request).catch(() => undefined);
    const late = fakeClient();
    observer.attach(late.socket);
    observer.reofferPending(late.socket);
    expect(requests(late)).toHaveLength(0);
    expect(pendings(late)).toHaveLength(1);
  });

  // The sender moved to another conversation: the sign-in stayed with it,
  // where no window showing this conversation could answer it.
  it('goes to the first window showing the conversation to claim it once the sender lets it go', () => {
    const observer = new BroadcastObserver();
    const sender = fakeClient();
    const viewer = fakeClient();
    const third = fakeClient();
    observer.attach(sender.socket);
    observer.attach(viewer.socket);
    observer.attach(third.socket);
    observer.noteTurnSender(sender.socket);
    void observer.signIn(request).catch(() => undefined);
    const id = requests(sender)[0]!.id;
    observer.releaseSignIn(id, sender.socket);
    // Told again that it waits: every window but the one that let it go.
    expect(pendings(viewer)).toHaveLength(2);
    expect(pendings(sender)).toHaveLength(1);
    observer.claimSignIn(id, viewer.socket);
    observer.claimSignIn(id, third.socket);
    expect(requests(viewer)).toHaveLength(1);
    expect(requests(third)).toHaveLength(0);
    // The sender coming back to the conversation claims it: the viewer runs it.
    observer.claimSignIn(id, sender.socket);
    expect(requests(sender)).toHaveLength(1);
  });

  it('a window not running it cannot let it go', () => {
    const observer = new BroadcastObserver();
    const sender = fakeClient();
    const other = fakeClient();
    observer.attach(sender.socket);
    observer.attach(other.socket);
    observer.noteTurnSender(sender.socket);
    void observer.signIn(request).catch(() => undefined);
    const id = requests(sender)[0]!.id;
    observer.releaseSignIn(id, other.socket);
    observer.claimSignIn(id, other.socket);
    expect(requests(other)).toHaveLength(0);
  });

  it('a turn the worker started itself (a drained queue) runs it in the first window to claim it', () => {
    const observer = new BroadcastObserver();
    const first = fakeClient();
    const second = fakeClient();
    observer.attach(first.socket);
    observer.attach(second.socket);
    void observer.signIn(request).catch(() => undefined);
    expect(requests(first)).toHaveLength(0);
    expect(requests(second)).toHaveLength(0);
    observer.claimSignIn(pendings(second)[0]!.id, second.socket);
    expect(requests(second)).toHaveLength(1);
  });

  it('is told waiting again to the windows left when the one running it closes', () => {
    const observer = new BroadcastObserver();
    const sender = fakeClient();
    const other = fakeClient();
    observer.attach(sender.socket);
    observer.attach(other.socket);
    observer.noteTurnSender(sender.socket);
    void observer.signIn(request).catch(() => undefined);
    expect(requests(other)).toHaveLength(0);
    observer.detach(sender.socket);
    expect(pendings(other)).toHaveLength(2);
    observer.claimSignIn(pendings(other)[0]!.id, other.socket);
    expect(requests(other)).toHaveLength(1);
  });

  it('takes the answer only from the window running the sign-in', async () => {
    const observer = new BroadcastObserver();
    const runner = fakeClient();
    const other = fakeClient();
    observer.attach(runner.socket);
    observer.attach(other.socket);
    observer.noteTurnSender(runner.socket);
    let settled = false;
    const signedIn = observer.signIn(request).finally(() => { settled = true; });
    const [sent] = requests(runner);
    observer.answerSignIn(sent!.id, other.socket);
    await Promise.resolve();
    expect(settled).toBe(false);
    // Released by its runner: its late answer is no one's.
    observer.releaseSignIn(sent!.id, runner.socket);
    observer.answerSignIn(sent!.id, runner.socket);
    await Promise.resolve();
    expect(settled).toBe(false);
    observer.claimSignIn(sent!.id, other.socket);
    observer.answerSignIn(sent!.id, other.socket);
    await expect(signedIn).resolves.toBeUndefined();
  });

  it('closes the sign-in in every window when the turn ends under it', async () => {
    const observer = new BroadcastObserver();
    const runner = fakeClient();
    const other = fakeClient();
    observer.attach(runner.socket);
    observer.attach(other.socket);
    observer.noteTurnSender(runner.socket);
    const signedIn = observer.signIn(request);
    const [sent] = requests(runner);
    observer.rejectPendingRequests();
    await expect(signedIn).rejects.toThrow();
    expect(runner.frames).toContainEqual({ type: 'request-closed', id: sent!.id });
    expect(other.frames).toContainEqual({ type: 'request-closed', id: sent!.id });
  });

  it('lets go of the turn\'s signal once the sign-in is answered', async () => {
    const observer = new BroadcastObserver();
    const client = fakeClient();
    observer.attach(client.socket);
    observer.noteTurnSender(client.socket);
    const turn = new AbortController();
    const removed = vi.spyOn(turn.signal, 'removeEventListener');
    const signedIn = observer.signIn(request, turn.signal);
    observer.answerSignIn(requests(client)[0]!.id, client.socket);
    await signedIn;
    expect(removed).toHaveBeenCalledWith('abort', expect.any(Function));
  });

  it('fails at once with no window to run it in', async () => {
    await expect(new BroadcastObserver().signIn(request)).rejects.toThrow('needs an open ClikCode window');
  });
});

describe('a request nobody has answered yet', () => {
  it('is asked again of a window that attaches later, and the answer still reaches the turn', async () => {
    const observer = new BroadcastObserver();
    observer.startTurn('thinking', 'fix it');
    // Asked with nobody attached: it used to go nowhere, for ever.
    const approved = observer.approval('Run npm test?', 'npm test', undefined, 'Bash(npm test:*)');
    const late = fakeClient();
    observer.attach(late.socket);
    observer.reofferPending(late.socket);
    const asked = late.frames.find((frame) => frame.type === 'approval-request') as { id: string };
    expect(asked).toMatchObject({ title: 'Run npm test?', detail: 'npm test', rule: 'Bash(npm test:*)' });
    observer.resolveApproval(asked.id, 'always');
    await expect(approved).resolves.toBe('always');
    // Answered: not offered to the next window.
    const later = fakeClient();
    observer.reofferPending(later.socket);
    expect(later.frames).toEqual([]);
  });

  it('re-offers a sign-in to a window attaching after the one that was asked left', async () => {
    const observer = new BroadcastObserver();
    const first = fakeClient();
    observer.attach(first.socket);
    observer.noteTurnSender(first.socket);
    const signedIn = observer.signIn({ command: 'hermes', argv: [], environment: {}, name: 'Hermes' });
    observer.detach(first.socket);
    const second = fakeClient();
    observer.attach(second.socket);
    observer.reofferPending(second.socket);
    const offered = second.frames.find((frame) => frame.type === 'sign-in-pending') as { id: string };
    observer.claimSignIn(offered.id, second.socket);
    const asked = second.frames.find((frame) => frame.type === 'sign-in-request') as { id: string };
    expect(asked).toMatchObject({ command: 'hermes' });
    observer.answerSignIn(asked.id, second.socket);
    await expect(signedIn).resolves.toBeUndefined();
  });

  it('is refused when its turn ends, so nothing is left waiting', async () => {
    const observer = new BroadcastObserver();
    observer.startTurn('thinking');
    const approved = observer.approval('Write a.txt?');
    observer.stopWaiting();
    await expect(approved).resolves.toBe(false);
    expect(observer.pendingRequestCount).toBe(0);
  });

  it('names the running prompt in waiting-start and in the live snapshot', () => {
    const observer = new BroadcastObserver();
    const client = fakeClient();
    observer.attach(client.socket);
    observer.startTurn('thinking', '[background shell bash_1 exited (code 0)] make');
    expect(client.frames[0]).toEqual({ type: 'waiting-start', message: 'thinking', prompt: '[background shell bash_1 exited (code 0)] make', turn: {} });
    expect(observer.liveSnapshot()).toMatchObject({ prompt: '[background shell bash_1 exited (code 0)] make', turn: {} });
  });

  it('names who sent the turn by the ids it was sent with, in waiting-start and in the live snapshot, and not for vendor work', () => {
    const observer = new BroadcastObserver();
    const client = fakeClient();
    observer.attach(client.socket);
    observer.startTurn('working', 'check the release', false, { sendId: 'send-1', queuedTurnId: 'queued-1' });
    expect(client.frames[0]).toMatchObject({ type: 'waiting-start', turn: { sendId: 'send-1', queuedTurnId: 'queued-1' } });
    expect(observer.liveSnapshot()).toMatchObject({ turn: { sendId: 'send-1', queuedTurnId: 'queued-1' } });
    observer.stopWaiting();
    expect(observer.liveSnapshot()?.turn).toBeUndefined();
    observer.startTurn('writing', undefined, true);
    expect(client.frames.at(-1)).not.toHaveProperty('turn');
  });
});

describe('a notice about the turn', () => {
  it('reaches every window as a line of the transcript, not as a passing thought', () => {
    const observer = new BroadcastObserver();
    const client = fakeClient();
    observer.attach(client.socket);
    observer.startTurn('thinking');
    observer.activity('The answer was cut off: the model reached its output limit.');
    // `seq`/`responseOffset` are additive: where the notice sits in the turn.
    expect(client.frames.at(-1)).toMatchObject({ type: 'note', message: 'The answer was cut off: the model reached its output limit.', seq: 1, responseOffset: 0 });
    expect(observer.turnOutputStarted).toBe(true);
  });
});

describe('a window joining a running turn', () => {
  it('keeps changed output from one running tool while dropping identical duplicate events', () => {
    const observer = new BroadcastObserver();
    const client = fakeClient();
    observer.attach(client.socket);
    observer.startTurn('running tests');
    const started = { kind: 'tool-start' as const, id: 'test', label: 'Bash(npm test)', output: ['file 1 passed'] };
    observer.activityEvent(started);
    observer.activityEvent(started);
    observer.activityEvent({ ...started, output: ['file 1 passed', 'file 2 passed'] });
    expect(client.frames.filter((frame) => frame.type === 'activity')).toHaveLength(2);
    expect(observer.liveSnapshot()?.activities?.at(-1)?.event.output).toEqual(['file 1 passed', 'file 2 passed']);
  });

  it('is given the turn\'s tool rows, where they fell in its answer, and its plan', () => {
    const observer = new BroadcastObserver();
    observer.startTurn('thinking', 'fix the build');
    observer.response('Looking first.');
    observer.activityEvent({ kind: 'thinking', label: 'pondering' });
    observer.activityEvent({ kind: 'tool-start', id: 't1', label: 'Bash(npm test)' });
    observer.response(' Then fixing.');
    observer.activityEvent({ kind: 'tool-done', id: 't1', label: 'Bash(npm test)' });
    observer.setPlan([{ content: 'fix it', status: 'in_progress' }]);
    expect(observer.liveSnapshot()).toMatchObject({
      text: 'Looking first. Then fixing.', waitingLabel: 'thinking', prompt: 'fix the build',
      // A thought is never an activity row, so it is not one here either
      // (it is a mark: see `marks`). Each row carries the worker's seq.
      activities: [
        { event: { kind: 'tool-start', id: 't1', label: '$ npm test', category: 'run', seq: 2 }, responseOffset: 14 },
        { event: { kind: 'tool-done', id: 't1', label: '$ npm test', category: 'run', seq: 2 }, responseOffset: 27 },
      ],
      plan: [{ content: 'fix it', status: 'in_progress' }],
      marks: [{ kind: 'thought', seq: 1, responseOffset: 14 }, { kind: 'plan', seq: 3 }],
    });
    // The next turn starts from nothing.
    observer.stopWaiting();
    observer.startTurn('thinking', 'next');
    expect(observer.liveSnapshot()).toMatchObject({ text: '', activities: [], plan: [] });
  });

  it('is told the turn is over by a snapshot without `live`, then waiting-stop', () => {
    const observer = new BroadcastObserver();
    const client = fakeClient();
    observer.attach(client.socket);
    observer.startTurn('thinking', 'go');
    observer.render({ id: 's' } as never);
    observer.endTurn({ id: 's' } as never, 'work');
    const [midTurn, final, stop] = client.frames.slice(-3);
    expect(midTurn).toMatchObject({ type: 'snapshot', live: { prompt: 'go' } });
    expect(final).toEqual({ type: 'snapshot', session: { id: 's' }, account: 'work' });
    expect(stop).toEqual({ type: 'waiting-stop' });
  });
});

describe('a window that stops reading', () => {
  it('is let go once too far behind, instead of growing the worker without bound', () => {
    const observer = new BroadcastObserver();
    const written: string[] = [];
    let destroyed = false;
    const stalled = {
      writableLength: 0,
      get destroyed() { return destroyed; },
      write(frame: string) { written.push(frame); this.writableLength += frame.length; return false; },
      destroy() { destroyed = true; },
    };
    observer.attach(stalled as unknown as Socket);
    observer.startTurn('thinking');
    const chunk = 'x'.repeat(1024 * 1024);
    for (let index = 0; index < 40; index += 1) observer.response(chunk);
    expect(destroyed).toBe(true);
    // Nothing more is queued for it once it is closed.
    expect(stalled.writableLength).toBeLessThan(18 * 1024 * 1024);
    const before = written.length;
    observer.response('more');
    expect(written.length).toBe(before);
  });

  it('is not let go for the snapshot it was just sent: a whole long conversation, then the running turn\'s next delta', () => {
    const observer = new BroadcastObserver();
    let destroyed = false;
    const joining = {
      writableLength: 0,
      get destroyed() { return destroyed; },
      write(frame: string) { this.writableLength += Buffer.byteLength(frame); return false; },
      destroy() { destroyed = true; },
    };
    windowReadsSaved(joining as unknown as Socket);
    observer.attach(joining as unknown as Socket);
    // A history this worker cannot place (a turn's own): sent whole, past the window's limit on its own.
    const messages = Array.from({ length: 20 }, () => ({ role: 'assistant', content: 'x'.repeat(1024 * 1024) }));
    unplaced.add(messages);
    observer.render({ id: 's', messages } as never);
    expect(joining.writableLength).toBeGreaterThan(16 * 1024 * 1024);
    observer.startTurn('working');
    observer.response('next words');
    expect(destroyed).toBe(false);
    // Behind by more than the limit beyond that snapshot, it is let go as before.
    const chunk = 'y'.repeat(1024 * 1024);
    for (let index = 0; index < 20; index += 1) observer.response(chunk);
    expect(destroyed).toBe(true);
  });
});

describe('the allowance of a window that was sent whole snapshots', () => {
  /** A socket whose reader takes `read(n)` bytes of what was queued. */
  function slowSocket() {
    let destroyed = false;
    const socket = {
      writableLength: 0,
      get destroyed() { return destroyed; },
      write(frame: string) { this.writableLength += Buffer.byteLength(frame); return false; },
      destroy() { destroyed = true; },
      read(bytes: number) { this.writableLength = Math.max(0, this.writableLength - bytes); },
    };
    return socket;
  }
  const whole = () => Array.from({ length: 20 }, () => ({ role: 'assistant', content: 'x'.repeat(1024 * 1024) }));

  it('counts every snapshot still unread: a small one after large ones does not shrink it (2026-12-11: three 81 MB, then 17 KB, three windows dropped)', () => {
    const observer = new BroadcastObserver();
    const window = slowSocket();
    windowReadsSaved(window as unknown as Socket);
    observer.attach(window as unknown as Socket);
    for (let index = 0; index < 3; index += 1) { const messages = whole(); unplaced.add(messages); observer.render({ id: 's', messages } as never); }
    expect(window.writableLength).toBeGreaterThan(60 * 1024 * 1024);
    // A small snapshot, then more events: the three large ones are still queued.
    observer.render({ id: 's' } as never);
    observer.startTurn('working');
    observer.response('next words');
    expect(window.destroyed).toBe(false);
  });

  it('gives the allowance back as the window reads, and still lets go of one that falls behind beyond it', () => {
    const observer = new BroadcastObserver();
    const window = slowSocket();
    windowReadsSaved(window as unknown as Socket);
    observer.attach(window as unknown as Socket);
    const messages = whole();
    unplaced.add(messages);
    observer.render({ id: 's', messages } as never);
    const snapshot = window.writableLength;
    observer.startTurn('working');
    // It reads the whole snapshot: the allowance is spent, and the limit is the plain one again.
    window.read(snapshot);
    const chunk = 'y'.repeat(1024 * 1024);
    for (let index = 0; index < 10; index += 1) observer.response(chunk);
    expect(window.destroyed).toBe(false);
    for (let index = 0; index < 20; index += 1) observer.response(chunk);
    expect(window.destroyed).toBe(true);
  });

  it('counts only the part of a snapshot the window has not read', () => {
    const observer = new BroadcastObserver();
    const window = slowSocket();
    windowReadsSaved(window as unknown as Socket);
    observer.attach(window as unknown as Socket);
    const messages = whole();
    unplaced.add(messages);
    observer.render({ id: 's', messages } as never);
    const snapshot = window.writableLength;
    observer.startTurn('working');
    // Half of it read; 24 MB of deltas then queue behind the rest: behind by more than the limit beyond the unread snapshot.
    window.read(Math.floor(snapshot / 2));
    const chunk = 'y'.repeat(1024 * 1024);
    for (let index = 0; index < 10; index += 1) observer.response(chunk);
    expect(window.destroyed).toBe(false);
    for (let index = 0; index < 10; index += 1) observer.response(chunk);
    expect(window.destroyed).toBe(true);
  });
});

describe('an approval another process can see', () => {
  it('tells the worker which approval waits, oldest first, and when none does', async () => {
    const observer = new BroadcastObserver();
    const client = fakeClient();
    observer.attach(client.socket);
    const told: Array<string | undefined> = [];
    observer.onAwaitingApproval = (approval) => { told.push(approval?.title); };
    const first = observer.approval('Run npm test?');
    const second = observer.approval('Write a.txt?');
    const [one, two] = client.frames.filter((frame) => frame.type === 'approval-request') as Array<{ id: string }>;
    observer.resolveApproval(one!.id, true);
    observer.resolveApproval(two!.id, false);
    await expect(first).resolves.toBe(true);
    await expect(second).resolves.toBe(false);
    expect(told).toEqual(['Run npm test?', 'Run npm test?', 'Write a.txt?', undefined]);
  });
});

describe('an approval is recorded before it is asked', () => {
  it('waits for the record to be written before a window sees the question', async () => {
    const observer = new BroadcastObserver();
    const client = fakeClient();
    observer.attach(client.socket);
    let written!: () => void;
    observer.onAwaitingApproval = () => new Promise<void>((resolve) => { written = resolve; });
    void observer.approval('Delete build/?');
    expect(client.frames.some((frame) => frame.type === 'approval-request')).toBe(false);
    written();
    await new Promise((resolve) => setImmediate(resolve));
    expect(client.frames.some((frame) => frame.type === 'approval-request')).toBe(true);
  });
});

describe('a turn waiting on the user, for its closing line', () => {
  it('is timed from an approval asked to its answer, under the worker\'s conversation', async () => {
    const { userWaitedMs, resetUserWait } = await import('../turn/user-wait.js');
    const observer = new BroadcastObserver();
    observer.sessionId = 'waits';
    resetUserWait('waits');
    const asked = observer.approval('Run it?');
    expect(userWaitedMs('waits', Date.now() + 5_000)).toBeGreaterThanOrEqual(5_000);
    const [id] = [...(observer as unknown as { pendingApprovals: Map<string, unknown> }).pendingApprovals.keys()];
    observer.resolveApproval(id!, true);
    await asked;
    const waited = userWaitedMs('waits');
    expect(userWaitedMs('waits', Date.now() + 60_000)).toBe(waited);
  });
});


describe('a harness question', () => {
  const request = { title: 'Codex asks', questions: [{ id: 'a', prompt: 'Which?', options: [{ label: 'x' }, { label: 'y' }] }] };

  it('reaches a window, is re-offered to a late one, and carries the answer back', async () => {
    const observer = new BroadcastObserver();
    observer.startTurn('thinking');
    const answered = observer.askQuestions(request);
    const late = fakeClient();
    observer.attach(late.socket);
    observer.reofferPending(late.socket);
    const asked = late.frames.find((frame) => frame.type === 'question-request') as { id: string };
    expect(asked).toMatchObject({ request });
    expect(observer.pendingRequestCount).toBe(1);
    observer.resolveQuestion(asked.id, { kind: 'answered', answers: { a: ['y'] } });
    await expect(answered).resolves.toEqual({ kind: 'answered', answers: { a: ['y'] } });
    expect(observer.pendingRequestCount).toBe(0);
  });

  it('is in the snapshot a window attaches with, so the window that takes the snapshot as the whole truth has it with it', async () => {
    const observer = new BroadcastObserver();
    observer.startTurn('thinking');
    void observer.askQuestions(request);
    void observer.approval('Run make?');
    const late = fakeClient();
    observer.attach(late.socket);
    observer.snapshotFor(late.socket, { id: 's' } as never);
    const snapshot = late.frames.find((frame) => frame.type === 'snapshot') as { pending?: { type: string; id: string }[] };
    expect(snapshot.pending?.map((event) => event.type).sort()).toEqual(['approval-request', 'question-request']);
    // Re-sent as events as well: a window that reads only events (an older one) still gets them.
    observer.reofferPending(late.socket);
    expect(late.frames.filter((frame) => frame.type === 'question-request')).toHaveLength(1);
  });

  it('leaves `pending` out of a snapshot when nothing waits', () => {
    const observer = new BroadcastObserver();
    const client = fakeClient();
    observer.attach(client.socket);
    observer.snapshotFor(client.socket, { id: 's' } as never);
    expect(client.frames.find((frame) => frame.type === 'snapshot')).not.toHaveProperty('pending');
  });

  it('closes in every window when the vendor withdraws it, and is cancelled', async () => {
    const observer = new BroadcastObserver();
    const client = fakeClient();
    observer.attach(client.socket);
    observer.startTurn('thinking');
    const controller = new AbortController();
    const answered = observer.askQuestions(request, controller.signal);
    const asked = client.frames.find((frame) => frame.type === 'question-request') as { id: string };
    controller.abort();
    await expect(answered).resolves.toEqual({ kind: 'cancelled' });
    expect(client.frames).toContainEqual({ type: 'request-closed', id: asked.id });
  });

  it('closes an approval the same way', async () => {
    const observer = new BroadcastObserver();
    const client = fakeClient();
    observer.attach(client.socket);
    observer.startTurn('thinking');
    const controller = new AbortController();
    const approved = observer.approval('Run make?', undefined, undefined, undefined, controller.signal);
    const asked = client.frames.find((frame) => frame.type === 'approval-request') as { id: string };
    controller.abort();
    await expect(approved).resolves.toBe(false);
    expect(client.frames).toContainEqual({ type: 'request-closed', id: asked.id });
  });

  it('is cancelled when its turn ends, so nothing is left waiting', async () => {
    const observer = new BroadcastObserver();
    observer.startTurn('thinking');
    const answered = observer.askQuestions(request);
    observer.stopWaiting();
    await expect(answered).resolves.toEqual({ kind: 'cancelled' });
    expect(observer.pendingRequestCount).toBe(0);
  });
});

describe('worker-assigned order and a window joining mid-turn (standards 1, 4, 7, 8, 11)', () => {
  const frames = (client: ReturnType<typeof fakeClient>, type: string) => client.frames.filter((frame) => frame.type === type);

  it('numbers each row once, in the order the worker first saw it, and every frame of a call carries it', () => {
    const observer = new BroadcastObserver();
    const client = fakeClient();
    observer.attach(client.socket);
    observer.startTurn('thinking', 'go');
    observer.activityEvent({ kind: 'tool-start', label: 'Read a', id: 'a' });
    observer.activityEvent({ kind: 'tool-start', label: 'Read b', id: 'b' });
    observer.activityEvent({ kind: 'tool-done', label: 'tool', id: 'b' });
    observer.activityEvent({ kind: 'tool-done', label: 'tool', id: 'a' });
    expect(frames(client, 'activity').map((frame) => (frame.event as { seq: number }).seq)).toEqual([1, 2, 2, 1]);
    observer.activity('Switched to another account');
    observer.setPlan([{ content: 'one', status: 'pending' }]);
    expect(frames(client, 'note')[0]).toMatchObject({ seq: 3, responseOffset: 0 });
    expect(frames(client, 'plan')[0]).toMatchObject({ seq: 4, responseOffset: 0 });
  });

  it('shows a window that joins mid-turn what an attached one shows: thought, settled thoughts, plan, notices, phase, usage', () => {
    const observer = new BroadcastObserver();
    observer.startTurn('thinking', 'go');
    observer.response('Hello. ');
    observer.activityEvent({ kind: 'thinking', label: '**Checking the cache** first', id: 'r1' });
    observer.activityEvent({ kind: 'tool-start', label: 'Read a', id: 'a' });
    observer.activityEvent({ kind: 'thinking', label: 'then this', id: 'r2' });
    observer.activity('Cut off at its limit');
    observer.setPlan([{ content: 'one', status: 'in_progress' }]);
    observer.phase('compacting');
    observer.setTurnUsage({ input: 10, output: 20 });
    const live = observer.liveSnapshot()!;
    expect(live.marks!.map((mark) => mark.kind)).toEqual(['thought', 'notice', 'plan']);
    expect(live.marks![0]).toMatchObject({ id: 'thought:r1', responseOffset: 7, heading: 'Checking the cache' });
    expect(live.thought).toMatchObject({ id: 'r2', text: 'then this', responseOffset: 7 });
    expect(live.phase).toBe('compacting');
    expect(live.usage).toMatchObject({ input: 10, output: 20 });
    expect(live.plan).toEqual([{ content: 'one', status: 'in_progress' }]);
  });

  it('does not open a second thought when the vendor repeats a settled one after the answer began', () => {
    const observer = new BroadcastObserver();
    observer.startTurn('thinking', 'go');
    observer.activityEvent({ kind: 'thinking', label: 'considering the options', id: 'r1' });
    observer.response('The answer.');
    observer.activityEvent({ kind: 'thinking', label: 'considering the options and deciding', id: 'r1' });
    const live = observer.liveSnapshot()!;
    expect(live.thought).toBeUndefined();
    expect(live.marks).toHaveLength(1);
    expect(live.marks![0]).toMatchObject({ kind: 'thought', responseOffset: 0, text: 'considering the options and deciding' });
  });

  it('rebases the live rows when the answer is replaced, as the journal does', () => {
    const observer = new BroadcastObserver();
    observer.startTurn('thinking', 'go');
    observer.response('Alpha beta ');
    observer.activityEvent({ kind: 'tool-start', label: 'early', id: 'e' });
    observer.activity('early note');
    observer.response('gamma delta');
    observer.activityEvent({ kind: 'tool-start', label: 'late', id: 'l' });
    observer.activity('late note');
    // The vendor's final text keeps the opening and rewrites the rest.
    observer.response('Alpha beta SOMETHING ELSE ENTIRELY', 'replace');
    const live = observer.liveSnapshot()!;
    expect(live.activities!.map((row) => row.responseOffset)).toEqual([11, 0]);
    expect(live.marks!.map((mark) => mark.responseOffset)).toEqual([11, 0]);
  });

  it('records an approval\'s outcome where it was asked, and says so to every window', async () => {
    const observer = new BroadcastObserver();
    const client = fakeClient();
    observer.attach(client.socket);
    observer.startTurn('thinking', 'go');
    observer.response('Before. ');
    const approved = observer.approval('Run npm test?');
    const asked = frames(client, 'approval-request')[0] as { id: string; seq: number; responseOffset: number };
    expect(asked).toMatchObject({ seq: 1, responseOffset: 8 });
    observer.response('Waiting.');
    observer.resolveApproval(asked.id, true);
    await approved;
    expect(frames(client, 'request-closed')[0]).toMatchObject({ id: asked.id, outcome: 'approved', label: 'Run npm test?' });
    expect(observer.liveSnapshot()!.marks![0]).toMatchObject({ kind: 'outcome', outcome: 'approved', seq: 1, responseOffset: 8 });
  });

  it('carries the call the approval was about into request-closed and the journaled outcome', async () => {
    const observer = new BroadcastObserver();
    const client = fakeClient();
    observer.attach(client.socket);
    observer.startTurn('thinking', 'go');
    const denied = observer.approval('make clean', undefined, undefined, undefined, undefined, 'call-7');
    const asked = frames(client, 'approval-request')[0] as { id: string };
    observer.resolveApproval(asked.id, false);
    await denied;
    expect(frames(client, 'request-closed')[0]).toMatchObject({ id: asked.id, outcome: 'denied', callId: 'call-7' });
    expect(observer.liveSnapshot()!.marks![0]).toMatchObject({ kind: 'outcome', outcome: 'denied', callId: 'call-7' });
  });

  it('keeps background agents for a joining window after the parent turn ends', () => {
    const observer = new BroadcastObserver();
    const client = fakeClient();
    observer.attach(client.socket);
    observer.startTurn('thinking', 'go');
    observer.setBackgroundWork({ agents: 2, terminals: 1, workflows: 1 });
    expect(frames(client, 'background')[0]).toMatchObject({ pending: 2, work: { agents: 2, terminals: 1, workflows: 1 } });
    expect(observer.liveSnapshot()!.pendingBackground).toBe(2);
    expect(observer.liveSnapshot()!.background).toEqual({ agents: 2, terminals: 1, workflows: 1 });
    // Only a terminal: the agents' number older windows read is absent, the indicator is not.
    observer.setBackgroundWork({ terminals: 2 });
    expect(frames(client, 'background').at(-1)).toMatchObject({ pending: 0, work: { terminals: 2 } });
    expect(observer.liveSnapshot()!.pendingBackground).toBeUndefined();
    expect(observer.liveSnapshot()!.background).toEqual({ terminals: 2 });
    observer.setBackgroundWork(undefined);
    expect(frames(client, 'background').at(-1)).toEqual({ type: 'background', pending: 0 });
    expect(observer.liveSnapshot()!.background).toBeUndefined();
    observer.setBackgroundWork({ agents: 1 });
    observer.stopWaiting();
    observer.snapshotFor(client.socket, { id: 's' } as never);
    expect(frames(client, 'snapshot').at(-1)).toMatchObject({ background: { agents: 1 } });
    observer.startTurn('thinking', 'again');
    expect(observer.liveSnapshot()!.pendingBackground).toBeUndefined();
  });

  it('sends where the plan row began, for a window that reads the plan and not the marks', () => {
    const observer = new BroadcastObserver();
    observer.startTurn('thinking', 'go');
    observer.response('Before. ');
    observer.setPlan([{ content: 'one', status: 'in_progress' }]);
    expect(observer.liveSnapshot()!.planOffset).toBe(8);
  });

  it('keeps no outcome for a request the turn ended under', async () => {
    const observer = new BroadcastObserver();
    observer.startTurn('thinking', 'go');
    const approved = observer.approval('Run it?');
    const marksBefore = observer.liveSnapshot()!.marks ?? [];
    observer.stopWaiting();
    await expect(approved).resolves.toBe(false);
    expect(marksBefore).toEqual([]);
  });

  it('shares the journal\'s counter and hands it every mark', () => {
    const observer = new BroadcastObserver();
    const marks: unknown[] = [];
    const thoughts: unknown[] = [];
    const sequencer = new MarkSequencer();
    sequencer.raiseTo(40);
    observer.startTurn('thinking', 'go');
    observer.bindJournal({ sequencer, recordMark: (mark) => marks.push(mark), setThought: (thought) => thoughts.push(thought), steerOrder: () => undefined });
    observer.activityEvent({ kind: 'tool-start', label: 'x', id: 'x' });
    observer.activity('hello');
    observer.activityEvent({ kind: 'thinking', label: 'hmm', id: 'r' });
    observer.activityEvent({ kind: 'tool-start', label: 'y', id: 'y' });
    expect(observer.liveSnapshot()!.activities![0]!.event.seq).toBe(41);
    expect(marks).toMatchObject([{ kind: 'notice', seq: 42 }, { kind: 'thought', seq: 43, id: 'thought:r' }]);
    expect(thoughts).toMatchObject([{ id: 'r', text: 'hmm' }, undefined]);
  });
});

describe("a turn that is the vendor's own background work", () => {
  it('says so to every window, and to one that joins mid-way, until the turn ends', () => {
    const observer = new BroadcastObserver();
    const client = fakeClient();
    observer.attach(client.socket);
    observer.startTurn('background work', undefined, true);
    expect(client.frames.find((f) => f.type === 'waiting-start')).toMatchObject({ message: 'background work', vendorWork: true });
    expect(observer.liveSnapshot()).toMatchObject({ vendorWork: true });
    observer.stopWaiting();
    expect(observer.liveSnapshot()).toBeUndefined();
  });

  it('is absent on a turn ClikCode started, even right after one', () => {
    const observer = new BroadcastObserver();
    const client = fakeClient();
    observer.attach(client.socket);
    observer.startTurn('background work', undefined, true);
    observer.startTurn('thinking', 'fix the build');
    const starts = client.frames.filter((f) => f.type === 'waiting-start');
    expect(starts[1]).not.toHaveProperty('vendorWork');
    expect(observer.liveSnapshot()).not.toHaveProperty('vendorWork');
  });
});

describe('a snapshot taken while a turn runs', () => {
  const before = [{ role: 'user', content: 'earlier' }];
  const folded = { id: 's', route: 'local', messages: [...before, { role: 'user', content: 'go' }, { role: 'assistant', content: 'done' }] } as never;
  const unsaved = { id: 's', route: 'local', messages: before } as never;
  const journal = (session: { messages: unknown[]; pendingTurn?: unknown }) => ({ sequencer: new MarkSequencer(), recordMark: () => undefined, setThought: () => undefined, steerOrder: () => undefined, session });

  it('carries the live turn before its journal exists', () => {
    const observer = new BroadcastObserver();
    const window = fakeClient();
    observer.startTurn('thinking', 'go');
    observer.snapshotFor(window.socket, unsaved);
    expect(window.frames.at(-1)).toMatchObject({ type: 'snapshot', live: expect.any(Object) });
  });

  it('is the journal\'s own record, whatever the disk read said, and not live once the turn is folded into it', () => {
    const observer = new BroadcastObserver();
    const window = fakeClient();
    observer.startTurn('thinking', 'go');
    const record = { messages: before, pendingTurn: { prompt: 'go', response: 'do' } as unknown };
    observer.bindJournal(journal(record) as never);
    // The journal's start write has not landed: the disk read has no turn. The snapshot still has it, with the live view.
    observer.snapshotFor(window.socket, unsaved);
    expect(window.frames.at(-1)).toMatchObject({ session: { pendingTurn: { prompt: 'go' }, messages: before }, live: expect.any(Object) });
    // Folded in memory; the disk read is from before the fold landed (or after): either way the record is the folded one.
    record.messages = [...before, { role: 'user', content: 'go' }, { role: 'assistant', content: 'done' }];
    delete record.pendingTurn;
    observer.snapshotFor(window.socket, { id: 's', route: 'local', messages: before, pendingTurn: { prompt: 'go' } } as never);
    expect(window.frames.at(-1)).not.toHaveProperty('live');
    expect(window.frames.at(-1)).toMatchObject({ session: { messages: record.messages } });
    expect((window.frames.at(-1) as { session: object }).session).not.toHaveProperty('pendingTurn');
    // Once the turn is told over, a snapshot is the conversation as read, and the next turn is live again.
    observer.endTurn(folded);
    observer.snapshotFor(window.socket, folded);
    expect(window.frames.at(-1)).toMatchObject({ session: { messages: (folded as { messages: unknown[] }).messages } });
    observer.startTurn('thinking', 'again');
    observer.snapshotFor(window.socket, folded);
    expect(window.frames.at(-1)).toHaveProperty('live');
  });

  it('keeps the vendor\'s own work live: it has no journal of its own', () => {
    const observer = new BroadcastObserver();
    const window = fakeClient();
    observer.startTurn('working', undefined, true);
    observer.snapshotFor(window.socket, folded);
    expect(window.frames.at(-1)).toHaveProperty('live');
  });
});

describe('a snapshot for a window that reads the saved conversation itself', () => {
  const conversation = { id: 's', model: 'm', messages: [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }, { role: 'user', content: 'c' }] };

  it('leaves the messages out and says how many there were, to that window only', () => {
    const observer = new BroadcastObserver();
    const reads = fakeClient();
    const older = fakeClient();
    windowReadsSaved(reads.socket);
    observer.attach(reads.socket);
    observer.attach(older.socket);
    observer.render(conversation as never);
    const slim = reads.frames[0] as { session: Record<string, unknown>; saved?: { count: number } };
    expect(slim.session.messages).toBeUndefined();
    expect(slim.session).toMatchObject({ id: 's', model: 'm' });
    expect(slim.saved).toEqual({ count: 3, gen: 'g1', end: 3 });
    // An older window is sent all of it, as before.
    const whole = older.frames[0] as { session: { messages: unknown[] }; saved?: unknown };
    expect(whole.session.messages).toHaveLength(3);
    expect(whole.saved).toBeUndefined();
  });

  it('is not the size of the conversation, which was what got a healthy window dropped', () => {
    const observer = new BroadcastObserver();
    const reads = fakeClient();
    windowReadsSaved(reads.socket);
    observer.attach(reads.socket);
    const large = { id: 's', messages: Array.from({ length: 20 }, () => ({ role: 'user', content: 'x'.repeat(1_000_000) })) };
    observer.render(large as never);
    expect(JSON.stringify(reads.frames[0]).length).toBeLessThan(1_000);
  });

  it('sends a history it cannot place in the log whole, rather than one a window would read wrong', () => {
    const observer = new BroadcastObserver();
    const reads = fakeClient();
    windowReadsSaved(reads.socket);
    observer.attach(reads.socket);
    const messages = [{ role: 'user', content: 'a' }];
    unplaced.add(messages);
    observer.render({ id: 's', messages } as never);
    expect(reads.frames[0]).toMatchObject({ session: { messages } });
    expect((reads.frames[0] as { saved?: unknown }).saved).toBeUndefined();
  });

  it('sends only the messages the log does not hold yet, after naming the ones it does', () => {
    const observer = new BroadcastObserver();
    const reads = fakeClient();
    windowReadsSaved(reads.socket);
    observer.attach(reads.socket);
    const messages = Array.from({ length: 10 }, (_, index) => ({ role: 'user', content: `m${index}` }));
    logHolds.set(messages, 7);
    observer.render({ id: 's', messages } as never);
    const frame = reads.frames[0] as { session: { messages: { content: string }[] }; saved: { count: number; gen: string; end: number } };
    expect(frame.saved).toEqual({ count: 10, gen: 'g1', end: 7 });
    expect(frame.session.messages.map((message) => message.content)).toEqual(['m7', 'm8', 'm9']);
  });

  it('sends a conversation with no messages as it is', () => {
    const observer = new BroadcastObserver();
    const reads = fakeClient();
    windowReadsSaved(reads.socket);
    observer.attach(reads.socket);
    observer.render({ id: 's' } as never);
    expect(reads.frames[0]).toMatchObject({ type: 'snapshot', session: { id: 's' } });
    expect((reads.frames[0] as { saved?: unknown }).saved).toBeUndefined();
  });
});
