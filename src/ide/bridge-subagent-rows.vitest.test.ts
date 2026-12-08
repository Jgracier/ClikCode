import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';

class FakeClient extends EventEmitter {
  initialSnapshot = Promise.resolve({ type: 'snapshot' as const, live: undefined });
  sent: Record<string, unknown>[] = [];
  send(command: Record<string, unknown>) { this.sent.push(command); }
}
const attach = vi.fn(async () => new FakeClient());
vi.mock('../worker/client.js', () => ({ WorkerClient: { attach } }));

const { WorkerLink } = await import('./bridge-worker.js');

const link = (features: string[]) => new WorkerLink({
  channel: { send: vi.fn() }, sessionId: 'chat', closed: false, shown: true, features: new Set(features),
  enqueue: vi.fn(), prompter: {} as never, report: vi.fn(), refreshUsage: vi.fn(), scheduleDrain: vi.fn(),
} as never);

describe('an editor that shows what a running sub-agent says', () => {
  it('asks the worker to tell it, before anything else arrives, only when it named the feature', async () => {
    const named = await link(['session-delta', 'subagent-rows']).workerFor('chat') as unknown as FakeClient;
    expect(named.sent).toEqual([{ type: 'watch-subagents', on: true }]);
    const plain = await link(['session-delta']).workerFor('chat') as unknown as FakeClient;
    expect(plain.sent).toEqual([]);
  });

  it('passes the worker\'s rows on to the editor like any other worker event', async () => {
    const send = vi.fn();
    const l = new WorkerLink({ channel: { send }, sessionId: 'chat', closed: false, shown: true, features: new Set(['subagent-rows']), enqueue: vi.fn(), prompter: {} as never, report: vi.fn(), refreshUsage: vi.fn(), scheduleDrain: vi.fn() } as never);
    const client = await l.workerFor('chat') as unknown as FakeClient;
    const event = { type: 'subagent-rows', parentId: 'ag1', from: 0, rows: [{ kind: 'text', text: 'hi' }], running: true };
    client.emit('event', event);
    expect(send).toHaveBeenCalledWith({ type: 'worker', sessionId: 'chat', event });
  });
});
