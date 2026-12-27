import { describe, expect, it, vi } from 'vitest';

vi.mock('../../../platform/gateway-connection.js', () => ({ gatewayConnection: () => ({ baseUrl: 'https://gw.test', apiKey: 'k' }) }));
const { idleWords, ownModelIdleMinutes, ownModelStatus, setOwnModelIdleMinutes } = await import('./own-models.js');

const answer = (status: number, body: unknown) => vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }));

describe("the user's own models on the Gateway", () => {
  it('starts one now, and says whether it was already up', async () => {
    const fetchImpl = answer(200, { data: { model: 'Qwen/Qwen3-8B', state: 'starting' } });
    expect(await ownModelStatus('Qwen/Qwen3-8B', { config: {} as never, fetchImpl })).toEqual({ state: 'starting' });
    const [url, init] = fetchImpl.mock.calls[0]! as unknown as [string, RequestInit];
    expect(url).toBe('https://gw.test/v1/models/wake');
    expect(JSON.parse(String(init.body))).toEqual({ model: 'Qwen/Qwen3-8B' });
    await expect(ownModelStatus('x', { config: {} as never, fetchImpl: answer(404, { error: { message: 'x is not one of your models' } }) })).rejects.toThrow('not one of your models');
  });

  it('reads how a start is going: still finding a server, or loading with what is left of the usual start', async () => {
    const finding = answer(200, { data: { model: 'Qwen/Qwen3-8B', state: 'starting', start: { phase: 'finding-server' } } });
    expect(await ownModelStatus('private-deployment:d1', { config: {} as never, fetchImpl: finding })).toEqual({ state: 'starting', start: { phase: 'finding-server' } });
    const loading = answer(200, { data: { state: 'starting', start: { phase: 'starting-model', elapsedS: 90, expectedS: 480, remainingS: 390 } } });
    expect(await ownModelStatus('m', { config: {} as never, fetchImpl: loading })).toEqual({ state: 'starting', start: { phase: 'starting-model', elapsedS: 90, expectedS: 480, remainingS: 390 } });
    const downloading = answer(200, { data: { state: 'starting', start: { phase: 'starting-model', elapsedS: 90, step: 'downloading', downloadedBytes: 42e9, downloadBytes: 155e9 } } });
    expect((await ownModelStatus('m', { config: {} as never, fetchImpl: downloading })).start).toEqual({ phase: 'starting-model', elapsedS: 90, step: 'downloading', downloadedBytes: 42e9, downloadBytes: 155e9 });
    const failed = answer(200, { data: { state: 'failed', detail: 'Failed to start: 5 starts in a row never became ready.' } });
    expect(await ownModelStatus('m', { config: {} as never, fetchImpl: failed })).toEqual({ state: 'failed', detail: 'Failed to start: 5 starts in a row never became ready.' });
    // Nothing is made up: a Gateway that predates this, a running model, or a malformed reading gives no start.
    expect(await ownModelStatus('m', { config: {} as never, fetchImpl: answer(200, { data: { state: 'starting' } }) })).toEqual({ state: 'starting' });
    expect(await ownModelStatus('m', { config: {} as never, fetchImpl: answer(200, { data: { state: 'running', start: { phase: 'finding-server' } } }) })).toEqual({ state: 'running' });
    expect(await ownModelStatus('m', { config: {} as never, fetchImpl: answer(200, { data: { state: 'starting', start: { phase: 'starting-model' } } }) })).toEqual({ state: 'starting' });
  });

  it('reads and changes how long they may sit idle (0 = never)', async () => {
    expect(await ownModelIdleMinutes({ config: {} as never, fetchImpl: answer(200, { data: { model_idle_minutes: 5 } }) })).toBe(5);
    const patch = answer(200, { data: { model_idle_minutes: 0 } });
    expect(await setOwnModelIdleMinutes(0, { config: {} as never, fetchImpl: patch })).toBe(0);
    expect(JSON.parse(String((patch.mock.calls[0]! as unknown as [string, RequestInit])[1].body))).toEqual({ model_idle_minutes: 0 });
    expect([idleWords(5), idleWords(60), idleWords(0)]).toEqual(['5 min', '1 hr', 'never']);
  });
});
