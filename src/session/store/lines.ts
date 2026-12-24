/** A file of JSON lines, read one line at a time: never the whole file as one string.
 *
 * V8 cannot hold a string longer than 0x1fffffe8 characters (512 MB). On 2026-12-23 a 922 MB chat log
 * could not be read at all -- not by the window, the list, search or the liveness check -- because every
 * reader decoded the whole file first. Read here, a file of any size is read; only a single line that
 * long cannot be, and it is reported (`onLine(undefined)`) rather than failing the rest. */
import { open, type FileHandle } from 'node:fs/promises';

/** How much of the file is read at a time. */
const CHUNK_BYTES = 4 * 1024 * 1024;

/** Bytes a line may have and still be decoded: each byte is at most one UTF-16 unit, so this many fit in a string. */
export const MAX_LINE_BYTES = 0x1fffffe8;

/** Each whole line in [from, to) of the file, in order: its text, or undefined for one too long to hold.
 * Returns where the last whole line ends; a last line with no newline yet (an append in progress, a torn
 * write) is not passed, and is read from there next time. `afterChunk` is awaited after the lines of each
 * part read, with where the last whole line so far ends: a reader that writes out what the lines made holds
 * one part's worth. */
export async function readLines(handle: FileHandle, from: number, to: number, onLine: (line: string | undefined) => void, afterChunk?: (end: number) => Promise<void>): Promise<number> {
  let carry: Buffer[] = [];
  let carried = 0;
  let lineStart = from;
  const chunk = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, Math.max(to - from, 1)));
  for (let at = from; at < to;) {
    const { bytesRead } = await handle.read(chunk, 0, Math.min(chunk.length, to - at), at);
    if (bytesRead === 0) break;
    const view = chunk.subarray(0, bytesRead);
    let start = 0;
    for (let newline = view.indexOf(10); newline >= 0; newline = view.indexOf(10, start)) {
      const piece = view.subarray(start, newline);
      const length = carried + piece.length;
      onLine(length > MAX_LINE_BYTES ? undefined : (carried ? Buffer.concat([...carry, piece], length) : piece).toString('utf8'));
      carry = [];
      carried = 0;
      start = newline + 1;
      lineStart = at + start;
    }
    if (start < view.length) {
      // Part of a line that goes on in the next chunk (copied: the chunk is reused). Past the longest string, not kept.
      const rest = view.subarray(start);
      if (carried + rest.length <= MAX_LINE_BYTES) carry.push(Buffer.from(rest));
      carried += rest.length;
    }
    at += bytesRead;
    await afterChunk?.(lineStart);
  }
  return lineStart;
}

/** Every whole line of the file at `path`, as readLines. */
export async function readFileLines(path: string, onLine: (line: string | undefined) => void): Promise<void> {
  const handle = await open(path, 'r');
  try {
    await readLines(handle, 0, (await handle.stat()).size, onLine);
  } finally {
    await handle.close();
  }
}
