/** The context gauge moves mid-turn: a worker `usage` event reaches the editor as a `context` event with the vendor's live
 * numbers, not the conversation's saved reading. */
import { describe, expect, it, vi } from 'vitest';
import type Conf from 'conf';
import type { WorkerClient } from '../worker/client.js';

const hoisted = vi.hoisted(() => ({
  session: { id: 's1', route: 'native', lastUsage: { contextUsed: 1_000, contextWindow: 100_000, at: '2026-12-01T00:00:00.000Z' } } as Record<string, unknown>,
}));

vi.mock('../session/state/read.js', () => ({ readState: async () => ({ sessions: [hoisted.session], accounts: [] }) }));

const { IdeBridge } = await import('./bridge.js');

describe('the live context gauge', () => {
  it('sends the worker usage reading through to a context event', async () => {
    const sent: Array<{ type: string; context?: { used: number; limit?: number } }> = [];
    const bridge = new IdeBridge({} as Conf, { send: (event: unknown) => { sent.push(event as never); } } as never);
    const inner = bridge as unknown as { sessionId: string; link: { onWorkerEvent: (id: string, client: WorkerClient, event: unknown) => void } };
    inner.sessionId = 's1';
    const client = { send: () => undefined, close: () => undefined } as unknown as WorkerClient;
    inner.link.onWorkerEvent('s1', client, { type: 'usage', usage: { contextUsed: 42_000, contextWindow: 200_000 } });
    await vi.waitFor(() => expect(sent.some((event) => event.type === 'context')).toBe(true));
    const context = sent.find((event) => event.type === 'context')?.context;
    expect(context?.used).toBe(42_000);
    expect(context?.limit).toBe(200_000);
  });
});
