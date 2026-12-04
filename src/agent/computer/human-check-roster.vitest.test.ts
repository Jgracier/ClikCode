import { expect, it, vi } from 'vitest';
import type { ModelClient } from '../model-client.js';
const { roster } = vi.hoisted(() => ({ roster: vi.fn() }));
vi.mock('./captcha-subscription.js', () => ({ subscriptionVoters: roster }));
import { subscriptionAsks } from './human-check-hands.js';
it('resolves the native roster once per solve while a grid asks concurrently', async () => {
  roster.mockResolvedValue(['a', 'b'].map(name => ({ name, client: { step: async () => ({ text: 'yes' }) } as unknown as ModelClient })));
  const asks = subscriptionAsks();
  const question = { image: { mimeType: 'image/png', data: 'eA==' }, instruction: 'blue squares', target: 'blue', size: 3 };
  expect(await Promise.all(Array.from({ length: 9 }, () => asks.tile(question)))).toEqual(Array(9).fill(true));
  expect(roster).toHaveBeenCalledTimes(1);
  await subscriptionAsks().tile(question);
  expect(roster).toHaveBeenCalledTimes(2);
});
