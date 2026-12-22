import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readState } from './read.js';
import { writeState } from './write.js';
import { publishAccountReading } from './account-readings.js';

const previous = process.env.CLIKCODE_HOME;
let home: string | undefined;
afterEach(async () => {
  if (previous === undefined) delete process.env.CLIKCODE_HOME; else process.env.CLIKCODE_HOME = previous;
  if (home) await rm(home, { recursive: true, force: true });
  home = undefined;
});

const account = { id: 'a1', provider: 'anthropic', label: 'one', status: 'ready', models: [] };

describe('usage readings live beside the index', () => {
  it('a published reading leaves index.json as it was, and reads back on the account', async () => {
    home = await mkdtemp(join(tmpdir(), 'clikcode-readings-'));
    process.env.CLIKCODE_HOME = home;
    const state = await readState({ transcripts: [] });
    state.accounts.push({ ...account } as never);
    await writeState(state);
    const index = await readFile(join(home, 'index.json'), 'utf8');
    const stat = (await import('node:fs/promises')).stat;
    const before = (await stat(join(home, 'index.json'))).mtimeMs;
    await publishAccountReading({ id: 'a1', usage: { at: '2026-10-18T03:00:00.000Z', label: '5h 12%' } as never, usageCheckedAt: '2026-10-18T03:00:01.000Z' });
    expect(await readFile(join(home, 'index.json'), 'utf8')).toBe(index);
    expect((await stat(join(home, 'index.json'))).mtimeMs).toBe(before);
    expect(index).not.toContain('usage');
    const again = await readState({ transcripts: [] });
    expect(again.accounts[0]).toMatchObject({ usage: { label: '5h 12%' }, usageCheckedAt: '2026-10-18T03:00:01.000Z' });
  });

  it('an older reading published later does not replace a newer one, field by field', async () => {
    home = await mkdtemp(join(tmpdir(), 'clikcode-readings-'));
    process.env.CLIKCODE_HOME = home;
    await publishAccountReading({ id: 'a1', usage: { at: '2026-10-18T04:00:00.000Z', label: 'new' } as never });
    await publishAccountReading({ id: 'a1', usage: { at: '2026-10-18T03:00:00.000Z', label: 'old' } as never, usageCheckedAt: '2026-10-18T05:00:00.000Z' });
    await publishAccountReading({ id: 'b2', usageCheckedAt: '2026-10-18T05:00:00.000Z' });
    const stored = JSON.parse(await readFile(join(home, 'account-usage.json'), 'utf8')).accounts;
    expect(stored).toEqual({
      a1: { usage: { at: '2026-10-18T04:00:00.000Z', label: 'new' }, usageCheckedAt: '2026-10-18T05:00:00.000Z' },
      b2: { usageCheckedAt: '2026-10-18T05:00:00.000Z' },
    });
  });

  it('a state write neither stores a reading nor rewrites the index for one', async () => {
    home = await mkdtemp(join(tmpdir(), 'clikcode-readings-'));
    process.env.CLIKCODE_HOME = home;
    const state = await readState({ transcripts: [] });
    state.accounts.push({ ...account } as never);
    await writeState(state);
    const index = await readFile(join(home, 'index.json'), 'utf8');
    state.accounts[0]!.usageCheckedAt = '2026-10-18T03:00:01.000Z';
    state.accounts[0]!.label = 'renamed';
    await writeState(state);
    const written = await readFile(join(home, 'index.json'), 'utf8');
    expect(written).not.toBe(index);
    expect(written).toContain('renamed');
    expect(written).not.toContain('usage');
    await expect(readFile(join(home, 'account-usage.json'), 'utf8')).rejects.toThrow();
  });

  it('takes the newer copy when an older build wrote a reading into index.json', async () => {
    home = await mkdtemp(join(tmpdir(), 'clikcode-readings-'));
    process.env.CLIKCODE_HOME = home;
    const state = await readState({ transcripts: [] });
    state.accounts.push({ ...account } as never);
    await writeState(state);
    await publishAccountReading({ id: 'a1', usage: { at: '2026-10-18T03:00:00.000Z', label: 'old' } as never });
    const path = join(home, 'index.json');
    const raw = JSON.parse(await readFile(path, 'utf8'));
    raw.accounts[0].usage = { at: '2026-10-18T04:00:00.000Z', label: 'from an older build' };
    await writeFile(path, JSON.stringify(raw));
    const again = await readState({ transcripts: [] });
    expect(again.accounts[0]!.usage).toMatchObject({ label: 'from an older build' });
  });
});
