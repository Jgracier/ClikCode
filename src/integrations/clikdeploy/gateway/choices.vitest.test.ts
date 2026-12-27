import { describe, expect, it, vi } from 'vitest';
import type Conf from 'conf';

vi.mock('../../../platform/gateway-connection.js', () => ({ gatewayConnection: () => ({ baseUrl: 'https://clikdeploy.test/api/gateway', apiKey: 'key-1' }) }));
import { readChoices, saveChoice } from './choices.js';

const slots = [{ slot: 'speech', label: 'Spoken voice', choice: { source: 'default', selected: { model: 'aura-2-thalia-en', name: 'Aura 2 Thalia', price: '$30.00 per 1M characters' } }, options: [{ model: 'aura-2-thalia-en', name: 'Aura 2 Thalia' }] }];
const reply = (status: number, body: unknown) => vi.fn(async () => new Response(JSON.stringify(body), { status }));

describe('the account\'s choices from a terminal', () => {
  it('reads them from the platform\'s one route with the account key, and keeps nothing', async () => {
    const fetchImpl = reply(200, { slots });
    expect(await readChoices({ config: {} as Conf, fetchImpl })).toEqual(slots);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://clikdeploy.test/api/user/ai-choices');
    expect((init.headers as Record<string, string>).authorization).toBe('Bearer key-1');
  });
  it('saves one pick (or the default) and says why when the Gateway refuses it', async () => {
    const ok = reply(200, { slots });
    await saveChoice({ config: {} as Conf, fetchImpl: ok }, 'speech', 'aura-2-thalia-en');
    expect(JSON.parse((ok.mock.calls[0] as unknown as [string, RequestInit])[1].body as string)).toEqual({ slot: 'speech', model: 'aura-2-thalia-en' });
    await expect(saveChoice({ config: {} as Conf, fetchImpl: reply(422, { error: 'gone is not offered for this choice right now.' }) }, 'speech', 'gone')).rejects.toThrow('not offered');
  });
});
