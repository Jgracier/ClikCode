/** Queued notifications folded into one turn (worker-queue.ts drainQueue) leave the queue in the write that claims the
 * turn, as the one it runs under does; a folded one taken back meanwhile is passed over. */
import { describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readState } from '../session/state/read.js';
import { writeState } from '../session/state/write.js';
import type { HarnessSession } from '../session/model.js';
import { DurableTurnCheckpoint } from './turn-journal.js';

describe('a turn that runs folded notifications', () => {
  it('takes every folded entry out of the queue when it starts, and leaves what follows', async () => {
    const root = await mkdtemp(join(tmpdir(), 'clikcode-folded-'));
    const previous = process.env.CLIKCODE_HOME;
    process.env.CLIKCODE_HOME = root;
    try {
      const state = await readState();
      const now = new Date(Date.now() - 60_000).toISOString();
      const entry = (id: string, kind?: 'notification') => ({ id, text: id, submittedAt: now, ...(kind ? { kind } : {}) });
      const session = {
        id: 's', route: 'gateway', accountId: null, provider: 'gateway', model: null, effort: 'platform-managed', permissionMode: 'bypass',
        createdAt: now, updatedAt: now, status: 'active', messages: [],
        queuedTurns: [entry('n1', 'notification'), entry('n2', 'notification'), entry('typed')], queueWait: { reason: 'model', detail: 'paused' },
      } as unknown as HarnessSession;
      state.sessions.push(session);
      await writeState(state);

      const checkpoint = await DurableTurnCheckpoint.start(state, session, 'n1\n\nn2', 'n1', undefined, ['n2', 'gone']);
      await checkpoint.flush();
      await checkpoint.close();
      const saved = (await readState({ transcripts: ['s'] })).sessions.find((item) => item.id === 's');
      expect(saved?.queuedTurns?.map((item) => item.id)).toEqual(['typed']);
      // What the queue waited on is over once a turn begins.
      expect(saved?.queueWait).toBeUndefined();
    } finally {
      if (previous === undefined) delete process.env.CLIKCODE_HOME; else process.env.CLIKCODE_HOME = previous;
      await rm(root, { recursive: true, force: true });
    }
  });
});
