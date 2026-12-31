import { afterEach, describe, expect, it, vi } from 'vitest';
import { answeredApproval, applyEvent, emptyModel, enterAgainReady, liveElapsedMs, queuedRowLabel, rejectedPrompt, connectionLost, submittingPrompt, takenBackText, turnHasAnswer, type Activity, type ChatModel, type LiveTurn } from '../../src/model';
import { foldedGroupCount, foldedSummary, runSummary, workingStatus } from '../../src/webview/flow';
import { commandOutputPreview } from '../../../../src/harness/protocol/activity-view';
import { turnChanges, unwindChanges } from '../../src/text';
import type { FileDiff, HarnessSession, IdeEvent } from '../../src/protocol';

const session = (patch: Partial<HarnessSession> = {}): HarnessSession => ({
  id: 's1', route: 'local', accountId: null, provider: 'opencode', model: 'opencode/big-pickle', effort: 'medium',
  permissionMode: 'ask', createdAt: '', updatedAt: '', status: 'active', nativeHarness: 'opencode',
  messages: [], ...patch,
});
const worker = (event: unknown): IdeEvent => ({ type: 'worker', sessionId: 's1', event } as IdeEvent);
const activity = (event: Record<string, unknown>): IdeEvent => worker({ type: 'activity', event });
const run = (events: IdeEvent[], start: ChatModel = emptyModel()): ChatModel => events.reduce(applyEvent, start);
const begin = (): ChatModel => run([
  { type: 'ready', version: '1', pid: 1 }, { type: 'session', session: session() },
  { type: 'turn-start', sessionId: 's1', prompt: 'hi' }, worker({ type: 'waiting-start', message: 'thinking' }),
]);

afterEach(() => { vi.useRealTimers(); });

describe('submitted prompt before worker startup', () => {
  it('shows immediately, survives a pre-turn snapshot, and yields to the worker prompt', () => {
    const opened = run([{ type: 'session', session: session() }]);
    const submitted = submittingPrompt(opened, 'check the build');
    expect(submitted.pendingPrompt).toBe('check the build');
    expect(submitted.running).toBe(false);
    expect(run([{ type: 'session', session: session() }], submitted).pendingPrompt).toBe('check the build');
    expect(run([{ type: 'turn-start', sessionId: 's1', prompt: 'check the build' }], submitted).pendingPrompt).toBe('check the build');
  });

  it('clears a submission rejected before a turn starts', () => {
    const opened = run([{ type: 'session', session: session() }]);
    expect(rejectedPrompt(submittingPrompt(opened, 'check the build')).pendingPrompt).toBeUndefined();
  });
});

describe("a message another window sent", () => {
  const earlier = [{ role: 'user' as const, content: 'earlier' }, { role: 'assistant' as const, content: 'done' }];
  const open = () => run([{ type: 'session', session: session({ messages: earlier }) }]);

  it('is on screen the moment its turn starts, before any snapshot of it', () => {
    const followed = applyEvent(open(), worker({ type: 'waiting-start', message: 'thinking', prompt: 'sent from the phone' }));
    expect(followed.running).toBe(true);
    expect(followed.pendingPrompt).toBe('sent from the phone');
    expect(followed.turnUserIndex).toBe(2);
  });

  it('stays through a snapshot read before the worker has saved the turn, and is one message once it is saved', () => {
    const followed = applyEvent(open(), worker({ type: 'waiting-start', message: 'thinking', prompt: 'sent from the phone' }));
    expect(run([{ type: 'session', session: session({ messages: earlier }) }], followed).pendingPrompt).toBe('sent from the phone');
    const saved = [...earlier, { role: 'user' as const, content: 'sent from the phone' }, { role: 'assistant' as const, content: 'answer' }];
    const ended = applyEvent(followed, worker({ type: 'snapshot', session: session({ messages: saved }) }));
    expect(ended.pendingPrompt).toBeUndefined();
    expect(ended.running).toBe(false);
    expect(ended.messages.filter((m) => m.content === 'sent from the phone')).toHaveLength(1);
  });

  it('is gone when its turn ends without being saved (stopped before it began)', () => {
    const followed = applyEvent(open(), worker({ type: 'waiting-start', message: 'thinking', prompt: 'sent from the phone' }));
    expect(applyEvent(followed, worker({ type: 'waiting-stop', stopped: true })).pendingPrompt).toBeUndefined();
  });

  it('does not replace what this panel typed: a command it expanded keeps the line the user wrote', () => {
    const sent = run([{ type: 'turn-start', sessionId: 's1', prompt: '/review' }], submittingPrompt(open(), '/review'));
    const started = applyEvent(sent, worker({ type: 'waiting-start', message: 'thinking', prompt: 'Review the changes in detail' }));
    expect(started.pendingPrompt).toBe('/review');
  });

  it('shows no message for a turn ClikCode started itself (nothing was sent by anyone)', () => {
    expect(applyEvent(open(), worker({ type: 'waiting-start', message: 'thinking' })).pendingPrompt).toBeUndefined();
  });
});

describe('how long the model has thought', () => {
  it('counts from the turn start, and again from when its last call closed', () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const started = begin();
    expect(started.live!.thinkingSince).toBe(1_000);
    vi.setSystemTime(5_000);
    const tool = applyEvent(started, activity({ kind: 'tool-start', id: 't', label: 'Read a.ts', category: 'read' }));
    expect(tool.live!.thinkingSince).toBe(1_000);
    vi.setSystemTime(9_000);
    const closed = applyEvent(tool, activity({ kind: 'tool-done', id: 't', label: 'Read a.ts' }));
    expect(closed.live!.thinkingSince).toBe(9_000);
  });
});

describe("a turn's changes, together", () => {
  const edit = (path: string, from: string, to: string, change?: FileDiff['change']): FileDiff => ({
    path, additions: 1, removals: 1, ...(change ? { change } : {}),
    lines: [{ kind: 'same', text: 'top' }, { kind: 'removed', text: from }, { kind: 'added', text: to }],
  });

  it('groups finished calls by file, in the order made', () => {
    const files = turnChanges([
      { kind: 'tool-done', diff: [edit('a.ts', 'x', 'y')] }, { kind: 'tool-error', diff: [edit('b.ts', 'x', 'y')] },
      { kind: 'tool-done', diff: [edit('a.ts', 'y', 'z'), { additions: 1, removals: 0, lines: [] }] },
    ]);
    expect([...files.keys()]).toEqual(['a.ts']);
    expect(files.get('a.ts')).toHaveLength(2);
  });

  it('undoes every change to a file, newest first, back to how the turn found it', () => {
    expect(unwindChanges('top\nz\nend', [edit('a.ts', 'x', 'y'), edit('a.ts', 'y', 'z')])).toEqual({ before: 'top\nx\nend', whole: true, created: false });
    const created: FileDiff = { path: 'n.ts', change: 'add', additions: 2, removals: 0, lines: [{ kind: 'added', text: 'top' }, { kind: 'added', text: 'y' }] };
    expect(unwindChanges('top\nz\n', [created, edit('n.ts', 'y', 'z')])).toEqual({ before: '', whole: true, created: true });
  });

  it('does not delete a file the turn created once it was edited by hand', () => {
    const created: FileDiff = { path: 'n.ts', change: 'add', additions: 2, removals: 0, lines: [{ kind: 'added', text: 'top' }, { kind: 'added', text: 'y' }] };
    expect(unwindChanges('top\ny\nmine\n', [created]).whole).toBe(false);
  });

  it('is not whole when the file changed since, or is gone', () => {
    expect(unwindChanges('top\nedited by hand', [edit('a.ts', 'x', 'y')]).whole).toBe(false);
    expect(unwindChanges(undefined, [edit('a.ts', 'x', 'y')]).whole).toBe(false);
  });
});

describe('stop: "stopping" is the worker\'s word, shown until the turn ends', () => {
  it('settles an open call when a failed-turn snapshot arrives before the end event', () => {
    const running = applyEvent(begin(), activity({ kind: 'tool-start', id: 't', label: '$ git push', category: 'run' }));
    const failed = run([worker({ type: 'snapshot', session: session({ pendingTurn: {
      prompt: 'hi', startedAt: '2026-10-26T00:00:00.000Z', updatedAt: '2026-10-26T00:00:01.000Z', outputStarted: true,
      failedAt: '2026-10-26T00:00:01.000Z',
    } }) })], running);
    expect(failed.running).toBe(false);
    expect(failed.traces.at(-1)?.activities[0]).toMatchObject({ kind: 'tool-error', stopped: true });
  });
  it('says "Stopping" over the open call only once the worker says stopping', () => {
    const running = applyEvent(begin(), activity({ kind: 'tool-start', id: 't', label: '$ sleep 30', category: 'run' }));
    expect(workingStatus(running.live, false, Date.now()).label).toBe('Running sleep…');
    const stopping = applyEvent(running, worker({ type: 'stopping' }));
    expect(stopping.live!.stopping).toBe(true);
    expect(workingStatus(stopping.live, false, Date.now()).label).toBe('Stopping…');
    expect(applyEvent(stopping, worker({ type: 'stopping' }))).toBe(stopping);
    // A delta while it stops keeps it stopping.
    expect(applyEvent(stopping, worker({ type: 'delta', text: 'more', mode: 'append' })).live!.stopping).toBe(true);
  });

  it('a Stop announced before the turn started does not make the next turn start as stopping', () => {
    const early = applyEvent(emptyModel(), worker({ type: 'stopping' }));
    expect(early.running).toBe(false);
    expect(early.live).toBeUndefined();
    const started = applyEvent(early, worker({ type: 'waiting-start', message: 'thinking' }));
    expect(started.live!.stopping).toBeUndefined();
    expect(started.stopPending).toBeUndefined();
  });

  it('is cleared by the terminal event, by stop-done, and by losing the connection', () => {
    const stopping = applyEvent(begin(), worker({ type: 'stopping' }));
    expect(applyEvent(stopping, worker({ type: 'waiting-stop', stopped: true })).live).toBeUndefined();
    expect(applyEvent(stopping, worker({ type: 'stop-done' })).live!.stopping).toBeUndefined();
    expect(applyEvent(applyEvent(emptyModel(), worker({ type: 'stopping' })), worker({ type: 'stop-done', nothing: true })).stopPending).toBeUndefined();
    const lost = connectionLost(applyEvent(applyEvent(emptyModel(), worker({ type: 'stopping' })), worker({ type: 'stopping' })));
    expect(lost.stopPending).toBeUndefined();
    expect(connectionLost(stopping).live).toBeUndefined();
  });

  it('is not a state of the next turn', () => {
    const ended = run([worker({ type: 'waiting-stop' }), { type: 'turn-start', sessionId: 's1', prompt: 'again' }, worker({ type: 'waiting-start', message: 'thinking' })], applyEvent(begin(), worker({ type: 'stopping' })));
    expect(ended.live!.stopping).toBeUndefined();
  });
});

describe('a prompt echoed locally is the worker\'s to confirm', () => {
  it('is cleared by an explicit rejection from the worker', () => {
    const sent = submittingPrompt(emptyModel(), 'hello');
    expect(sent.pendingPrompt).toBe('hello');
    const rejected = applyEvent(sent, worker({ type: 'submit-rejected', message: 'conversation not found' }));
    expect(rejected.pendingPrompt).toBeUndefined();
    expect(rejected.ownTurn).toBeUndefined();
  });

  it('is cleared by the worker shutting down mid-turn', () => {
    const stopping = applyEvent(begin(), worker({ type: 'stopping' }));
    const ended = applyEvent({ ...stopping, pendingPrompt: 'hello' }, worker({ type: 'shutdown', reason: 'replaced' }));
    expect(ended.pendingPrompt).toBeUndefined();
    expect(ended.live).toBeUndefined();
    expect(ended.stopPending).toBeUndefined();
  });

  it('is cleared by losing the connection when no worker ever answered', () => {
    const lost = connectionLost(submittingPrompt(emptyModel(), 'hello'));
    expect(lost.pendingPrompt).toBeUndefined();
    expect(lost.ownTurn).toBeUndefined();
  });
});

describe('an approval stops the turn\'s clock, as in the terminal', () => {
  it('leaves the time waiting on the user out, and runs again once answered', () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const started = applyEvent(begin(), activity({ kind: 'tool-done', id: 'x', label: '$ ls', category: 'run' }));
    vi.setSystemTime(4_000);
    const asking = applyEvent(started, worker({ type: 'approval-request', id: 'p', title: 'Run make' }));
    vi.setSystemTime(64_000);
    expect(liveElapsedMs(asking.live!, Date.now())).toBe(3_000);
    const answered = answeredApproval(asking, 'p');
    vi.setSystemTime(66_000);
    expect(liveElapsedMs(answered.live!, Date.now())).toBe(5_000);
    // And the turn's summary counts the same.
    const ended = applyEvent(answered, worker({ type: 'waiting-stop' }));
    const trace = ended.traces.at(-1)!;
    expect(trace.endedAt - trace.startedAt).toBe(5_000);
  });

  it('says it is waiting for you while one is up', () => {
    const asking = applyEvent(begin(), worker({ type: 'approval-request', id: 'p', title: 'Run make' }));
    expect(workingStatus(asking.live, true, Date.now())).toMatchObject({ label: 'Waiting for you…', tone: 'asking' });
  });
});

describe('a harness question waits with the approvals', () => {
  const request = { title: 'Codex asks', questions: [{ id: 'a', prompt: 'Which?', options: [{ label: 'x' }] }] };

  it('queues, stops the clock, and closes when the harness withdraws it', () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const asking = applyEvent(begin(), worker({ type: 'question-request', id: 'q', request }));
    expect(asking.approvals).toEqual([{ id: 'q', title: 'Codex asks', question: request }]);
    expect(asking.live!.pausedAt).toBeDefined();
    expect(workingStatus(asking.live, true, Date.now())).toMatchObject({ label: 'Waiting for you…', tone: 'asking' });
    // The same request again is the same question.
    expect(applyEvent(asking, worker({ type: 'question-request', id: 'q', request })).approvals).toHaveLength(1);
    const closed = applyEvent(asking, worker({ type: 'request-closed', id: 'q' }));
    expect(closed.approvals).toEqual([]);
    expect(closed.live!.pausedAt).toBeUndefined();
    vi.useRealTimers();
  });
});

describe('a finished turn has no call still running', () => {
  const opened = (): ChatModel => run([
    activity({ kind: 'tool-start', id: 'r', label: 'Read a.ts', category: 'read' }),
    activity({ kind: 'tool-start', id: 's', label: '$ sleep 30', category: 'run' }),
    activity({ kind: 'tool-done', id: 'r', label: 'Read a.ts' }),
  ], begin());

  it('marks a call open when the turn was stopped as stopped, and the turn as stopped', () => {
    const ended = applyEvent(applyEvent(opened(), worker({ type: 'stopping' })), worker({ type: 'waiting-stop' }));
    const trace = ended.traces.at(-1)!;
    expect(trace.activities.map((item) => [item.key, item.kind, item.stopped ?? false])).toEqual([['r', 'tool-done', false], ['s', 'tool-error', true]]);
    expect(trace.stopped).toBe(true);
  });

  it('settles one a finished turn never closed as done, not running for ever', () => {
    const trace = applyEvent(opened(), worker({ type: 'waiting-stop' })).traces.at(-1)!;
    expect(trace.activities.map((item) => item.kind)).toEqual(['tool-done', 'tool-done']);
    expect(trace.stopped).toBeUndefined();
  });

  it('reopens a saved stopped turn stopped, and an old one never running', () => {
    const saved = (event: { kind: 'tool-start' | 'tool-error'; label: string; id?: string; stopped?: boolean }) => session({ messages: [{ role: 'user', content: 'go' }, { role: 'assistant', content: '', activities: [{ responseOffset: 0, event }] }] });
    const stopped = applyEvent(emptyModel(), { type: 'session', session: saved({ kind: 'tool-error', stopped: true, id: 's', label: '$ sleep 30' }) }).traces[0]!;
    expect(stopped).toMatchObject({ stopped: true, activities: [{ kind: 'tool-error', stopped: true }] });
    const old = applyEvent(emptyModel(), { type: 'session', session: saved({ kind: 'tool-start', id: 's', label: '$ sleep 30' }) }).traces[0]!;
    expect(old.activities[0]!.kind).toBe('tool-done');
  });
});

describe('esc / edit: taking a waiting message back', () => {
  it('puts its text back only when the worker says it left the queue', () => {
    const taking = new Map([['a', 'first'], ['b', 'second']]);
    expect(takenBackText(taking, { type: 'unqueued', id: 'a', outcome: 'removed' })).toBe('first');
    // Already steered in, or the turn running now: it stays sent, once.
    expect(takenBackText(taking, { type: 'unqueued', id: 'b', outcome: 'running' })).toBeUndefined();
    expect(taking.size).toBe(0);
    // A plain remove asked for no text.
    expect(takenBackText(taking, { type: 'unqueued', id: 'c', outcome: 'removed' })).toBeUndefined();
  });
});

describe('enter again: send into the chat', () => {
  const message = { id: 'a', text: 'first', command: false };
  const command = { id: 'c', text: '/model opus', command: true };
  const ready = (queued: ChatModel['queued'], patch: Partial<Pick<ChatModel, 'running' | 'steerable' | 'live'>> = {}): boolean =>
    enterAgainReady({ queued, running: true, steerable: true, ...patch });

  it('is ready when a message of the user\'s is waiting', () => {
    expect(ready([message])).toBe(true);
  });

  it('never with nothing running, nothing waiting, or only a command waiting', () => {
    expect(ready([message], { running: false })).toBe(false);
    expect(ready([])).toBe(false);
    expect(ready([command])).toBe(false);
  });

  // The terminal's rule (enterAgainSends): no hint and no button for what
  // will not happen.
  it('also for a message waiting for the next pause, or in a turn that cannot take one: Enter again interrupts and sends', () => {
    expect(ready([{ ...message, held: true }])).toBe(true);
    expect(ready([message], { steerable: false })).toBe(true);
  });

  it('never once Stop was asked for', () => {
    expect(ready([message], { live: { stopping: true } as LiveTurn })).toBe(false);
  });
});

describe('esc: an answer is text or a tool', () => {
  const live = { text: '', activities: [] as Activity[] } as LiveTurn;
  it('is unanswered while only thinking', () => {
    expect(turnHasAnswer({ live })).toBe(false);
    expect(turnHasAnswer({ live: { ...live, activities: [{ key: 't', kind: 'thinking', label: 'thinking' }] } })).toBe(false);
  });
  it('has started once there is text or a tool', () => {
    expect(turnHasAnswer({ live: { ...live, text: 'hello' } })).toBe(true);
    expect(turnHasAnswer({ live: { ...live, activities: [{ key: 'c', kind: 'tool-start', label: 'read' }] } })).toBe(true);
  });
});

describe('a queued row says where it waits and what Enter does', () => {
  it('names the hold and enter again', () => {
    expect(queuedRowLabel({}, false, false)).toBe('queued');
    expect(queuedRowLabel({ held: true }, false, true)).toBe('going in at the next pause');
    expect(queuedRowLabel({}, true, true)).toBe('queued · enter again send into the chat');
    expect(queuedRowLabel({ held: true }, true, false)).toBe('queued · enter again interrupt and send');
    expect(queuedRowLabel({}, true, false)).toBe('queued · enter again interrupt and send');
  });

  it('follows the worker on whether the running turn can take a message', () => {
    const running = { ...emptyModel(), running: true };
    const on = applyEvent(running, { type: 'worker', sessionId: 's', event: { type: 'steerable', value: true } });
    expect(on.steerable).toBe(true);
    expect(applyEvent(on, { type: 'worker', sessionId: 's', event: { type: 'steerable', value: false } }).steerable).toBe(false);
  });
});

describe('tool rows', () => {
  const row = (patch: Partial<Activity>): Activity => ({ key: patch.label ?? 'k', kind: 'tool-done', label: 'tool', ...patch });

  it("shows a command's first two and last three lines, the middle counted", () => {
    const output = Array.from({ length: 12 }, (_, index) => `line ${index + 1}`);
    expect(commandOutputPreview({ category: 'run', output })).toEqual({ head: ['line 1', 'line 2'], tail: ['line 10', 'line 11', 'line 12'], hidden: 7 });
    expect(commandOutputPreview({ category: 'run', output: output.slice(0, 5) })).toEqual({ head: output.slice(0, 5), hidden: 0, tail: [] });
    // Only part of it was kept: its real ends are unknown.
    expect(commandOutputPreview({ category: 'run', output, outputOmitted: 40, outputHead: ['first', 'second'] })).toEqual({ head: ['first', 'second'], hidden: 47, tail: ['line 10', 'line 11', 'line 12'] });
    expect(commandOutputPreview({ category: 'run', output, outputOmitted: 40 })).toBeUndefined();
  });

  it('folds a finished run, reads and searches in Claude Code\'s words', () => {
    const read = (path: string): Activity => row({ label: `Read ${path}`, category: 'read' });
    expect(foldedSummary([read('a.ts'), read('b.ts'), row({ label: 'Grep foo', category: 'search' })])).toBe('Read 2 files, searched 1 pattern');
    expect(foldedSummary([row({ label: '$ npm test', category: 'run' }), row({ label: '$ npm run build', category: 'run' }), read('a.ts'), read('b.ts')]))
      .toBe('Ran 2 commands, read 2 files');
    expect(foldedSummary([row({ label: 'Edit a.ts', category: 'edit' })])).toBe('Edited a.ts');
    expect(runSummary([row({ label: 'Read a.ts', category: 'read', kind: 'tool-start' })])).toBe('Reading a.ts');
  });
});

describe('the working line', () => {
  const live = (patch: Partial<LiveTurn> = {}): LiveTurn => ({
    text: '', waitingLabel: 'thinking', activities: [], reasoning: [], seen: 0, openTools: [], steers: [],
    startedAt: 0, thinkingSince: 0, activeAt: 0, ...patch,
  });

  it('says it waits for you, in the permission colour, while an approval is up', () => {
    expect(workingStatus(live(), true, 60_000)).toMatchObject({ label: 'Waiting for you…', tone: 'asking', toneClass: 'tone-accent' });
  });

  it("names the open call's work in its category's colour", () => {
    const status = workingStatus(live({ toolPhase: 'running tests', openTools: [['t', { label: 'npm test', category: 'run' }]] }), false, 30_000);
    expect(status).toMatchObject({ label: 'Running tests…', tone: 'tool', toneClass: 'tone-accent' });
  });

  it("shows the reasoning's own heading, else writing, else working", () => {
    expect(workingStatus(live({ thought: { text: '**Inspecting the parser** first' }}), false, 2000).label).toBe('Inspecting the parser…');
    expect(workingStatus(live({ writingAt: 2_000 }), false, 2_500).label).toBe('Writing…');
    // Writing holds however long the pause (standard 9): it is not a timer.
    expect(workingStatus(live({ writingAt: 0 }), false, 3_000).label).toBe('Writing…');
    expect(workingStatus(live({ writingAt: 0 }), false, 300_000).label).toBe('Writing…');
    // A call began after the text: back to working until text arrives again.
    expect(workingStatus(live({ writingAt: 1, callAt: 2 }), false, 3_000).label).toBe('Working…');
    expect(workingStatus(live({ writingAt: 3, callAt: 2 }), false, 3_000).label).toBe('Writing…');
    expect(workingStatus(live({ thinkingSince: 0 }), false, 25_000).label).toBe('Working…');
    expect(workingStatus(live(), false, 3_000)).toMatchObject({ label: 'Working…', toneClass: 'tone-accent' });
  });

  it('never turns toward red or says nothing arrived, however long it is quiet', () => {
    expect(workingStatus(live(), false, 600_000)).toMatchObject({ tone: 'thinking', toneClass: 'tone-accent' });
  });

});

describe('a running turn folds only settled steps', () => {
  it('never folds a row still running under "earlier steps"', () => {
    const group = (kind: 'tool-start' | 'tool-done') => ({ rows: [{ kind }] });
    const lanes = ['tool-start', 'tool-start', 'tool-start', 'tool-start', 'tool-start', 'tool-done', 'tool-done', 'tool-done'] as const;
    expect(foldedGroupCount(lanes.map(group), 6), 'five agents running, three calls after').toBe(0);
    const settledFirst = ['tool-done', 'tool-done', 'tool-done', 'tool-start', 'tool-done', 'tool-done', 'tool-done', 'tool-done'] as const;
    expect(foldedGroupCount(settledFirst.map(group), 6)).toBe(2);
    expect(foldedGroupCount(Array.from({ length: 9 }, () => group('tool-done')), 6)).toBe(3);
  });
});
