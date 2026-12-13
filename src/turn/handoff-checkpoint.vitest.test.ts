import { describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { HarnessSession, HarnessState } from '../session/model.js';
const running = vi.hoisted(() => ({ turn: undefined as unknown }));
vi.mock('../worker/turn-bridge.js', async (original) => ({ ...await original<object>(), workerTurn: async () => running.turn }));
const { synchronizeNativeTranscript } = await import('./handoff.js');

describe('reopening a vendor thread after an interrupted turn', () => {
  it('keeps journaled subagent work when the native transcript contains only the answer text', async () => {
    const root = await mkdtemp(join(tmpdir(), 'clikcode-handoff-checkpoint-'));
    try {
      const workspace = join(root, 'work');
      const config = join(root, 'claude');
      const project = workspace.replace(/[^a-zA-Z0-9]/g, '-');
      const directory = join(config, 'projects', project);
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, 'thread.jsonl'), [
        { type: 'user', message: { content: [{ type: 'text', text: 'inspect' }] } },
        { type: 'assistant', message: { content: [{ type: 'text', text: 'Partial finding' }] } },
      ].map((line) => JSON.stringify(line)).join('\n'));
      const now = new Date().toISOString();
      const session = {
        id: 'chat', route: 'local', provider: 'anthropic', accountId: 'account', nativeHarness: 'claude',
        nativeSessionId: 'thread', workspace, model: 'opus', effort: 'medium', permissionMode: 'ask',
        createdAt: now, updatedAt: now, status: 'active',
        pendingTurn: { prompt: 'inspect', response: 'Partial finding', startedAt: now, updatedAt: now, outputStarted: true,
          marks: [{ kind: 'thought', id: 'thought:r1', seq: 1, responseOffset: 0, durationMs: 2500, heading: 'Reading first' }],
          activities: [
            { responseOffset: 0, event: { kind: 'tool-start', label: 'Agent(inspect)', id: 'agent' } },
            { responseOffset: 0, event: { kind: 'tool-done', label: 'Read(a.ts)', id: 'child', parentId: 'agent', output: ['found clue'] } },
          ],
        },
      } as HarnessSession;
      const state = { accounts: [{ id: 'account', nativeProfile: { env: 'CLAUDE_CONFIG_DIR', path: config } }] } as HarnessState;
      expect(await synchronizeNativeTranscript(state, session)).toBe(true);
      expect(session.pendingTurn).toBeUndefined();
      expect(session.messages?.at(-1)?.activities?.map((activity) => activity.event.label)).toEqual(['Agent(inspect)', 'Read a.ts']);
      expect(session.messages?.at(-1)?.activities?.[1]?.event.output).toEqual(['found clue']);
      // The thought the journal kept goes with the answer it was had for.
      expect(session.messages?.at(-1)?.marks).toMatchObject([{ kind: 'thought', heading: 'Reading first', durationMs: 2500 }]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('leaves a turn a worker is running alone: its prompt in the vendor file is not a finished turn', async () => {
    const root = await mkdtemp(join(tmpdir(), 'clikcode-handoff-running-'));
    try {
      const workspace = join(root, 'work');
      const config = join(root, 'claude');
      const directory = join(config, 'projects', workspace.replace(/[^a-zA-Z0-9]/g, '-'));
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, 'thread.jsonl'), [
        { type: 'user', message: { content: [{ type: 'text', text: 'inspect' }] } },
        { type: 'assistant', message: { content: [{ type: 'text', text: 'Partial finding' }] } },
      ].map((line) => JSON.stringify(line)).join('\n'));
      const now = new Date().toISOString();
      const session = {
        id: 'chat', route: 'local', provider: 'anthropic', accountId: 'account', nativeHarness: 'claude',
        nativeSessionId: 'thread', workspace, model: 'opus', effort: 'medium', permissionMode: 'ask',
        createdAt: now, updatedAt: now, status: 'active', messages: [],
        pendingTurn: { prompt: 'inspect', response: '', startedAt: now, updatedAt: now, outputStarted: true, activities: [] },
      } as unknown as HarnessSession;
      const state = { accounts: [{ id: 'account', nativeProfile: { env: 'CLAUDE_CONFIG_DIR', path: config } }] } as HarnessState;
      running.turn = { turnId: 't1' };
      expect(await synchronizeNativeTranscript(state, session)).toBe(false);
      // Folded here, the turn's own end would add the same prompt a second time.
      expect(session.pendingTurn).toBeDefined();
      expect(session.messages).toEqual([]);
    } finally {
      running.turn = undefined;
      await rm(root, { recursive: true, force: true });
    }
  });
});
