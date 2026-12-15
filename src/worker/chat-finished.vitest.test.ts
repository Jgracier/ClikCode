import { describe, expect, it } from 'vitest';
import type { HarnessSession } from '../session/model.js';
import { readState } from '../session/state/read.js';
import { writeState } from '../session/state/write.js';
import { defaultTools } from '../agent/tools/registry.js';
import type { ToolContext } from '../agent/tool-contract.js';
import { finishedTurn, orchestratorChats } from './chat-finished.js';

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
    expect(finishedTurn(session, 'fix it', 'completed', false)).toEqual({ chat: 'worker-chat-1', title: 'Chat worker-chat-1', outcome: 'done', what: 'Fixed the build.' });
    expect(finishedTurn(session, 'fix it', 'error: limit reached', false)).toMatchObject({ outcome: 'blocked', what: 'limit reached' });
    expect(finishedTurn(session, 'fix it', 'cancelled', false)).toBeUndefined();
    expect(finishedTurn(session, '/compact', 'completed', true)).toBeUndefined();
    expect(finishedTurn(session, '[ClikCode] Chat finished: "x" (y) done.', 'completed', false)).toBeUndefined();
  });

  it('goes to every active Orchestrator chat on this machine but the one that finished', async () => {
    const state = await readState();
    state.sessions.push(
      chat('orch-a-0001', { roles: ['orchestrator'] }), chat('orch-b-0002', { roles: ['orchestrator'] }),
      chat('plain-0003'), chat('orch-closed-0004', { roles: ['orchestrator'], status: 'closed' }),
    );
    await writeState(state);
    expect((await orchestratorChats('orch-a-0001')).sort()).toEqual(['orch-b-0002']);
    expect((await orchestratorChats('plain-0003')).sort()).toEqual(['orch-a-0001', 'orch-b-0002']);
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
