import { describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readState } from '../session/state/read.js';
import { writeState } from '../session/state/write.js';
import { resetHarnessStateCaches } from '../session/state/index-file.js';
import type { HarnessSession } from '../session/model.js';
import { DurableTurnCheckpoint } from './turn-journal.js';

/** A turn that failed (its model stopped) was marked failed through a fresh read of the conversation, while the
 * turn's own journal still held it as running: the error's notice, written by that journal moments later, put the
 * turn back as running. The chat read as working for good, and a Stop found nothing to stop. */
describe('a turn that failed', () => {
  it('stays failed, with the error that ended it, whatever its journal is asked to write after', async () => {
    const root = await mkdtemp(join(tmpdir(), 'clikcode-turn-failed-'));
    const previous = process.env.CLIKCODE_HOME;
    process.env.CLIKCODE_HOME = root;
    try {
      const state = await readState();
      const now = new Date(Date.now() - 60_000).toISOString();
      const session = {
        id: 's', route: 'gateway', accountId: null, provider: 'gateway', model: null, effort: 'platform-managed', permissionMode: 'bypass',
        createdAt: now, updatedAt: now, status: 'active', messages: [{ role: 'user', content: 'earlier' }],
      } as HarnessSession;
      state.sessions.push(session);
      await writeState(state);
      const checkpoint = await DurableTurnCheckpoint.start(state, session, 'give me this audit', undefined);
      await checkpoint.flush();

      // The error is said in the turn, then the turn is settled as failed in the journal's own copy.
      checkpoint.recordMark({ kind: 'notice', id: 'notice:1', seq: 1, responseOffset: 0, message: 'Error: Your model is not running' });
      expect(await checkpoint.fail('give me this audit')).toBe(true);
      // Anything of the turn still writing afterwards writes nothing.
      checkpoint.recordMark({ kind: 'notice', id: 'notice:2', seq: 2, responseOffset: 0, message: 'late' });
      await checkpoint.flush();
      await new Promise((resolve) => setTimeout(resolve, 400));

      resetHarnessStateCaches();
      const stored = (await readState({ transcripts: ['s'] })).sessions.find((item) => item.id === 's')!;
      expect(stored.pendingTurn?.failedAt).toBeDefined();
      expect(stored.pendingTurn?.marks?.map((mark) => mark.id)).toEqual(['notice:1']);
      // A journal that is not that turn's any more changes nothing.
      expect(await checkpoint.fail('give me this audit')).toBe(false);
    } finally {
      if (previous === undefined) delete process.env.CLIKCODE_HOME;
      else process.env.CLIKCODE_HOME = previous;
      await rm(root, { recursive: true, force: true });
    }
  });
});
