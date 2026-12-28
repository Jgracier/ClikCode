import { chmod, mkdtemp, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  beginPendingTurn, consumeSessionTurn, discardPendingTurn, enqueueSessionTurn, failPendingTurn, finishPendingTurn, holdQueuedTurns, recordPendingActivity, recordPendingSteer,
  recordPendingMark, runningActivityLabel, sessionTranscriptMessages, setPendingThought, settledTranscriptMessages, stopPendingCalls,
  updatePendingResponse, type PendingTurnWithHints,
} from './checkpoint.js';
import { textTranscript } from './turn-activities.js';
import { LEGACY_INTERRUPTED_TURN_REQUEST } from './failover-prompt.js';
import type { HarnessSession } from '../session/model.js';

/** Who answers in session(): every committed answer carries it. */
const by = { origin: { route: 'local' as const, provider: 'openai', model: null } };

const stamp = (second: number): string => `2026-01-02T00:00:${String(second).padStart(2, '0')}.000Z`;

function session(): HarnessSession {
  return {
    id: 'session', route: 'local', accountId: null, provider: 'openai', model: null,
    effort: 'medium', createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z', status: 'active',
    messages: [{ role: 'user', content: 'Earlier' }, { role: 'assistant', content: 'Done' }],
  };
}

describe('a turn that left background agents running', () => {
  it('says so on the answer it ends on, once, and only when there were some', () => {
    const left = session();
    beginPendingTurn(left, 'go', stamp(1));
    updatePendingResponse(left, 'Started them.', 'append', stamp(2));
    left.pendingTurn!.pendingBackground = 2;
    finishPendingTurn(left, 'Started them.', stamp(9));
    expect(left.messages!.at(-1)!.turnEnd).toMatchObject({ pendingBackground: 2 });

    const none = session();
    beginPendingTurn(none, 'go', stamp(1));
    updatePendingResponse(none, 'Done.', 'append', stamp(2));
    finishPendingTurn(none, 'Done.', stamp(9));
    expect(none.messages!.at(-1)!.turnEnd).not.toHaveProperty('pendingBackground');
  });

  it('carries the work by kind (agents, workflows) onto the answer, for the end line', () => {
    const left = session();
    beginPendingTurn(left, 'go', stamp(1));
    updatePendingResponse(left, 'Started them.', 'append', stamp(2));
    left.pendingTurn!.pendingBackground = 2;
    left.pendingTurn!.background = { agents: 2, workflows: 1 };
    finishPendingTurn(left, 'Started them.', stamp(9));
    expect(left.messages!.at(-1)!.turnEnd).toMatchObject({ pendingBackground: 2, background: { agents: 2, workflows: 1 } });
  });
});

describe('durable turn checkpoints', () => {
  it('keeps an accepted request and its failure notice when preflight never opened a journal', async () => {
    const home = await mkdtemp(join(tmpdir(), 'clikcode-preflight-failure-'));
    const previous = process.env.CLIKCODE_HOME;
    process.env.CLIKCODE_HOME = home;
    try {
      const { markFailedTurn } = await import('./turn-journal.js');
      const { readState } = await import('../session/state/read.js');
      const { writeState } = await import('../session/state/write.js');
      const target = { ...session(), id: randomUUID() };
      const state = await readState();
      state.sessions.push(target);
      await writeState(state);
      const mark = { kind: 'notice' as const, id: 'notice:1', seq: 1, responseOffset: 0, message: 'Image attachments are not available' };
      await markFailedTurn(target.id, 'Inspect the image', { marks: [mark] });
      const saved = (await readState({ transcripts: [target.id] })).sessions.find((item) => item.id === target.id)!;
      expect(saved.messages).toEqual(target.messages);
      expect(saved.pendingTurn).toMatchObject({ prompt: 'Inspect the image', failedAt: expect.any(String), marks: [mark] });
      expect(sessionTranscriptMessages(saved).map((message) => message.content)).toContain('Inspect the image');
      // Re-reading/re-reporting the same failure cannot create another turn or notice.
      await markFailedTurn(target.id, 'Inspect the image', { marks: [mark] });
      const again = (await readState({ transcripts: [target.id] })).sessions.find((item) => item.id === target.id)!;
      expect(again.pendingTurn?.marks).toEqual([mark]);
      expect(again.messages).toEqual(target.messages);
    } finally {
      if (previous === undefined) delete process.env.CLIKCODE_HOME;
      else process.env.CLIKCODE_HOME = previous;
      await rm(home, { recursive: true, force: true });
    }
  });

  it('saves a failed partial turn without listing its still-open worker as generating', async () => {
    const home = await mkdtemp(join(tmpdir(), 'clikcode-failed-turn-'));
    const previous = process.env.CLIKCODE_HOME;
    process.env.CLIKCODE_HOME = home;
    try {
      const { markFailedTurn, startTurnCheckpoint } = await import('./turn-journal.js');
      const { readState } = await import('../session/state/read.js');
      const { livePendingTurns } = await import('../session/liveness.js');
      const target = { ...session(), id: randomUUID() };
      const checkpoint = await startTurnCheckpoint({ v: 1, sessions: [target], accounts: [] } as never, target, 'Continue', {});
      checkpoint.response('Partial answer');
      await checkpoint.persistNow();
      await markFailedTurn(target.id, 'Continue');
      const saved = (await readState({ transcripts: [target.id] })).sessions.find((item) => item.id === target.id)!;
      expect(saved.pendingTurn).toMatchObject({ prompt: 'Continue', response: 'Partial answer', failedAt: expect.any(String) });
      expect((await livePendingTurns([saved], () => true)).has(target.id)).toBe(false);
    } finally {
      if (previous === undefined) delete process.env.CLIKCODE_HOME;
      else process.env.CLIKCODE_HOME = previous;
      await rm(home, { recursive: true, force: true });
    }
  });

  it('keeps why ClikCode sent a prompt itself, from the saved journal to the message it commits as', async () => {
    const home = await mkdtemp(join(tmpdir(), 'clikcode-automatic-turn-'));
    const previous = process.env.CLIKCODE_HOME;
    process.env.CLIKCODE_HOME = home;
    try {
      const { startTurnCheckpoint } = await import('./turn-journal.js');
      const { readState } = await import('../session/state/read.js');
      const { canonicalRecord } = await import('../session/canonical.js');
      const why = 'Compacted automatically: the context was 670k tokens, over the 250k setting (/settings global compact)';
      const target = { ...session(), id: randomUUID() };
      const checkpoint = await startTurnCheckpoint({ v: 1, sessions: [target], accounts: [] } as never, target, '/compact', { automatic: why });
      await checkpoint.persistNow();
      const saved = (await readState({ transcripts: [target.id] })).sessions.find((item) => item.id === target.id)!;
      expect(saved.pendingTurn).toMatchObject({ prompt: '/compact', automatic: why });
      finishPendingTurn(saved, 'Compacted.', stamp(5));
      // The vendor was sent /compact; the conversation says why ClikCode sent it.
      expect(saved.messages?.at(-2)).toEqual({ role: 'user', content: '/compact', automatic: why });
      // Not the user's request to a model reading the conversation, nor to the provider taking it up.
      expect(textTranscript(saved.messages!)).toEqual([{ role: 'user', content: 'Earlier' }, { role: 'assistant', content: 'Done' }, { role: 'assistant', content: 'Compacted.' }]);
      expect(canonicalRecord(saved).turns.at(-1)).toMatchObject({ user: '', assistant: 'Compacted.' });
      // A /compact the user typed is theirs, as before.
      const typed = session();
      beginPendingTurn(typed, '/compact', stamp(0));
      expect(sessionTranscriptMessages(typed).at(-1)).toEqual({ role: 'user', content: '/compact' });
    } finally {
      if (previous === undefined) delete process.env.CLIKCODE_HOME;
      else process.env.CLIKCODE_HOME = previous;
      await rm(home, { recursive: true, force: true });
    }
  });

  it('keeps a failed partial turn for continuation and reopens an empty retry', () => {
    const target = session();
    beginPendingTurn(target, 'Continue', stamp(0));
    updatePendingResponse(target, 'Partial answer', 'append', stamp(1));
    expect(failPendingTurn(target, 'Continue', stamp(2))).toBe(true);
    expect(target.pendingTurn).toMatchObject({ response: 'Partial answer', failedAt: stamp(2) });
    expect(sessionTranscriptMessages(target).at(-1)?.content).toBe('Partial answer');

    const empty = session();
    beginPendingTurn(empty, 'Try again', stamp(0));
    failPendingTurn(empty, 'Try again', stamp(1));
    beginPendingTurn(empty, 'Try again', stamp(2));
    expect(empty.pendingTurn?.failedAt).toBeUndefined();
  });
  it('names the chat from the first message and stores the answer as the vendor wrote it', async () => {
    const home = await mkdtemp(join(tmpdir(), 'clikcode-complete-'));
    const previous = process.env.CLIKCODE_HOME;
    process.env.CLIKCODE_HOME = home;
    try {
      const { completeTurnCheckpoint, startTurnCheckpoint } = await import('./turn-journal.js');
      const target = { ...session(), id: randomUUID(), name: undefined, messages: [], attachments: ['/tmp/example.png'], shellNotes: [] };
      const state = { v: 1, sessions: [target], accounts: [] } as never;
      const checkpoint = await startTurnCheckpoint(state, target, 'Fix the parser', {});
      const answer = await completeTurnCheckpoint(
        target, checkpoint, 'Fixed it.',
      );
      expect(answer).toBe('Fixed it.');
      const { readState } = await import('../session/state/read.js');
      const saved = (await readState()).sessions.find((item) => item.id === target.id);
      expect(saved?.name).toBe('Fix the parser');
      expect(saved?.nameSource).toBe('message');
      expect(saved?.messages?.at(-1)).toEqual({ role: 'assistant', content: 'Fixed it.', ...by, turnEnd: { ms: expect.any(Number) } });
      expect(saved?.attachments).toEqual([]);
      expect(saved?.pendingTurn).toBeUndefined();
    } finally {
      if (previous === undefined) delete process.env.CLIKCODE_HOME;
      else process.env.CLIKCODE_HOME = previous;
      await rm(home, { recursive: true, force: true });
    }
  });

  it('takes the vendor title over a name made from the first message, and never over the user\'s', async () => {
    const home = await mkdtemp(join(tmpdir(), 'clikcode-complete-'));
    const previous = process.env.CLIKCODE_HOME;
    process.env.CLIKCODE_HOME = home;
    try {
      const { completeTurnCheckpoint, startTurnCheckpoint } = await import('./turn-journal.js');
      const target = { ...session(), id: randomUUID(), name: undefined, messages: [], attachments: [], shellNotes: [] };
      const state = { v: 1, sessions: [target], accounts: [] } as never;
      const first = await startTurnCheckpoint(state, target, 'Fix the parser', {});
      await completeTurnCheckpoint(target, first, 'Ok.', { vendor: async () => undefined });
      expect(target.name).toBe('Fix the parser');
      const second = await startTurnCheckpoint(state, target, 'and then?', {});
      await completeTurnCheckpoint(target, second, 'Ok.', { vendor: async () => 'Parser repair' });
      expect(target.name).toBe('Parser repair');
      expect(target.nameSource).toBe('provider');
      target.nameSource = 'user';
      const third = await startTurnCheckpoint(state, target, 'again', {});
      await completeTurnCheckpoint(target, third, 'Ok.', { vendor: async () => 'Something else' });
      expect(target.name).toBe('Parser repair');
    } finally {
      if (previous === undefined) delete process.env.CLIKCODE_HOME;
      else process.env.CLIKCODE_HOME = previous;
      await rm(home, { recursive: true, force: true });
    }
  });

  it('makes a submitted prompt and streamed response portable before completion', () => {
    const target = session();
    beginPendingTurn(target, 'Continue the work', '2026-01-02T00:00:00.000Z');
    updatePendingResponse(target, 'Partial ', 'append', '2026-01-02T00:00:01.000Z');
    updatePendingResponse(target, 'answer', 'append', '2026-01-02T00:00:02.000Z');

    expect(sessionTranscriptMessages(target).slice(-2)).toEqual([
      { role: 'user', content: 'Continue the work' },
      { role: 'assistant', content: 'Partial answer', ...by },
    ]);
    expect(target.messages).toHaveLength(2);
  });

  it('drops a recap line a model wrote under its answer, from what is saved', () => {
    const target = session();
    beginPendingTurn(target, 'Did you ship [Did: x]?', '2026-01-02T00:00:00.000Z');
    updatePendingResponse(target, 'Shipped.\n\n[Did: $ npm test', 'append', '2026-01-02T00:00:01.000Z');
    updatePendingResponse(target, ' · and 5 more]\n', 'append', '2026-01-02T00:00:02.000Z');
    expect(target.pendingTurn?.response).toBe('Shipped.');
    finishPendingTurn(target, 'Shipped.\n\n[Did: $ npm test · and 5 more]', '2026-01-02T00:00:03.000Z');
    const [user, answer] = target.messages!.slice(-2);
    // The user's own words are kept as written.
    expect(user!.content).toBe('Did you ship [Did: x]?');
    expect(answer!.content).toBe('Shipped.');
  });

  it('counts a turn\'s time without what it waited on the user, as both live clocks do', async () => {
    const { setUserWaiting } = await import('./user-wait.js');
    const target = session();
    const at = (seconds: number): number => Date.parse('2026-01-02T00:00:00.000Z') + seconds * 1000;
    beginPendingTurn(target, 'Edit it', new Date(at(0)).toISOString());
    // An approval up from 2s to 32s, a sign-in from 40s to 50s.
    setUserWaiting(target.id, true, at(2));
    setUserWaiting(target.id, false, at(32));
    setUserWaiting(target.id, true, at(40));
    setUserWaiting(target.id, false, at(50));
    finishPendingTurn(target, 'Done.', new Date(at(60)).toISOString());
    expect(target.messages?.at(-1)?.turnEnd).toEqual({ ms: 20_000 });
  });

  it('finalizes exactly once and clears the in-flight journal', () => {
    const target = session();
    beginPendingTurn(target, 'Continue', '2026-01-02T00:00:00.000Z');
    updatePendingResponse(target, 'Partial', 'append', '2026-01-02T00:00:01.000Z');
    // The report contains everything that streamed, and more.
    finishPendingTurn(target, 'Partial -- and the final answer', '2026-01-02T00:00:02.000Z');

    expect(target.pendingTurn).toBeUndefined();
    expect(target.messages?.slice(-2)).toEqual([
      { role: 'user', content: 'Continue' },
      { role: 'assistant', content: 'Partial -- and the final answer', ...by, turnEnd: { ms: 2_000 } },
    ]);
  });

  it('does not add account-switch metadata to the conversation transcript', () => {
    const target = session();
    beginPendingTurn(target, 'Continue', '2026-01-02T00:00:00.000Z');
    (target.pendingTurn as unknown as Record<string, unknown>).accountSwitch = { from: 'personal', to: 'work', reason: 'quota-exhausted' };
    finishPendingTurn(target, 'Done.', '2026-01-02T00:00:02.000Z');
    expect(target.messages?.at(-1)).not.toHaveProperty('accountSwitch');
  });

  it('keeps what streamed when the report is only its last part', () => {
    // Claude-shaped CLIs put only the LAST text block in `result`. Saving it
    // is what made everything before the final tool call vanish at turn end.
    const target = session();
    beginPendingTurn(target, 'Fix it', '2026-01-02T00:00:00.000Z');
    updatePendingResponse(target, "I'm checking the workspace first.\n\nFound it: the fix is live.", 'append', '2026-01-02T00:00:01.000Z');
    finishPendingTurn(target, 'Found it: the fix is live.', '2026-01-02T00:00:02.000Z');
    expect(target.messages?.at(-1)?.content).toBe("I'm checking the workspace first.\n\nFound it: the fix is live.");
  });

  it('uses the report when nothing streamed', () => {
    const target = session();
    beginPendingTurn(target, 'Hi', '2026-01-02T00:00:00.000Z');
    finishPendingTurn(target, 'Hello.', '2026-01-02T00:00:01.000Z');
    expect(target.messages?.at(-1)?.content).toBe('Hello.');
  });

  it('clears a failed attempt before a failover response starts', () => {
    const target = session();
    beginPendingTurn(target, 'Continue', '2026-01-02T00:00:00.000Z');
    updatePendingResponse(target, 'obsolete partial', 'append', '2026-01-02T00:00:01.000Z');
    updatePendingResponse(target, '', 'replace', '2026-01-02T00:00:02.000Z');
    expect(target.pendingTurn?.response).toBeUndefined();
    expect(target.pendingTurn?.outputStarted).toBe(false);
    updatePendingResponse(target, 'replacement', 'replace', '2026-01-02T00:00:03.000Z');
    expect(target.pendingTurn?.response).toBe('replacement');
  });

  it('retains bounded tool activity when a provider fails before prose', () => {
    const target = session();
    beginPendingTurn(target, 'Fix it', '2026-01-02T00:00:00.000Z');
    recordPendingActivity(target, { kind: 'tool-start', label: 'inspect repository', id: 'inspect' }, '2026-01-02T00:00:01.000Z');
    recordPendingActivity(target, { kind: 'tool-done', label: 'inspect repository', id: 'inspect' }, '2026-01-02T00:00:02.000Z');

    // The call itself is kept with the turn, one record per call -- drawn
    // where it happened when the chat is opened again. The id is what makes
    // the two frames one call.
    expect(sessionTranscriptMessages(target).at(-1)).toEqual({
      role: 'assistant', content: '',
      activities: [{ event: { kind: 'tool-done', label: 'inspect repository', id: 'inspect' }, responseOffset: 0 }], ...by,
    });
    // A text-only reader (a replay into another provider) is told of it.
    expect(textTranscript(sessionTranscriptMessages(target)).at(-1)).toEqual({ role: 'assistant', content: 'Tool calls: inspect repository.' });
  });

  it('keeps every call of a long turn with its output, placed where it happened', () => {
    const target = session();
    beginPendingTurn(target, 'Run them', stamp(0));
    updatePendingResponse(target, 'Running the parts.\n\n', 'append', stamp(1));
    for (let index = 0; index < 30; index += 1) {
      recordPendingActivity(target, { kind: 'tool-start', label: `$ part${index}`, id: `t${index}`, category: 'run' }, stamp(2));
      recordPendingActivity(target, { kind: 'tool-done', label: `$ part${index}`, id: `t${index}`, output: [`part${index} ok`] }, stamp(3));
    }
    updatePendingResponse(target, 'All pass.', 'append', stamp(4));
    finishPendingTurn(target, undefined, stamp(5));
    const answer = target.messages!.at(-1)!;
    expect(answer.content).toBe('Running the parts.\n\nAll pass.');
    expect(answer.activities).toHaveLength(30);
    expect(answer.activities![0]).toEqual({ event: { kind: 'tool-done', label: '$ part0', id: 't0', category: 'run', output: ['part0 ok'] }, responseOffset: 'Running the parts.\n\n'.length });
    expect(target.pendingTurn).toBeUndefined();
  });

  it('splits a steered turn\'s calls between the messages it became', () => {
    const target = session();
    beginPendingTurn(target, 'Work', stamp(0));
    updatePendingResponse(target, 'First part.\n\n', 'append', stamp(1));
    recordPendingActivity(target, { kind: 'tool-done', label: '$ one', id: 'a' }, stamp(2));
    recordPendingSteer(target, 'also two', stamp(3), target.pendingTurn!.response!.length, stamp(3));
    updatePendingResponse(target, 'Second part.', 'append', stamp(4));
    recordPendingActivity(target, { kind: 'tool-done', label: '$ two', id: 'b' }, stamp(5));
    finishPendingTurn(target, undefined, stamp(6));
    expect(target.messages!.slice(-3)).toEqual([
      { role: 'assistant', content: 'First part.\n\n', activities: [{ event: { kind: 'tool-done', label: '$ one', id: 'a', category: 'run' }, responseOffset: 13 }], ...by },
      { role: 'user', content: 'also two' },
      { role: 'assistant', content: 'Second part.', activities: [{ event: { kind: 'tool-done', label: '$ two', id: 'b', category: 'run' }, responseOffset: 12 }], ...by, turnEnd: { ms: 6_000 } },
    ]);
  });

  it('discards an unanswered checkpoint so Escape can restore the draft', () => {
    const target = session();
    beginPendingTurn(target, 'Edit me', '2026-01-02T00:00:00.000Z');
    expect(discardPendingTurn(target, 'Edit me')).toBe(true);
    expect(sessionTranscriptMessages(target)).toEqual(target.messages);
  });

  it('keeps one line when the same request is retried before it produced output', () => {
    const target = session();
    const before = target.messages?.map((message) => message.content);
    beginPendingTurn(target, 'Fix the parser', '2026-01-02T00:00:00.000Z');
    beginPendingTurn(target, 'Fix the parser', '2026-01-02T00:00:02.000Z');
    expect(target.messages?.map((message) => message.content)).toEqual(before);
    expect(target.pendingTurn?.prompt).toBe('Fix the parser');
    expect(sessionTranscriptMessages(target).map((message) => message.content)).toEqual([...(before ?? []), 'Fix the parser']);
  });

  it('commits an older failed turn before beginning the next one', () => {
    const target = session();
    beginPendingTurn(target, 'First', '2026-01-02T00:00:00.000Z');
    updatePendingResponse(target, 'Partial', 'append', '2026-01-02T00:00:01.000Z');
    beginPendingTurn(target, 'Second', '2026-01-03T00:00:00.000Z');

    expect(target.messages?.slice(-2)).toEqual([
      { role: 'user', content: 'First' },
      { role: 'assistant', content: 'Partial', ...by },
    ]);
    expect(target.pendingTurn?.prompt).toBe('Second');
  });

  it('preserves native steering inside the active turn transcript', () => {
    const target = session();
    beginPendingTurn(target, 'Initial request', '2026-01-02T00:00:00.000Z');
    // Typed between two blocks. (Typed inside one, the steer is drawn after the
    // block, where the live view put it: steer-replay.vitest.test.ts.)
    updatePendingResponse(target, 'Before.\n\nAfter.', 'append', '2026-01-02T00:00:01.000Z');
    recordPendingSteer(target, 'Prioritize tests', '2026-01-02T00:00:01.000Z', 7, '2026-01-02T00:00:01.000Z');
    expect(sessionTranscriptMessages(target).slice(-4)).toEqual([
      { role: 'user', content: 'Initial request' },
      { role: 'assistant', content: 'Before.\n\n', ...by },
      { role: 'user', content: 'Prioritize tests' },
      { role: 'assistant', content: 'After.', ...by },
    ]);
  });

  it('durably queues and atomically consumes a follow-up turn', () => {
    const target = session();
    const queued = { id: 'queued-1', text: '/this remains conversation text', submittedAt: '2026-01-02T00:00:00.000Z' };
    enqueueSessionTurn(target, queued, queued.submittedAt);
    enqueueSessionTurn(target, queued, queued.submittedAt);
    expect(target.queuedTurns).toEqual([queued]);
    expect(consumeSessionTurn(target, queued.id)).toBe(true);
    expect(target.queuedTurns).toBeUndefined();
  });

  it('queues a notification once while an identical one is undelivered', () => {
    const target = session();
    const at = '2026-01-02T00:00:00.000Z';
    const notice = (id: string, text = '[ClikCode] Background work was stopped') => ({ id, text, submittedAt: at, kind: 'notification' as const });
    enqueueSessionTurn(target, notice('n1'), at);
    enqueueSessionTurn(target, notice('n2'), at);
    // The user may well type the same words twice; those are theirs.
    enqueueSessionTurn(target, { id: 'u1', text: '[ClikCode] Background work was stopped', submittedAt: at }, at);
    enqueueSessionTurn(target, notice('n3', '[background shell 2 exited] npm test'), at);
    expect(target.queuedTurns?.map((item) => item.id)).toEqual(['n1', 'u1', 'n3']);
    // Delivered, the same news is news again.
    consumeSessionTurn(target, 'n1');
    enqueueSessionTurn(target, notice('n4'), at);
    expect(target.queuedTurns?.map((item) => item.id)).toEqual(['u1', 'n3', 'n4']);
  });
});

describe('a live submission is queued or it is not', () => {
  /** Reported: a queued message ran, and its text came back in the composer
   * at the same time. queue() writes the entry and then persists it; when the
   * write failed, the rejection handed the text back to the draft while the
   * entry a later flush carried ran the turn anyway. The composer cannot
   * represent both, so a failed write takes the entry out again. */
  it('is not left in the queue when its write fails', async () => {
    const home = await mkdtemp(join(tmpdir(), 'clikcode-queue-'));
    const previous = process.env.CLIKCODE_HOME;
    process.env.CLIKCODE_HOME = home;
    try {
      const { DurableTurnCheckpoint } = await import('./turn-journal.js');
      const session = {
        id: randomUUID(), conversationId: randomUUID(), route: 'local', status: 'active',
        createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), messages: [],
      } as unknown as Parameters<typeof beginPendingTurn>[0];
      const state = { v: 1, sessions: [session], accounts: [] } as never;
      const checkpoint = await DurableTurnCheckpoint.start(state, session, 'first prompt');
      await checkpoint.flush(); // the start write is not awaited by start()

      // Every write from here on fails, the way a full disk or a revoked
      // directory does.
      await chmod(home, 0o500);
      const submission = { id: randomUUID(), text: 'follow up', submittedAt: new Date().toISOString() };
      await expect(checkpoint.queue(submission)).rejects.toThrow();
      expect(session.queuedTurns, 'a turn nobody was told about stayed in the queue').toBeUndefined();
    } finally {
      await chmod(home, 0o700).catch(() => undefined);
      if (previous === undefined) delete process.env.CLIKCODE_HOME;
      else process.env.CLIKCODE_HOME = previous;
      await rm(home, { recursive: true, force: true }).catch(() => undefined);
    }
  });
});

describe('running sub-agents in the turn journal', () => {
  const at = (second: number) => `2026-01-02T00:00:${String(second).padStart(2, '0')}.000Z`;

  it('adds an agent call, follows its step, and drops it when it completes', () => {
    const target = session();
    beginPendingTurn(target, 'Work', at(0));
    recordPendingActivity(target, { kind: 'tool-start', label: 'Agent(Explore the repo)', id: 'a1' }, at(1));
    recordPendingActivity(target, { kind: 'tool-start', label: 'Read(src/index.ts)', id: 'c1', parentId: 'a1' }, at(2));
    expect(target.pendingTurn?.subagents).toEqual([
      { id: 'a1', label: 'Agent(Explore the repo)', startedAt: at(1), step: 'Read(src/index.ts)', stepAt: at(2) },
    ]);
    recordPendingActivity(target, { kind: 'tool-done', label: 'Agent(Explore the repo)', id: 'a1' }, at(3));
    expect(target.pendingTurn?.subagents).toBeUndefined();
  });

  it('counts a call the envelope marks as an agent, and never a shell command', () => {
    const target = session();
    beginPendingTurn(target, 'Work', at(0));
    recordPendingActivity(target, { kind: 'tool-start', label: 'researcher', agent: true, id: 'x' }, at(1));
    recordPendingActivity(target, { kind: 'tool-start', label: 'task build', category: 'run', id: 'y' }, at(1));
    expect(target.pendingTurn?.subagents?.map((agent) => agent.id)).toEqual(['x']);
  });

  it('still records a sub-agent edit as a change to the workspace', () => {
    const target = session();
    beginPendingTurn(target, 'Work', at(0));
    recordPendingActivity(target, { kind: 'tool-start', label: 'Task(Fix it)', id: 'a1' }, at(1));
    recordPendingActivity(target, { kind: 'tool-start', label: 'Edit(src/a.ts)', category: 'edit', id: 'e', parentId: 'a1' }, at(2));
    // Kept for recovery, while only the agent's row is shown in chat.
    expect(target.pendingTurn?.activities?.map((item) => item.event.label)).toEqual(['Task(Fix it)', 'Edit(src/a.ts)']);
    expect(target.pendingTurn?.activities?.[0]?.event.childTools).toBe(1);
    expect((target.pendingTurn as PendingTurnWithHints).touchedFiles).toEqual(['src/a.ts']);
    expect((target.pendingTurn as PendingTurnWithHints).mutatingActivity).toBe(true);
  });
});

describe('joining a turn another window is running', () => {
  const running = (): HarnessSession => ({
    ...session(),
    pendingTurn: {
      prompt: 'continue', startedAt: '2026-01-02T00:00:00.000Z', updatedAt: '2026-01-02T00:10:00.000Z', outputStarted: true,
      activities: [
        { event: { kind: 'tool-done', label: 'Bash(npx vitest)', id: 'v' }, responseOffset: 0 },
        { event: { kind: 'tool-start', label: 'Bash(node scripts/verify.mjs)', id: 'w' }, responseOffset: 0 },
      ],
    },
  });
  /** A journal written before calls were kept as records. */
  const legacy = (): HarnessSession => ({
    ...running(),
    pendingTurn: { ...running().pendingTurn!, activities: ['started Bash(npx vitest)', 'completed tool', 'started Bash(node scripts/verify.mjs)'] as never },
  });

  it('draws the conversation without the followed turn, which the live view draws', () => {
    // Folded in, it read "› continue / Interrupted turn activity: …" and then
    // the same prompt again live beneath it.
    expect(settledTranscriptMessages(running(), 'continue')).toEqual(session().messages);
    expect(sessionTranscriptMessages(running()).at(-1)?.activities?.map((item) => item.event.label)).toEqual(['$ npx vitest', '$ node scripts/verify.mjs']);
  });

  it('keeps an older interrupted turn that is not the one being followed', () => {
    expect(settledTranscriptMessages(running(), 'something newer')).toHaveLength(4);
  });

  it('names the call the turn is running, and nothing once it completed', () => {
    expect(runningActivityLabel(running().pendingTurn)).toBe('running $ node scripts/verify.mjs');
    const done = running();
    recordPendingActivity(done, { kind: 'tool-done', label: 'tool', id: 'w' }, '2026-01-02T00:11:00.000Z');
    expect(runningActivityLabel(done.pendingTurn)).toBeUndefined();
  });

  it('settles open calls when a turn fails, including checkpoints written by older workers', () => {
    const failed = running();
    expect(failPendingTurn(failed, 'continue', '2026-01-02T00:11:00.000Z')).toBe(true);
    expect(runningActivityLabel(failed.pendingTurn)).toBeUndefined();
    expect(sessionTranscriptMessages(failed).at(-1)?.activities?.map((item) => [item.event.kind, item.event.stopped])).toEqual([
      ['tool-done', undefined], ['tool-error', true],
    ]);
    const legacy = running();
    legacy.pendingTurn!.failedAt = '2026-01-02T00:11:00.000Z';
    expect(runningActivityLabel(legacy.pendingTurn)).toBeUndefined();
    expect(sessionTranscriptMessages(legacy).at(-1)?.activities?.at(-1)?.event).toMatchObject({ kind: 'tool-error', stopped: true });
  });

  it('reads a journal of one-line strings as calls, and never throws on one', () => {
    expect(runningActivityLabel(legacy().pendingTurn)).toBe('running $ node scripts/verify.mjs');
    const messages = sessionTranscriptMessages(legacy());
    expect(messages.at(-1)?.activities?.map((item) => [item.event.kind, item.event.label])).toEqual([
      ['tool-done', '$ npx vitest'], ['tool-start', '$ node scripts/verify.mjs'],
    ]);
    const done = legacy();
    (done.pendingTurn!.activities as unknown as string[]).push('completed tool');
    expect(runningActivityLabel(done.pendingTurn)).toBeUndefined();
    // A new call recorded onto an old journal converts it.
    recordPendingActivity(done, { kind: 'tool-start', label: 'Read a.ts', id: 'r' }, '2026-01-02T00:12:00.000Z');
    expect(done.pendingTurn!.activities!.map((item) => item.event.label)).toEqual(['$ npx vitest', '$ node scripts/verify.mjs', 'Read a.ts']);
    const junk = { ...session(), pendingTurn: { ...running().pendingTurn!, activities: [null, 7, { event: 'x' }, 'nonsense'] as never } };
    expect(() => sessionTranscriptMessages(junk)).not.toThrow();
    expect(runningActivityLabel(junk.pendingTurn)).toBeUndefined();
  });

  it('stores a continuation an older build journalled as the rest of the interrupted answer, never as a message the user typed', () => {
    const resumed = { ...session(), messages: [{ role: 'user' as const, content: 'Fix the parser' }, { role: 'assistant' as const, content: 'Half of it' }] };
    beginPendingTurn(resumed, LEGACY_INTERRUPTED_TURN_REQUEST, '2026-01-01T00:00:01.000Z');
    expect(sessionTranscriptMessages(resumed)).toEqual(resumed.messages);
    updatePendingResponse(resumed, 'The other half', 'append', '2026-01-01T00:00:02.000Z');
    finishPendingTurn(resumed, undefined, '2026-01-01T00:00:03.000Z');
    expect(resumed.messages).toEqual([
      { role: 'user', content: 'Fix the parser' }, { role: 'assistant', content: 'Half of it' }, { role: 'assistant', content: 'The other half', ...by, turnEnd: { ms: 2_000 } },
    ]);
  });
});

describe('the turn\'s durable marks and order (standards 1, 4, 7, 8, 11)', () => {
  it('draws a row the steer caused after the steer, though both sit at one offset', () => {
    const target = session();
    beginPendingTurn(target, 'Work', stamp(0));
    updatePendingResponse(target, 'Looking. ', 'append', stamp(1));
    recordPendingActivity(target, { kind: 'tool-done', label: '$ before', id: 'a', seq: 1 }, stamp(2));
    recordPendingSteer(target, 'use bun', stamp(3), 9, stamp(3), 'steer-1', 2);
    recordPendingActivity(target, { kind: 'tool-done', label: '$ caused', id: 'b', seq: 3 }, stamp(4));
    finishPendingTurn(target, undefined, stamp(5));
    const [before, steer, after] = target.messages!.slice(-3);
    expect(before!.activities!.map((call) => call.event.id)).toEqual(['a']);
    expect(steer).toMatchObject({ role: 'user', content: 'use bun', seq: 2 });
    expect(after!.activities!.map((call) => call.event.id)).toEqual(['b']);
    expect(after!.activities![0]!.responseOffset).toBe(0);
  });

  it('keeps the settled thought, plan, notice and approval outcome with the turn, each where it began', () => {
    const target = session();
    beginPendingTurn(target, 'Work', stamp(0));
    updatePendingResponse(target, 'First. ', 'append', stamp(1));
    recordPendingMark(target, { kind: 'thought', id: 'thought:t1', seq: 1, responseOffset: 7, durationMs: 4200, heading: 'Inspecting the parser', text: 'x' }, stamp(2));
    recordPendingMark(target, { kind: 'plan', id: 'plan', seq: 2, responseOffset: 7, entries: [{ content: 'one', status: 'pending' }] }, stamp(2));
    recordPendingMark(target, { kind: 'plan', id: 'plan', seq: 9, responseOffset: 99, entries: [{ content: 'one', status: 'completed' }] }, stamp(3));
    updatePendingResponse(target, 'Second.', 'append', stamp(4));
    recordPendingMark(target, { kind: 'notice', id: 'notice:3', seq: 3, responseOffset: 14, message: 'Switched account' }, stamp(4));
    recordPendingMark(target, { kind: 'outcome', id: 'outcome:q', seq: 4, responseOffset: 14, outcome: 'approved', label: 'Run npm test?' }, stamp(5));
    finishPendingTurn(target, undefined, stamp(6));
    const answer = target.messages!.at(-1)!;
    expect(answer.marks!.map((mark) => [mark.kind, mark.seq, mark.responseOffset])).toEqual([
      ['thought', 1, 7], ['plan', 2, 7], ['notice', 3, 14], ['outcome', 4, 14],
    ]);
    // The plan updated in place and was kept after every step was done.
    expect(answer.marks![1]).toMatchObject({ kind: 'plan', entries: [{ content: 'one', status: 'completed' }] });
    expect(answer.marks![0]).toMatchObject({ heading: 'Inspecting the parser', durationMs: 4200 });
  });

  it('settles a thought still open when the turn is stopped, so it is not lost', () => {
    const target = session();
    beginPendingTurn(target, 'Work', stamp(0));
    updatePendingResponse(target, 'Hello. ', 'append', stamp(1));
    setPendingThought(target, { id: 'r1', text: '**Checking the cache** then reading', seq: 4, responseOffset: 7, startedAtMs: Date.parse(stamp(2)), heading: 'Checking the cache' }, stamp(2));
    stopPendingCalls(target, Date.parse(stamp(5)));
    expect(target.pendingTurn!.thought).toBeUndefined();
    expect(target.pendingTurn!.marks).toEqual([
      { kind: 'thought', id: 'thought:r1', seq: 4, responseOffset: 7, durationMs: 3000, heading: 'Checking the cache', text: '**Checking the cache** then reading' },
    ]);
  });

  it('moves marks with a replaced answer, as it moves calls and steers', () => {
    const target = session();
    beginPendingTurn(target, 'Work', stamp(0));
    updatePendingResponse(target, 'Alpha beta gamma delta epsilon.', 'append', stamp(1));
    recordPendingMark(target, { kind: 'notice', id: 'notice:1', seq: 1, responseOffset: 5, message: 'early' }, stamp(2));
    recordPendingMark(target, { kind: 'notice', id: 'notice:2', seq: 2, responseOffset: 31, message: 'late' }, stamp(2));
    updatePendingResponse(target, 'Alpha  beta gamma delta epsilon.', 'replace', stamp(3));
    expect(target.pendingTurn!.marks!.map((mark) => mark.responseOffset)).toEqual([5, 0]);
  });
});

describe('recording a steer', () => {
  it('reports failure when there is no turn to record it on', () => {
    expect(recordPendingSteer(session(), 'late', stamp(1), 0, stamp(1))).toBe(false);
    const running = session();
    beginPendingTurn(running, 'go', stamp(0));
    expect(recordPendingSteer(running, 'now', stamp(1), 0, stamp(1))).toBe(true);
  });
});

describe('the queue a Stop holds', () => {
  it('is held on the conversation by every Stop, queued or not, and any turn that begins releases it', () => {
    const chat = session();
    expect(holdQueuedTurns(chat)).toBe(true); // nothing queued yet: what arrives later on its own (a finished shell) is held too
    expect(chat.queueHeld).toBe(true);
    beginPendingTurn(chat, 'a message of the user', stamp(0));
    expect(chat.queueHeld).toBeUndefined();
    enqueueSessionTurn(chat, { id: 'q1', text: 'next', submittedAt: stamp(1) }, stamp(1));
    expect(holdQueuedTurns(chat)).toBe(true);
    expect(chat.queueHeld).toBe(true);
    expect(holdQueuedTurns(chat)).toBe(false); // already held
    beginPendingTurn(chat, 'a new message of the user', stamp(2));
    expect(chat.queueHeld).toBeUndefined();
    expect(chat.queuedTurns).toHaveLength(1); // released to run after it, not dropped
  });
});
