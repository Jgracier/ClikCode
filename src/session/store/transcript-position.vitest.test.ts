import { describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readState } from '../state/read.js';
import { writeState } from '../state/write.js';
import { resetHarnessStateCaches } from '../state/index-file.js';
import type { HarnessSession } from '../model.js';
import { readTranscriptAt, transcriptPosition, transcriptPrefix } from './transcripts.js';
import { DurableTurnCheckpoint } from '../../turn/turn-journal.js';

describe('where a history stands in its log', () => {
  it('names exactly the messages a snapshot held, and nothing after a rewind and a new turn with the same count', async () => {
    const root = await mkdtemp(join(tmpdir(), 'clikcode-position-'));
    const previous = process.env.CLIKCODE_HOME;
    process.env.CLIKCODE_HOME = root;
    try {
      const now = new Date().toISOString();
      let state = await readState();
      state.sessions.push({
        id: 's', route: 'gateway', accountId: null, provider: 'gateway', model: null, effort: 'platform-managed', permissionMode: 'bypass',
        createdAt: now, updatedAt: now, status: 'active', messages: [{ role: 'user', content: 'one' }, { role: 'assistant', content: 'first answer' }],
      } as HarnessSession);
      await writeState(state);
      resetHarnessStateCaches();
      state = await readState({ transcripts: ['s'] });
      const held = state.sessions.find((item) => item.id === 's')!.messages!;
      const at = transcriptPosition(held);
      expect(at).toMatchObject({ end: 2 });
      expect((await readTranscriptAt('s', at!))?.map((message) => message.content)).toEqual(['one', 'first answer']);
      // Rewound to the first message, and a new turn: as many messages as before, not the same ones.
      const session = state.sessions.find((item) => item.id === 's')!;
      session.messages = [{ role: 'user', content: 'one' }];
      await writeState(state);
      session.messages = [...session.messages, { role: 'assistant', content: 'second answer' }];
      await writeState(state);
      expect(await readTranscriptAt('s', at!)).toBeUndefined();
      const now2 = (await readState({ transcripts: ['s'] })).sessions.find((item) => item.id === 's')!.messages!;
      expect(now2).toHaveLength(held.length);
      expect((await readTranscriptAt('s', transcriptPosition(now2)!))?.map((message) => message.content)).toEqual(['one', 'second answer']);
    } finally {
      if (previous === undefined) delete process.env.CLIKCODE_HOME; else process.env.CLIKCODE_HOME = previous;
      await rm(root, { recursive: true, force: true });
    }
  });

  it('places a turn\'s own history, folded from an unfinished turn and stored as the baseline\'s copy, by the conversation', async () => {
    const root = await mkdtemp(join(tmpdir(), 'clikcode-position-'));
    const previous = process.env.CLIKCODE_HOME;
    process.env.CLIKCODE_HOME = root;
    try {
      const now = new Date().toISOString();
      let state = await readState();
      state.sessions.push({
        id: 't', route: 'gateway', accountId: null, provider: 'gateway', model: null, effort: 'platform-managed', permissionMode: 'bypass',
        createdAt: now, updatedAt: now, status: 'active', messages: [{ role: 'user', content: 'one' }, { role: 'assistant', content: 'first answer' }],
        pendingTurn: { prompt: 'two', response: 'cut short', startedAt: now, updatedAt: now, outputStarted: true },
      } as HarnessSession);
      await writeState(state);
      resetHarnessStateCaches();
      state = await readState({ transcripts: ['t'] });
      const session = state.sessions.find((item) => item.id === 't')!;
      // A turn starting on it: the unfinished one is folded into a new array, which the turn holds.
      const started = await DurableTurnCheckpoint.start(state, session, 'three');
      await started.persistNow();
      const held = session.messages!;
      expect(held.map((message) => message.content)).toEqual(['one', 'first answer', 'two', 'cut short']);
      // The write stored a copy of it: the array itself is known to no write.
      expect(transcriptPosition(held)).toBeUndefined();
      // Read again (as a window attaching does first), it is placed by the conversation, and names exactly it.
      await readState({ transcripts: ['t'] });
      const at = transcriptPosition(held, 't');
      expect(at).toMatchObject({ end: 4 });
      expect((await readTranscriptAt('t', at!))?.map((message) => message.content)).toEqual(['one', 'first answer', 'two', 'cut short']);
      // A history the log does not hold is not placed.
      expect(transcriptPosition([...held.slice(0, 3), { role: 'assistant', content: 'something else' }], 't')).toBeUndefined();
      expect(transcriptPosition([...held, { role: 'user', content: 'not stored yet' }], 't')).toBeUndefined();
    } finally {
      if (previous === undefined) delete process.env.CLIKCODE_HOME; else process.env.CLIKCODE_HOME = previous;
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('the part of a history the log holds', () => {
  it('names the start of a history whose last messages were folded in memory before their write landed, and nothing it does not hold', async () => {
    const root = await mkdtemp(join(tmpdir(), 'clikcode-prefix-'));
    const previous = process.env.CLIKCODE_HOME;
    process.env.CLIKCODE_HOME = root;
    try {
      const now = new Date().toISOString();
      let state = await readState();
      state.sessions.push({
        id: 'p', route: 'gateway', accountId: null, provider: 'gateway', model: null, effort: 'platform-managed', permissionMode: 'bypass',
        createdAt: now, updatedAt: now, status: 'active', messages: [{ role: 'user', content: 'one' }, { role: 'assistant', content: 'first answer' }, { role: 'user', content: 'two' }],
      } as HarnessSession);
      await writeState(state);
      resetHarnessStateCaches();
      state = await readState({ transcripts: ['p'] });
      const stored = state.sessions.find((item) => item.id === 'p')!.messages!;
      // The worker's history: the log's messages, then two folded in that the log does not have yet.
      const held = [...stored, { role: 'assistant' as const, content: 'answer' }, { role: 'user' as const, content: 'three' }];
      expect(transcriptPosition(held, 'p')).toBeUndefined();
      const at = transcriptPrefix(held, 'p');
      expect(at).toMatchObject({ end: 3 });
      expect((await readTranscriptAt('p', at!))?.map((message) => message.content)).toEqual(['one', 'first answer', 'two']);
      // A history that is exactly the log's is placed as it was (the whole of it).
      expect(transcriptPrefix(stored, 'p')).toMatchObject({ end: 3 });
      // Stops at the first message that is not the log's: what follows is sent, not read from the log.
      expect(transcriptPrefix([stored[0]!, { role: 'assistant', content: 'a different answer' }, stored[2]!], 'p')).toMatchObject({ end: 1 });
      // None of it is the log's: not placed, so sent whole.
      expect(transcriptPrefix([{ role: 'user', content: 'elsewhere' }], 'p')).toBeUndefined();
      expect(transcriptPrefix(held, 'no-such-conversation')).toBeUndefined();
    } finally {
      if (previous === undefined) delete process.env.CLIKCODE_HOME; else process.env.CLIKCODE_HOME = previous;
      await rm(root, { recursive: true, force: true });
    }
  });
});
