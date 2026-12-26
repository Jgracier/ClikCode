import { afterEach, describe, expect, it, vi } from 'vitest';
import { chmod, mkdir, mkdtemp, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readState } from './read.js';
import { writeState } from './write.js';
import { resetHarnessStateCaches } from './index-file.js';
import { sweepState } from './sweep.js';
import type { HarnessSession } from '../model.js';
import { deleteConversations } from './deletions.js';

const previousHome = process.env.CLIKCODE_HOME;
let root = '';
afterEach(async () => {
  if (root) await chmod(join(root, 'workers'), 0o700).catch(() => undefined); // fallback-ok: cleanup, the directory may not exist
  if (previousHome === undefined) delete process.env.CLIKCODE_HOME;
  else process.env.CLIKCODE_HOME = previousHome;
  resetHarnessStateCaches();
  if (root) await rm(root, { recursive: true, force: true });
});

const DAY = 86_400_000;
const chat = (id: string, extra: Partial<HarnessSession> = {}): HarnessSession => ({
  id, route: 'gateway', accountId: null, provider: 'gateway', model: null, effort: 'platform-managed', permissionMode: 'bypass',
createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), status: 'active',
  messages: [{ role: 'user', content: `hello ${id}` }], ...extra,
} as HarnessSession);

async function artifacts(id: string, ageMs = 0): Promise<string[]> {
  const paths = [join(root, 'sessions', id, 'harness.jsonl'), join(root, 'checkpoints', id, 't1', 'manifest.json'), join(root, 'turn-changes', `${id}.json`)];
  for (const path of paths) {
    await mkdir(join(path, '..'), { recursive: true });
    await writeFile(path, '{}');
  }
  const old = new Date(Date.now() - ageMs);
  for (const path of [join(root, 'sessions', id), join(root, 'checkpoints', id), join(root, 'turn-changes', `${id}.json`)]) await utimes(path, old, old);
  return [join(root, 'sessions', id), join(root, 'checkpoints', id), join(root, 'turn-changes', `${id}.json`)];
}

describe('deleting a conversation', () => {
  it('removes its agent history, checkpoints, and change log with it', async () => {
    root = await mkdtemp(join(tmpdir(), 'clikcode-forget-'));
    process.env.CLIKCODE_HOME = root;
    const state = await readState();
    state.sessions.push(chat('gone'), chat('kept'));
    await writeState(state);
    const gone = await artifacts('gone');
    const kept = await artifacts('kept');
    deleteConversations(state, ['gone']);
    await writeState(state);
    for (const path of [...gone, join(root, 'sessions', 'gone.json')]) expect(existsSync(path)).toBe(false);
    for (const path of kept) expect(existsSync(path)).toBe(true);
  });
});

describe('the housekeeping sweep', () => {
  it('removes old orphans and strays, settles a dead turn, and keeps everything live', async () => {
    root = await mkdtemp(join(tmpdir(), 'clikcode-sweep-'));
    process.env.CLIKCODE_HOME = root;
    const state = await readState();
    const old = new Date(Date.now() - 3 * DAY).toISOString();
    state.sessions.push(
      chat('live'),
      chat('crashed', { pendingTurn: { prompt: 'do it', startedAt: old, updatedAt: old, outputStarted: true, response: 'half done' } }),
      chat('recent-turn', { pendingTurn: { prompt: 'now', startedAt: new Date().toISOString(), updatedAt: new Date().toISOString(), outputStarted: false } }),
      chat('adopted', { messages: undefined, nativeSessionId: 'vendor-thread', name: 'Adopted' }),
      chat('orphan'),
    );
    await writeState(state);
    // Deleted on purpose; a crashed process left its artifacts behind.
    deleteConversations(state, ['orphan']);
    await writeState(state);
    const live = await artifacts('live', 2 * DAY);
    const orphan = await artifacts('orphan', 2 * DAY);
    // Not listed, but never deleted: the index lost it. Its artifacts are the only copy.
    const unlisted = await artifacts('unlisted', 2 * DAY);
    const fresh = await artifacts('just-created', 0);
    await writeFile(join(root, 'index.json.123.abc.tmp'), 'x');
    await utimes(join(root, 'index.json.123.abc.tmp'), new Date(Date.now() - DAY), new Date(Date.now() - DAY));

    const report = await sweepState();
    expect(report).toMatchObject({ orphans: 1, stranded: 1, settled: 1 });
    for (const path of orphan) expect(existsSync(path)).toBe(false);
    for (const path of [...live, ...fresh, ...unlisted]) expect(existsSync(path)).toBe(true);

    resetHarnessStateCaches();
    const after = await readState();
    expect(after.sessions.map((session) => session.id).sort()).toEqual(['adopted', 'crashed', 'live', 'recent-turn']);
    const crashed = after.sessions.find((session) => session.id === 'crashed')!;
    expect(crashed.pendingTurn).toBeUndefined();
    expect(crashed.messages?.slice(-2)).toEqual([{ role: 'user', content: 'do it' }, { role: 'assistant', content: 'half done', origin: expect.objectContaining({ route: crashed.route }) }]);
    expect(after.sessions.find((session) => session.id === 'recent-turn')?.pendingTurn?.prompt).toBe('now');
  });

  it('removes a sub-agent directory whose chat is gone and an old row whose transcript is gone, and keeps live ones', async () => {
    root = await mkdtemp(join(tmpdir(), 'clikcode-sweep-rows-'));
    process.env.CLIKCODE_HOME = root;
    const state = await readState();
    const old = new Date(Date.now() - 40 * DAY).toISOString();
    state.sessions.push(
      chat('parent'),
      chat('lost', { updatedAt: old }),
      chat('recent-lost', { updatedAt: new Date().toISOString() }),
    );
    await writeState(state);
    // The row survives but no transcript was ever stored for it: a lost index entry, the way a restore leaves it.
    for (const name of (await readdir(join(root, 'sessions'))).filter((n) => n.startsWith('lost'))) await rm(join(root, 'sessions', name));
    // A sub-agent's directory is named for a chat that is not one; a live run's is fresh.
    await artifacts('gone.task.1', 2 * DAY);
    await artifacts('parent.task.live', 0);

    const report = await sweepState();
    expect(report).toMatchObject({ rows: 1, orphans: 1 });
    expect(existsSync(join(root, 'sessions', 'gone.task.1'))).toBe(false);
    expect(existsSync(join(root, 'sessions', 'parent.task.live'))).toBe(true);
    resetHarnessStateCaches();
    const after = await readState({ transcripts: ['parent'] });
    expect(after.sessions.map((session) => session.id).sort()).toEqual(['parent', 'recent-lost']);
  });

  it('settles no turn and deletes no blank chat when which workers run cannot be read', async () => {
    root = await mkdtemp(join(tmpdir(), 'clikcode-sweep-unknown-'));
    process.env.CLIKCODE_HOME = root;
    const state = await readState();
    const old = new Date(Date.now() - 3 * DAY).toISOString();
    state.sessions.push(
      chat('crashed-or-not', { pendingTurn: { prompt: 'do it', startedAt: old, updatedAt: old, outputStarted: true, response: 'half done' } }),
      chat('blank', { messages: [], createdAt: old, updatedAt: old }),
    );
    await writeState(state);
    await mkdir(join(root, 'workers'), { recursive: true });
    await chmod(join(root, 'workers'), 0o000);
    const report = await sweepState();
    expect(report).toMatchObject({ settled: 0, blank: 0 });
    resetHarnessStateCaches();
    const after = await readState();
    expect(after.sessions.find((session) => session.id === 'crashed-or-not')?.pendingTurn?.prompt).toBe('do it');
  });
});

describe('the sweep\'s memory', () => {
  it('opens the transcripts of only the chats it may act on, never every one at once', async () => {
    root = await mkdtemp(join(tmpdir(), 'clikcode-sweep-memory-'));
    process.env.CLIKCODE_HOME = root;
    const state = await readState();
    const old = new Date(Date.now() - 3 * DAY).toISOString();
    state.sessions.push(
      chat('plain-1'), chat('plain-2'), chat('plain-3'),
      chat('crashed', { pendingTurn: { prompt: 'do it', startedAt: old, updatedAt: old, outputStarted: true, response: 'half done' } }),
    );
    await writeState(state);
    const asked: Array<'all' | readonly string[] | undefined> = [];
    const real = await import('./read.js');
    const original = real.readState;
    const spy = vi.spyOn(real, 'readState').mockImplementation(async (options) => { asked.push(options?.transcripts); return original(options); });
    try {
      const report = await sweepState();
      expect(report.settled).toBe(1);
    } finally { spy.mockRestore(); }
    expect(asked.some((transcripts) => transcripts === undefined || transcripts === 'all')).toBe(false);
    expect(asked.at(-1)).toEqual(['crashed']);
    const after = await readState();
    expect(after.sessions.find((item) => item.id === 'crashed')?.pendingTurn).toBeUndefined();
    expect(after.sessions.map((item) => item.id).sort()).toEqual(['crashed', 'plain-1', 'plain-2', 'plain-3']);
  });
});
