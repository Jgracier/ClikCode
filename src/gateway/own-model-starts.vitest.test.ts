import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { followOwnModelStart, onOwnModelStart, readOwnModelStartsWith, START_FOLLOW_EVERY_MS, stopFollowingOwnModelStart, type OwnModelStartEvent } from './own-model-starts.js';
import type { OwnModelStatus } from './own-models.js';

describe('a chat following the start of the model it chose', () => {
  let events: OwnModelStartEvent[];
  let stopHearing: () => void;
  let restore: (() => void) | undefined;
  beforeEach(() => { vi.useFakeTimers(); events = []; stopHearing = onOwnModelStart((event) => events.push(event)); });
  afterEach(() => { restore?.(); restore = undefined; stopHearing(); vi.useRealTimers(); });
  const texts = () => events.flatMap((event) => ('text' in event ? [event.text] : []));
  const downloading = (gb: number): OwnModelStatus => ({ state: 'starting', start: { phase: 'starting-model', elapsedS: gb * 10, step: 'downloading', downloadedBytes: gb * 1e9, downloadBytes: 155e9 } });

  it('says where the start is from the moment the model is chosen, then each reading, then that it is ready: no message needed', async () => {
    const readings = [downloading(10), downloading(42)];
    restore = readOwnModelStartsWith(async () => readings.shift() ?? { state: 'running' });
    followOwnModelStart('chat', 'private-deployment:big', { phase: 'finding-server' });
    expect(texts()[0]).toBe('Finding an available server');
    await vi.advanceTimersByTimeAsync(START_FOLLOW_EVERY_MS);
    expect(texts().at(-1)).toMatch(/^Starting model · downloading 10 of 155 GB/);
    await vi.advanceTimersByTimeAsync(START_FOLLOW_EVERY_MS);
    expect(texts().at(-1)).toMatch(/^Starting model · downloading 42 of 155 GB/);
    await vi.advanceTimersByTimeAsync(START_FOLLOW_EVERY_MS);
    expect(events.at(-1)).toEqual({ sessionId: 'chat', ended: { ok: true, text: expect.stringMatching(/^Model ready · started in 15 s$/) } });
    // Up: nothing more is asked, so a model stopped later is never started again by this chat.
    const asked = events.length;
    await vi.advanceTimersByTimeAsync(START_FOLLOW_EVERY_MS * 4);
    expect(events).toHaveLength(asked);
  });

  it("says why a start ended, once, and asks nothing after", async () => {
    const reader = vi.fn(async (): Promise<OwnModelStatus> => ({ state: 'failed', detail: 'No GPU with enough memory is available.' }));
    restore = readOwnModelStartsWith(reader);
    followOwnModelStart('chat', 'private-deployment:big');
    await vi.advanceTimersByTimeAsync(START_FOLLOW_EVERY_MS * 3);
    expect(events.at(-1)).toEqual({ sessionId: 'chat', ended: { ok: false, text: 'private-deployment:big could not start. No GPU with enough memory is available.' } });
    expect(reader).toHaveBeenCalledTimes(1);
  });

  it('a reading that fails keeps the last one, and the start is still followed', async () => {
    let n = 0;
    restore = readOwnModelStartsWith(async () => { n += 1; if (n === 1) throw new Error('offline'); return n === 2 ? downloading(5) : { state: 'running' }; });
    followOwnModelStart('chat', 'private-deployment:big', { phase: 'finding-server' });
    await vi.advanceTimersByTimeAsync(START_FOLLOW_EVERY_MS);
    expect(texts().at(-1)).toMatch(/^Finding an available server/);
    await vi.advanceTimersByTimeAsync(START_FOLLOW_EVERY_MS);
    expect(texts().at(-1)).toMatch(/downloading 5\.0 of 155 GB/);
  });

  it('ends the follow when the Gateway says the model is gone, instead of polling a 404 forever', async () => {
    // Measured 2026-12-15: chats whose model had been released kept waking every 5 s and the Gateway
    // answered 404 ~700/hour. `model_not_found` ends the follow once; a transport failure does not.
    const reader = vi.fn(async (): Promise<OwnModelStatus> => { throw new Error('ClikDeploy Gateway wake: private-deployment:big is not one of your models'); });
    restore = readOwnModelStartsWith(reader);
    followOwnModelStart('chat', 'private-deployment:big');
    await vi.advanceTimersByTimeAsync(START_FOLLOW_EVERY_MS * 4);
    expect(reader).toHaveBeenCalledTimes(1);
    expect(events.at(-1)).toEqual({ sessionId: 'chat', ended: { ok: false, text: 'private-deployment:big is not one of your models any more. Start it again from Hosted AI.' } });
  });

  it('a chat that moves to another model stops following, and clears its row', async () => {
    const reader = vi.fn(async (): Promise<OwnModelStatus> => downloading(1));
    restore = readOwnModelStartsWith(reader);
    followOwnModelStart('chat', 'private-deployment:big');
    stopFollowingOwnModelStart('chat');
    expect(events.at(-1)).toEqual({ sessionId: 'chat', ended: { ok: true, text: '' } });
    await vi.advanceTimersByTimeAsync(START_FOLLOW_EVERY_MS * 3);
    expect(reader).not.toHaveBeenCalled();
  });
});
