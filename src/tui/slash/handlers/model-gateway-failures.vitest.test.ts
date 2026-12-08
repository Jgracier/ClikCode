import { beforeEach, describe, expect, it, vi } from 'vitest';

const emitted: { panel: string; message?: string }[] = [];
const models = vi.fn();
const consent = vi.fn();
vi.mock('../../../harness/output.js', () => ({ emitHarnessOutput: (o: never) => { emitted.push(o); } }));
vi.mock('../../../session/route.js', () => ({ isGatewayService: () => true }));
vi.mock('../../../commands/ai/sessions.js', () => ({ chooseGatewayModel: async (word: string) => word, applyClikCodeAgentSessionPolicy: () => {}, assertRealModel: () => {} }));
vi.mock('../../../gateway/models.js', async (original) => ({
  ...(await original<object>()),
  gatewayModels: () => models(),
  gatewayUncensoredConsent: () => consent(),
}));
vi.mock('./shared.js', () => ({ saveSettings: vi.fn(async () => {}) }));

const { modelHandlers } = await import('./model.js');
const run = (word: string) => modelHandlers.model({ state: {}, session: { id: 's', route: 'gateway' }, words: ['--any', word] } as never);

describe('/model on the Gateway when it cannot reach the Gateway', () => {
  beforeEach(() => { emitted.length = 0; models.mockReset(); consent.mockReset(); });

  it('a model list that cannot be fetched is an error, not an empty list that skips the agreement check', async () => {
    models.mockRejectedValue(new Error('offline'));
    await expect(run('some-model')).rejects.toThrow(/Could not load the Gateway's models \(offline\)/);
  });

  it('an agreement that cannot be checked is not reported as not accepted', async () => {
    models.mockResolvedValue({ models: [{ id: 'wild', tags: ['uncensored'] }] });
    consent.mockRejectedValue(new Error('timeout'));
    await run('wild');
    expect(emitted.at(-1)?.message).toMatch(/Could not check the uncensored-model agreement \(timeout\)/);
    expect(emitted.at(-1)?.message).not.toMatch(/requires the uncensored-model agreement/);
  });

  it('an agreement that is really not accepted still says so', async () => {
    models.mockResolvedValue({ models: [{ id: 'wild', tags: ['uncensored'] }] });
    consent.mockResolvedValue({ accepted: false });
    await run('wild');
    expect(emitted.at(-1)?.message).toMatch(/requires the uncensored-model agreement/);
  });
});
