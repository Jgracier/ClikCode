/** Signing in to Hugging Face from ClikCode: offered until it is done, and finished when ClikDeploy has the connection. */
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../platform/gateway-connection.js', () => ({ gatewayConnection: () => ({ baseUrl: 'https://gateway.test', apiKey: 'key' }) }));
vi.mock('conf', () => ({ default: class { get(): undefined { return undefined; } } }));

const { signInToModelSource } = await import('./model-source-sign-in.js');
const { offeredModelSourceSignIn } = await import('./private-models.js');

const source = (connected: boolean) => ({ id: 'huggingface', displayName: 'Hugging Face', connected, signIn: { connectorId: 'huggingface-hub' } });
const respond = (data: unknown) => new Response(JSON.stringify({ data }), { headers: { 'content-type': 'application/json' } });
const SIGN_IN = { sourceId: 'huggingface', connectorId: 'huggingface-hub', name: 'Hugging Face' };
afterEach(() => { vi.unstubAllGlobals(); });

describe('the Hugging Face sign-in', () => {
  it('is offered only while the account is not connected', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => respond([{ id: 'ollama', displayName: 'Ollama', connected: false, signIn: null }, source(false)])));
    expect(await offeredModelSourceSignIn()).toEqual(SIGN_IN);
    vi.stubGlobal('fetch', vi.fn(async () => respond([source(true)])));
    expect(await offeredModelSourceSignIn()).toBeUndefined();
  });

  it('shows the link and ends once ClikDeploy has the connection', async () => {
    let polls = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => (url.includes('/oauth/start')
      ? respond({ authorizationUrl: 'https://huggingface.co/oauth/authorize?state=s' }) : respond([source(++polls >= 2)]))));
    const show = vi.fn();
    const stop = vi.fn();
    await signInToModelSource(SIGN_IN, { signInScreen: () => ({ signal: new AbortController().signal, show, stop }) as never, activity: () => undefined }, async () => undefined);
    expect(show).toHaveBeenCalledWith({ url: 'https://huggingface.co/oauth/authorize?state=s' });
    expect(polls).toBe(2);
    expect(stop).toHaveBeenCalled();
  });

  it('stops when the user cancels', async () => {
    const cancel = new AbortController();
    vi.stubGlobal('fetch', vi.fn(async () => respond({ authorizationUrl: 'https://huggingface.co/x' })));
    await expect(signInToModelSource(SIGN_IN, { signInScreen: () => ({ signal: cancel.signal, show: () => cancel.abort(), stop: () => undefined }) as never, activity: () => undefined }))
      .rejects.toThrow();
  });
});
