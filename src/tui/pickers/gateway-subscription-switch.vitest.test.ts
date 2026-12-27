import { beforeEach, describe, expect, it, vi } from 'vitest';

let on = false;
const emitted: { message?: string }[] = [];
const picks: unknown[] = [];
const modelsCalls = vi.fn();
vi.mock('conf', () => ({ default: class { } }));
vi.mock('../../integrations/clikdeploy/gateway/subscriptions.js', () => ({ gatewaySubscriptionsOn: () => on, setGatewaySubscriptions: (_c: unknown, v: boolean) => { on = v; } }));
vi.mock('../../harness/output.js', () => ({ emitHarnessOutput: (o: never) => { emitted.push(o); } }));
vi.mock('../slow-wait.js', () => ({ withSlowWait: async (_w: unknown, _l: string, run: () => Promise<unknown>) => run() }));
vi.mock('./choose.js', () => ({ chooseOption: async () => picks.shift() }));
vi.mock('../../gateway/models.js', async (original) => ({
  ...(await original<object>()),
  savedGatewayModels: async () => ({ auto: null, models: [{ id: 'gpt' }], subscriptions: false }),
  gatewayModels: (...args: unknown[]) => modelsCalls(...args),
  gatewayAgents: async () => [],
}));

const { gatewayModelPicker } = await import('./model.js');

describe('the Gateway picker\'s subscription switch', () => {
  beforeEach(() => { on = false; emitted.length = 0; picks.length = 0; modelsCalls.mockReset(); });

  it('goes back to what it was, with a message, when the list in the new position cannot be fetched', async () => {
    modelsCalls.mockImplementation(async (opts?: { fresh?: boolean; config?: unknown }) => {
      if (opts?.config) throw new Error('offline');
      return { auto: null, models: [{ id: 'gpt' }], subscriptions: false };
    });
    picks.push({ kind: 'subscriptions' }, undefined);
    await gatewayModelPicker({} as never, 's', null);
    expect(on).toBe(false);
    expect(emitted.at(-1)?.message).toMatch(/Could not switch the subscription models \(offline\)/);
  });

  it('stays flipped when the list arrives', async () => {
    modelsCalls.mockResolvedValue({ auto: null, models: [{ id: 'gpt' }], subscriptions: true });
    picks.push({ kind: 'subscriptions' }, undefined);
    await gatewayModelPicker({} as never, 's', null);
    expect(on).toBe(true);
    expect(emitted).toEqual([]);
  });
});
