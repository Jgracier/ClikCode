import { mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readFileLines, readLines } from './lines.js';

let root: string;
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'cc-lines-')); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

describe('reading a file of lines a line at a time', () => {
  it('gives every line whole, those that cross a chunk included, multi-byte characters unbroken', async () => {
    // Lines of 1 B to 5 MB: several cross the 4 MB chunk boundary, one is longer than a chunk.
    const lines = ['a', 'é'.repeat(2_100_000), 'b'.repeat(5 * 1024 * 1024), '', '{"x":"日本"}', 'c'.repeat(3 * 1024 * 1024 + 7)];
    const path = join(root, 'f.jsonl');
    await writeFile(path, lines.map((line) => `${line}\n`).join(''));
    const read: Array<string | undefined> = [];
    await readFileLines(path, (line) => read.push(line));
    expect(read.length).toBe(lines.length);
    read.forEach((line, index) => expect(line === lines[index], `line ${index}`).toBe(true));
  });

  it('leaves a last line without its newline for the next read, and reads on from where it said', async () => {
    const path = join(root, 'g.jsonl');
    await writeFile(path, 'one\ntwo\nthr');
    const handle = await open(path, 'r');
    try {
      const read: string[] = [];
      const end = await readLines(handle, 0, (await handle.stat()).size, (line) => read.push(line!));
      expect(read).toEqual(['one', 'two']);
      expect(end).toBe(8);
      await writeFile(path, 'one\ntwo\nthree\nfour\n');
      const more: string[] = [];
      const next = await readLines(handle, end, (await handle.stat()).size, (line) => more.push(line!));
      expect(more).toEqual(['three', 'four']);
      expect(next).toBe(19);
    } finally {
      await handle.close();
    }
  });
});
