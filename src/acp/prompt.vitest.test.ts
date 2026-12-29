import { expect, it, vi } from 'vitest';
import { createAcpPrompt, requestAcpPrompt } from './prompt.js';

it('uses the same ACP request shape for a peer and a local adapter', async () => {
  const blocks = [{ type: 'text', text: 'hello' }];
  const peer = vi.fn(async () => ({ stopReason: 'end_turn' }));
  await requestAcpPrompt(peer, 'chat', blocks);
  expect(peer).toHaveBeenCalledWith('session/prompt', { sessionId: 'chat', prompt: blocks });

  const adapter = createAcpPrompt('chat', async (text) => text.toUpperCase());
  await expect(requestAcpPrompt(adapter.request, 'chat', blocks)).resolves.toEqual({ stopReason: 'end_turn', result: 'HELLO' });
  await expect(requestAcpPrompt(adapter.request, 'other', blocks)).rejects.toMatchObject({ code: -32002 });
});

it('passes cancellation to the local executor and ends with the ACP stop reason', async () => {
  const cancel = new AbortController();
  const execute = vi.fn((_text: string, signal: AbortSignal) => new Promise<void>((resolve) => {
    signal.addEventListener('abort', () => resolve(), { once: true });
  }));
  const adapter = createAcpPrompt('chat', execute, cancel.signal);
  const pending = requestAcpPrompt(adapter.request, 'chat', [{ type: 'text', text: 'hello' }]);
  cancel.abort();
  await expect(pending).resolves.toEqual({ stopReason: 'cancelled' });
  expect(execute.mock.calls[0]?.[1].aborted).toBe(true);
});
