import { describe, expect, it } from 'vitest';
import type { HarnessSession } from '../session/model.js';
import { readState } from '../session/state/read.js';
import { writeState } from '../session/state/write.js';
import { enqueueSessionTurn } from '../turn/checkpoint.js';
import { defaultTools } from '../agent/tools/registry.js';
import type { ToolContext } from '../agent/tool-contract.js';
import { finishedTurn, orchestratorsFor } from './chat-finished.js';

function chat(id: string, extra: Partial<HarnessSession> = {}): HarnessSession {
  const at = new Date().toISOString();
  return {
    id, route: 'local', accountId: null, provider: 'google', model: 'gemini-3', effort: 'medium', permissionMode: 'ask',
    createdAt: at, updatedAt: at, status: 'active', nativeHarness: 'gemini', name: `Chat ${id}`,
    messages: [{ role: 'user', content: 'fix it' }, { role: 'assistant', content: 'Fixed the build. All green.' }], ...extra,
  } as HarnessSession;
}

describe('completion updates', () => {
  it('tells of a finished turn, but not a stop, a compaction or a turn a notice started', () => {
    const session = chat('worker-chat-1');
    expect(finishedTurn(session, 'fix it', 'completed', false)).toEqual({ chat: 'worker-chat-1', title: 'Chat worker-chat-1', outcome: 'done', what: 'Fixed the build.', asked: 'fix it' });
    expect(finishedTurn(session, 'fix it', 'error: limit reached', false)).toMatchObject({ outcome: 'blocked', what: 'limit reached' });
    expect(finishedTurn(session, 'fix it', 'cancelled', false)).toBeUndefined();
    expect(finishedTurn(session, '/compact', 'completed', true)).toBeUndefined();
    expect(finishedTurn(session, '[ClikCode] Chat finished: "x" (y) done.', 'completed', false)).toBeUndefined();
    // A canvas turn answers a chat that finished: its own finish tells no one, or the two would answer each other.
    expect(finishedTurn(session, '[Canvas now: the message below is from the canvas\n\n[Chat finished: "x" (y) done.]', 'completed', false)).toBeUndefined();
  });

  it("quotes the request it was given, without the note in front of it, and says this turn's own answer when it has it", () => {
    const session = chat('worker-chat-2', { messages: [{ role: 'assistant', content: 'An older answer.' }, { role: 'user', content: 'Deploy the report app' }] });
    const noted = '<clikcode_resource_note>\nYou hold the Orchestrator role.\n</clikcode_resource_note>\n\nDeploy the report app';
    // A turn that said nothing ends on its request: the older answer before it is not told as this turn's.
    const silent = finishedTurn(session, noted, 'completed', false);
    expect(silent).toMatchObject({ asked: 'Deploy the report app', outcome: 'done' });
    expect(silent?.what).toBeUndefined();
    // The live answer of THIS turn wins over the transcript's last one: a notice queued behind another turn would otherwise repeat it.
    expect(finishedTurn(session, noted, 'completed', false, 'The report app is live.')).toMatchObject({ what: 'The report app is live.' });
    // A long request is one line, cut on a word.
    const long = finishedTurn(session, 'word '.repeat(80), 'completed', false)!;
    expect(long.asked?.endsWith('…')).toBe(true);
    expect(long.asked!.length).toBeLessThanOrEqual(201);
  });

  it('goes to every active Orchestrator chat on this machine but the one that finished, and none of its branches', async () => {
    const state = await readState();
    state.sessions.push(
      chat('orch-a-0001', { roles: ['orchestrator'] }), chat('orch-b-0002', { roles: ['orchestrator'] }),
      chat('plain-0003'), chat('orch-closed-0004', { roles: ['orchestrator'], status: 'closed' }),
      chat('orch-a-branch-0005', { roles: ['orchestrator'], conversationId: 'orch-a-0001' }),
    );
    await writeState(state);
    const ids = (finished: string) => orchestratorsFor(state.sessions, finished).map((item) => item.id).sort();
    expect(ids('orch-a-0001')).toEqual(['orch-b-0002']);
    expect(ids('orch-a-branch-0005')).toEqual(['orch-b-0002']);
    expect(ids('plain-0003')).toEqual(['orch-a-0001', 'orch-a-branch-0005', 'orch-b-0002']);
  });

  it('keeps one update per chat waiting, the latest', () => {
    const orchestrator = chat('orch-q-0006', { roles: ['orchestrator'] });
    const at = new Date().toISOString();
    const update = (id: string, about: string, text: string) => enqueueSessionTurn(orchestrator, { id, text, submittedAt: at, kind: 'notification', durable: true, about }, at);
    update('u1', 'chat-x', 'x first');
    update('u2', 'chat-y', 'y first');
    update('u3', 'chat-x', 'x second');
    expect(orchestrator.queuedTurns?.map((item) => item.text)).toEqual(['y first', 'x second']);
  });

  it("gives ClikCode's agent the message and stop tools only in an Orchestrator chat, and checks the role on each call", async () => {
    const names = (tools: ReturnType<typeof defaultTools>): string[] => tools.map((tool) => tool.name).filter((name) => name.endsWith('_conversation'));
    expect(names(defaultTools())).toEqual(['read_conversation']);
    expect(names(defaultTools(true))).toEqual(['read_conversation', 'message_conversation', 'stop_conversation', 'configure_conversation']);
    const message = defaultTools(true).find((tool) => tool.name === 'message_conversation')!;
    expect(message.class).toBe('write');
    const configure = defaultTools(true).find((tool) => tool.name === 'configure_conversation')!;
    expect(configure.class).toBe('write');
    const refusedChange = await configure.run({ id: 'orch-a-0001', model: 'x' }, { sessionId: 'plain-0003' } as ToolContext);
    expect(refusedChange).toMatchObject({ isError: true });
    expect(refusedChange.output).toContain('does not hold the Orchestrator role');
    const refused = await message.run({ id: 'orch-a-0001', message: 'hi' }, { sessionId: 'plain-0003' } as ToolContext);
    expect(refused).toMatchObject({ isError: true });
    expect(refused.output).toContain('does not hold the Orchestrator role');
    const self = await message.run({ id: 'orch-a-0001', message: 'hi' }, { sessionId: 'orch-a-0001' } as ToolContext);
    expect(self.output).toBe('That is this chat. Name another.');
    const selfChange = await configure.run({ id: 'orch-a-0001', model: 'x' }, { sessionId: 'orch-a-0001' } as ToolContext);
    expect(selfChange.output).toBe('That is this chat. Name another.');
  });
});
