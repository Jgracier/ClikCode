/** atomicWriteFile's directory kinds: what it may do to the directory it writes into. */
import { afterEach, describe, expect, it } from 'vitest';
import { chmod, mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { atomicWriteFile, replaceWith } from './files.js';

const posix = process.platform !== 'win32';
let root: string | undefined;
afterEach(async () => { if (root) await rm(root, { recursive: true, force: true }); root = undefined; });
const fresh = async (): Promise<string> => (root = await mkdtemp(join(tmpdir(), 'clikcode-files-')));
const modeOf = async (path: string): Promise<number> => (await stat(path)).mode & 0o777;

describe('atomicWriteFile', () => {
  it.runIf(posix)('makes its own directory private, repairing an existing one', async () => {
    const dir = await fresh();
    await chmod(dir, 0o755);
    await atomicWriteFile(join(dir, 'a.json'), '{"b":1}');
    expect(await modeOf(dir)).toBe(0o700);
    expect(await modeOf(join(dir, 'a.json'))).toBe(0o600);
    expect(await readFile(join(dir, 'a.json'), 'utf8')).toBe('{"b":1}');
  });

  it.runIf(posix)('leaves a vendor directory at its mode', async () => {
    const dir = await fresh();
    await chmod(dir, 0o755);
    await atomicWriteFile(join(dir, 'thread.jsonl'), 'x', { directory: 'vendor' });
    expect(await modeOf(dir)).toBe(0o755);
    expect(await modeOf(join(dir, 'thread.jsonl'))).toBe(0o600);
  });

  it.runIf(posix)('keeps a user file\'s exact mode and leaves no temporary behind', async () => {
    const dir = await fresh();
    await chmod(dir, 0o755);
    await atomicWriteFile(join(dir, 'run.sh'), '#!/bin/sh\n', { directory: 'user', durable: false, mode: 0o755 });
    await atomicWriteFile(join(dir, 'notes.md'), 'hi', { directory: 'user', durable: false });
    expect(await modeOf(dir)).toBe(0o755);
    expect(await modeOf(join(dir, 'run.sh'))).toBe(0o755);
    expect((await modeOf(join(dir, 'notes.md'))) & 0o600).toBe(0o600);
    expect((await readdir(dir)).sort()).toEqual(['notes.md', 'run.sh']);
  });
});

describe('replacing a file another process holds open (Windows)', () => {
  const busy = (code: string): Error => Object.assign(new Error(code), { code });

  it('tries again while the target is held, and lands', async () => {
    let calls = 0;
    await replaceWith('a.tmp', 'a', 'win32', async () => { calls += 1; if (calls < 3) throw busy('EPERM'); });
    expect(calls).toBe(3);
  });

  it('gives up after about a second, and never retries elsewhere or on another error', async () => {
    let calls = 0;
    await expect(replaceWith('a.tmp', 'a', 'win32', async () => { calls += 1; throw busy('EBUSY'); })).rejects.toMatchObject({ code: 'EBUSY' });
    expect(calls).toBe(7);
    calls = 0;
    await expect(replaceWith('a.tmp', 'a', 'linux', async () => { calls += 1; throw busy('EPERM'); })).rejects.toMatchObject({ code: 'EPERM' });
    await expect(replaceWith('a.tmp', 'a', 'win32', async () => { calls += 1; throw busy('ENOENT'); })).rejects.toMatchObject({ code: 'ENOENT' });
    expect(calls).toBe(2);
  });
});
