import { describe, expect, it, vi } from 'vitest';
import { submitWaiting } from './waiting-turn.js';

describe('a message typed during a turn that fails to send', () => {
  it('goes back into the composer and is explained, not silently undone', async () => {
    const stub = {
      turn: { submit: async () => { throw new Error('link dropped'); } },
      paletteCommands: [], waitingPaletteSelected: 0, waitingSubmissionId: 0, waitingSubmissions: [] as { state: string }[],
      liveResponse: '', timelineSequence: 0, waitingSubmissionWrites: new Set<Promise<unknown>>(),
      updateWaiting: vi.fn(), restoreDraft: vi.fn(), showTransientNotice: vi.fn(),
    };
    submitWaiting.call(stub as never, 'hello again', false);
    await Promise.all([...stub.waitingSubmissionWrites]);
    expect(stub.restoreDraft).toHaveBeenCalledWith('hello again');
    expect(stub.showTransientNotice).toHaveBeenCalledWith(expect.stringContaining('link dropped'), expect.any(Number));
    expect(stub.waitingSubmissions[0]?.state).toBe('error');
  });
});
