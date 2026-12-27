import { describe, expect, it, vi } from 'vitest';
import type { HarnessSession } from '../../session/model.js';

const catalog = vi.hoisted(() => ({
  saved: vi.fn(),
  fresh: vi.fn(),
}));
vi.mock('../../integrations/clikdeploy/gateway/credentials.js', () => ({
  getApiUrl: () => 'https://gateway.test',
  getApiKeyForUrl: () => 'test-key',
}));
vi.mock('../../gateway/models.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  savedGatewayModels: catalog.saved,
  gatewayModels: catalog.fresh,
}));

const { modelClientForSession } = await import('./for-session.js');
const session = (attachments: string[] = []): HarnessSession => ({
  id: 's1', route: 'gateway', model: 'vision-model', attachments,
} as HarnessSession);

describe('Gateway turn startup', () => {
  it('starts without a model-list network request when a list is saved', async () => {
    catalog.saved.mockResolvedValue({ auto: null, models: [{ id: 'vision-model', contextWindow: 50_000 }] });
    catalog.fresh.mockClear();
    const client = await modelClientForSession(session(), { get: () => undefined } as never);
    expect(client.contextHints?.contextWindow).toBe(50_000);
    expect(catalog.fresh).not.toHaveBeenCalled();
  });

  it('fetches the list before the first step when none is saved, instead of assuming a window and no vision', async () => {
    catalog.saved.mockResolvedValue(undefined);
    catalog.fresh.mockReset();
    catalog.fresh.mockResolvedValue({ auto: null, models: [{ id: 'vision-model', vision: true, contextWindow: 200_000, maxOutput: 16_000 }] });
    const client = await modelClientForSession(session(), { get: () => undefined } as never);
    expect(catalog.fresh).toHaveBeenCalledOnce();
    expect(client.contextHints?.contextWindow).toBe(200_000);
    expect(client.acceptsImages).toBe(true);
  });

  it('runs the turn on what it has when that first fetch fails', async () => {
    catalog.saved.mockResolvedValue(undefined);
    catalog.fresh.mockReset();
    catalog.fresh.mockRejectedValue(new Error('timed out'));
    const client = await modelClientForSession(session(), { get: () => undefined } as never);
    expect(client).toBeDefined();
    expect(catalog.fresh).toHaveBeenCalledOnce();
  });

  it('fetches missing vision facts when an image needs them', async () => {
    catalog.saved.mockResolvedValue({ auto: null, models: [] });
    catalog.fresh.mockReset();
    catalog.fresh.mockResolvedValue({ auto: null, models: [{ id: 'vision-model', vision: true, contextWindow: 100_000 }] });
    const client = await modelClientForSession(session(["/tmp/shot.png"]), { get: () => undefined } as never);
    expect(catalog.fresh).toHaveBeenCalledOnce();
    expect(client.acceptsImages).toBe(true);
    expect(client.contextHints?.contextWindow).toBe(100_000);
  });

  it('refreshes an unknown selected model without requiring image attachments', async () => {
    catalog.saved.mockResolvedValue({ auto: null, models: [] });
    catalog.fresh.mockReset();
    catalog.fresh.mockResolvedValue({ auto: null, models: [{ id: 'vision-model', contextWindow: 32768 }] });
    const client = await modelClientForSession(session(), { get: () => undefined } as never);
    expect(catalog.fresh).toHaveBeenCalledOnce();
    expect(client.contextHints?.contextWindow).toBe(32768);
  });

  it('runs Auto under the facts the Gateway lists for auto, never a named model\'s', async () => {
    catalog.saved.mockResolvedValue({ auto: { contextWindow: 64_000, vision: true }, models: [{ id: 'other', contextWindow: 999_000 }] });
    const client = await modelClientForSession({ ...session(), model: null } as HarnessSession, { get: () => undefined } as never);
    expect(client.contextHints?.contextWindow).toBe(64_000);
    expect(client.acceptsImages).toBe(true);
  });

  it("tags the session's calls as the user's chat", async () => {
    catalog.saved.mockResolvedValue({ auto: null, models: [{ id: 'vision-model', contextWindow: 50_000 }] });
    const fetchImpl = vi.fn(async () => new Response('data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } }));
    vi.stubGlobal('fetch', fetchImpl);
    try {
      const client = await modelClientForSession(session(), { get: () => undefined } as never);
      await client.step({ system: 's', items: [{ type: 'text', role: 'user', text: 'hi' }], tools: [], onTextDelta: () => undefined });
      await client.forFeature!('subagent').step({ system: 's', items: [{ type: 'text', role: 'user', text: 'hi' }], tools: [], onTextDelta: () => undefined });
    } finally { vi.unstubAllGlobals(); }
    const headers = (index: number) => (fetchImpl.mock.calls[index] as unknown as [string, RequestInit])[1].headers as Record<string, string>;
    expect(headers(0)).toMatchObject({ 'x-tags': 'feature=chat', 'x-session-id': 's1' });
    expect(headers(1)).toMatchObject({ 'x-tags': 'feature=subagent', 'x-session-id': 's1' });
  });
});
