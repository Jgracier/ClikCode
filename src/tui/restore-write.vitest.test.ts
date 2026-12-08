import { describe, expect, it } from 'vitest';
import { writeAllSync } from './restore.js';

describe('the teardown written from a signal handler', () => {
  it('writes the rest after a short write and retries a full descriptor, so no mode reset is cut off', () => {
    const out: string[] = [];
    let calls = 0;
    const ok = writeAllSync(1, 'abcdefgh', (_fd, data, offset) => {
      calls += 1;
      if (calls === 1) return 3; // a short write
      if (calls === 2) throw Object.assign(new Error('full'), { code: 'EAGAIN' });
      out.push(data.subarray(offset).toString());
      return data.length - offset;
    });
    expect(ok).toBe(true);
    expect(out).toEqual(['defgh']);
  });
  it('gives up, counted, when the descriptor is gone', () => {
    expect(writeAllSync(1, 'x', () => { throw Object.assign(new Error('gone'), { code: 'EPIPE' }); })).toBe(false);
  });
});
