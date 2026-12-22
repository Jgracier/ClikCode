import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BackgroundTurnChannel } from '../harness/transport/background-turn.js';
import type { HarnessSession } from '../session/model.js';

const state = { sessions: [] as HarnessSession[] };
vi.mock('../session/state/read.js', () => ({ readState: async () => state }));
/** Set: a save waits for it -- a save still in flight. */
let writeGate: Promise<void> | undefined;
vi.mock('../session/state/write.js', () => ({ writeState: async () => { await writeGate; } }));
const noted = vi.hoisted(() => [] as unknown[]);
vi.mock('../turn/vendor-compaction.js', () => ({ noteVendorCompactionFacts: (source: unknown, facts: unknown) => noted.push({ source, facts }) }));

const { backgroundTurnRecord, createVendorBackgroundRunner, splitRefusal, NOTIFICATION_RETRY_PROMPT } = await import('./vendor-background.js');

function fakeObserver() {
  const frames: string[] = [];
  let generation = 0;
  return {
    frames,
    get turnGeneration() { return generation; },
    startTurn: (label: string) => { generation++; frames.push(`start ${label}`); },
    stopWaiting: () => frames.push('stop'),
    response: (text: string) => frames.push(`delta ${text}`),
    activityEvent: (event: { kind: string; label: string }) => frames.push(`${event.kind} ${event.label}`),
    activity: (message: string) => frames.push(`note ${message}`),
    phase: () => undefined,
    setPlan: () => undefined,
    approval: async () => true,
    render: (session: HarnessSession) => frames.push(`render ${session.messages?.length ?? 0}`),
    endTurn(session?: HarnessSession) { if (session) this.render(session); this.stopWaiting(); },
  };
}

describe('a worker running vendor background turns', () => {
  beforeEach(() => { writeGate = undefined; state.sessions = [{ id: 's', messages: [{ role: 'user', content: 'go' }, { role: 'assistant', content: 'STARTED' }] } as HarnessSession]; });

  it('publishes a live turn even when background work has no task counts, then clears it', async () => {
    const observer = fakeObserver();
    const runningChanged = vi.fn();
    const runner = createVendorBackgroundRunner({ sessionId: 's', observer: observer as never, userTurnRunning: () => false, changed: () => undefined, runningChanged });
    const channel = new BackgroundTurnChannel('acp', 'vendor-turn');
    runner.handle(channel);
    expect(runningChanged).toHaveBeenCalledTimes(1);
    expect(Number.isFinite(Date.parse(runningChanged.mock.calls[0]![0]))).toBe(true);
    expect(runner.busy).toBe(true);
    channel.finish('completed');
    await vi.waitFor(() => expect(runner.busy).toBe(false));
    expect(runningChanged).toHaveBeenLastCalledWith(undefined);
  });

  it('broadcasts one like a turn, keeps the worker busy, and persists what it did', async () => {
    const observer = fakeObserver();
    const changed = vi.fn();
    const runner = createVendorBackgroundRunner({ sessionId: 's', observer: observer as never, userTurnRunning: () => false, changed });
    const channel = new BackgroundTurnChannel('codex-app-server', 'background-work');
    runner.handle(channel);
    expect(runner.busy).toBe(true);
    channel.observer.onActivity?.({ kind: 'tool-done', label: 'sleep 30; echo BG', id: 'bg' });
    channel.finish('completed');
    await vi.waitFor(() => expect(runner.busy).toBe(false));
    expect(observer.frames).toEqual(['start background work', 'tool-done sleep 30; echo BG', 'render 3', 'stop']);
    expect(state.sessions[0]!.messages!.at(-1)).toEqual({ role: 'assistant', content: 'Background work finished: sleep 30; echo BG.' });
    expect(changed).toHaveBeenCalled();
  });

  it('waits for a user turn that is still finishing, and leaves a superseding turn\'s waiting line alone', async () => {
    const observer = fakeObserver();
    let userRunning = true;
    const runner = createVendorBackgroundRunner({ sessionId: 's', observer: observer as never, userTurnRunning: () => userRunning, changed: () => undefined });
    const channel = new BackgroundTurnChannel('acp', 'vendor-turn');
    channel.observer.onResponseDelta?.('The sub-agent finished.');
    runner.handle(channel);
    expect(observer.frames).toEqual([]);
    userRunning = false;
    runner.userTurnEnded();
    expect(observer.frames).toEqual(['start background work', 'delta The sub-agent finished.']);
    userRunning = true; // the next user turn started and superseded it
    observer.startTurn('thinking');
    channel.finish('superseded');
    await vi.waitFor(() => expect(runner.busy).toBe(false));
    expect(observer.frames).not.toContain('stop');
    // Not saved beside the user turn, whose checkpoint rewrites the whole
    // transcript as it goes and would erase it...
    expect(state.sessions[0]!.messages).toHaveLength(2);
    // ...but once that turn's own save is done.
    userRunning = false;
    const saved = await runner.saveSuperseded();
    expect(saved?.messages?.at(-1)).toEqual({ role: 'assistant', content: 'The sub-agent finished.' });
    expect(state.sessions[0]!.messages!.at(-1)).toEqual({ role: 'assistant', content: 'The sub-agent finished.' });
  });

  it('saves a record superseded after the user turn\'s save when that turn ends', async () => {
    const observer = fakeObserver();
    let userRunning = false;
    const runner = createVendorBackgroundRunner({ sessionId: 's', observer: observer as never, userTurnRunning: () => userRunning, changed: () => undefined });
    const channel = new BackgroundTurnChannel('codex-app-server', 'vendor-turn');
    channel.observer.onResponseDelta?.('Late news.');
    runner.handle(channel);
    userRunning = true;
    observer.startTurn('thinking');
    expect(await runner.saveSuperseded()).toBeUndefined(); // the user turn's finally: nothing yet
    channel.finish('superseded');
    await vi.waitFor(() => expect(runner.busy).toBe(false));
    userRunning = false;
    runner.userTurnEnded();
    await runner.settled();
    expect(state.sessions[0]!.messages!.at(-1)).toEqual({ role: 'assistant', content: 'Late news.' });
  });

  it('has a user turn wait for a background record being saved', async () => {
    const observer = fakeObserver();
    let release!: () => void;
    writeGate = new Promise((resolve) => { release = resolve; });
    const runner = createVendorBackgroundRunner({ sessionId: 's', observer: observer as never, userTurnRunning: () => false, changed: () => undefined });
    const channel = new BackgroundTurnChannel('acp', 'vendor-turn');
    channel.observer.onResponseDelta?.('Done in the background.');
    runner.handle(channel);
    channel.finish('completed');
    let settled = false;
    await vi.waitFor(() => expect(state.sessions[0]!.messages).toHaveLength(3));
    void runner.settled().then(() => { settled = true; });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(settled).toBe(false);
    release();
    await vi.waitFor(() => expect(settled).toBe(true));
  });

  it('does not end a turn that started while its record was being saved', async () => {
    const observer = fakeObserver();
    let userRunning = false;
    let release!: () => void;
    writeGate = new Promise((resolve) => { release = resolve; });
    const runner = createVendorBackgroundRunner({ sessionId: 's', observer: observer as never, userTurnRunning: () => userRunning, changed: () => undefined });
    const channel = new BackgroundTurnChannel('codex-app-server', 'background-work');
    channel.observer.onResponseDelta?.('Background result.');
    runner.handle(channel);
    channel.finish('completed');
    await vi.waitFor(() => expect(state.sessions[0]!.messages).toHaveLength(3));
    // While that save is in flight a user turn runs to its end, and the
    // window starts the next one from its queue.
    userRunning = true;
    observer.startTurn('thinking');
    userRunning = false;
    observer.stopWaiting();
    observer.startTurn('thinking');
    release();
    await vi.waitFor(() => expect(runner.busy).toBe(false));
    // The only stop is the user turn's own: the queued turn is left running.
    expect(observer.frames.filter((frame) => frame === 'stop')).toHaveLength(1);
    expect(observer.frames.at(-1)).toBe('start thinking');
  });

  it('keeps nothing for a background turn that showed nothing', () => {
    expect(backgroundTurnRecord({ text: '  ', ended: 'completed' }, [])).toBeUndefined();
    expect(backgroundTurnRecord({ text: '', ended: 'completed' }, ['tool', 'tool'])).toBeUndefined();
    expect(backgroundTurnRecord({ text: '', ended: 'completed' }, ['failed tool'])).toBeUndefined();
    expect(backgroundTurnRecord({ text: '', ended: 'closed' }, ['sleep 30'])).toBeUndefined();
  });
});

describe('an idle compaction the vendor ran with no turn open', () => {
  beforeEach(() => {
    noted.length = 0;
    state.sessions = [{ id: 's', nativeHarness: 'claude', model: 'opus', messages: [{ role: 'user', content: 'go' }, { role: 'assistant', content: 'DONE' }], lastUsage: { contextUsed: 412_000, contextWindow: 1_000_000, at: '2026-12-22T00:00:00.000Z' } } as HarnessSession];
  });

  it('shows "Compacted", keeps it as ClikCode keeps its own, and notes the vendor\'s numbers', async () => {
    const observer = fakeObserver();
    const runner = createVendorBackgroundRunner({ sessionId: 's', observer: observer as never, userTurnRunning: () => false, changed: () => undefined });
    const channel = new BackgroundTurnChannel('acp', 'vendor-turn');
    runner.handle(channel);
    channel.observer.onPhase?.('Compacting…');
    channel.observer.onNotice?.('Compacted');
    channel.observer.onCompaction?.({ trigger: 'idle', preTokens: 412_000, postTokens: 15_000 });
    channel.finish('completed');
    await vi.waitFor(() => expect(runner.busy).toBe(false));
    expect(observer.frames).toEqual(['start background work', 'note Compacted', 'render 3', 'stop']);
    const session = state.sessions[0]!;
    expect(session.messages!.at(-1)).toEqual({ role: 'user', content: '/compact', automatic: 'Compacted' });
    expect(session.compaction).toMatchObject({ through: 3, noteRecord: true });
    await vi.waitFor(() => expect(noted).toHaveLength(1));
    expect(noted[0]).toEqual({
      source: { harness: 'claude', model: 'opus', conversation: 's', settings: undefined, window: 1_000_000 },
      facts: { trigger: 'idle', preTokens: 412_000, postTokens: 15_000 },
    });
  });
});

describe('a background turn that ends on the vendor\'s usage-limit refusal', () => {
  const REFUSAL = 'You\'ve hit your session limit · resets 6:50pm (America/Denver)';
  beforeEach(() => { writeGate = undefined; state.sessions = [{ id: 's', messages: [{ role: 'user', content: 'go' }, { role: 'assistant', content: 'STARTED' }] } as HarnessSession]; });

  it('cuts the refusal off the prose it followed, with the reset time', () => {
    const split = splitRefusal(`That was a real failure, not a flake.${REFUSAL}`, Date.parse('2026-10-30T20:00:00Z'));
    expect(split).toMatchObject({ prose: 'That was a real failure, not a flake.', refusal: REFUSAL });
    expect(split?.resetsAt).toBe('2026-10-31T00:50:00.000Z');
    expect(splitRefusal('I raised the session limit to 5 for real.')).toBeUndefined();
    expect(splitRefusal(REFUSAL)?.prose).toBe('');
  });

  it('records the refusal as its own row, never on the previous text, and parks a retry for after the reset', async () => {
    const observer = fakeObserver();
    const resumeParked = vi.fn();
    const runner = createVendorBackgroundRunner({ sessionId: 's', observer: observer as never, userTurnRunning: () => false, changed: () => undefined, resumeParked });
    const channel = new BackgroundTurnChannel('acp', 'vendor-turn');
    channel.observer.onResponseDelta?.(`The agent failed for real.${REFUSAL}`);
    runner.handle(channel);
    channel.finish('completed');
    await vi.waitFor(() => expect(runner.busy).toBe(false));
    const messages = state.sessions[0]!.messages!;
    expect(messages.map((message) => message.content)).toEqual([
      'go', 'STARTED', 'The agent failed for real.', `${REFUSAL} The notification will be retried after the reset.`,
    ]);
    const parked = state.sessions[0]!.resumeAt!;
    expect(parked.prompt).toBe(NOTIFICATION_RETRY_PROMPT);
    expect(Date.parse(parked.at)).toBeGreaterThan(Date.now());
    expect(resumeParked).toHaveBeenCalled();
    // The live view drops the refusal from the prose it was streamed after.
    expect(observer.frames).toContain('delta The agent failed for real.');
  });

  it('keeps a wait already parked, and still records the refusal as its own row', async () => {
    const observer = fakeObserver();
    const keep = { at: '2099-01-01T00:00:00.000Z', prompt: 'earlier', setAt: '2026-10-30T00:00:00.000Z' };
    state.sessions[0]!.resumeAt = keep;
    const runner = createVendorBackgroundRunner({ sessionId: 's', observer: observer as never, userTurnRunning: () => false, changed: () => undefined });
    const channel = new BackgroundTurnChannel('acp', 'vendor-turn');
    channel.observer.onResponseDelta?.(REFUSAL);
    runner.handle(channel);
    channel.finish('completed');
    await vi.waitFor(() => expect(runner.busy).toBe(false));
    expect(state.sessions[0]!.resumeAt).toEqual(keep);
    expect(state.sessions[0]!.messages!.at(-1)!.content).toContain('The notification will be retried after the reset.');
  });
});
