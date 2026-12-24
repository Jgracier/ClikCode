import { expect, it, vi } from 'vitest';
import type { AiHarnessAccount, AiLocalHarnessDefinition } from '../../harness/definition.js';
import type { HarnessState } from '../../session/model.js';
import { budgetModels, helperRoutes } from './models.js';
const { catalog } = vi.hoisted(() => ({ catalog: vi.fn() }));
vi.mock('../../harness/accounts/model-catalog.js', () => ({ nativeModelCatalog: catalog }));
const account = { id: 'one', provider: 'google', label: 'one', credentialRef: 'one', status: 'ready', authKind: 'vendor-cli', models: [], nativeProfile: { env: 'HOME', path: '/unused' } } as AiHarnessAccount;
const harness = { command: 'gemini' } as AiLocalHarnessDefinition;
it('uses discovered models, free metadata, and tier labels across providers', () => {
  expect(budgetModels(harness, account, { models: ['future-pro', 'future', 'other/opaque', 'future-flash'], free: ['other/opaque'], labels: { future: 'Small model' } })).toEqual(['other/opaque', 'future', 'future-flash', 'future-pro']);
});
it('keeps vendor order when cost is unknown and never invents a model', () => {
  expect(budgetModels(harness, account, { models: ['opaque-2', 'opaque-1', 'opaque-2', ''] })).toEqual(['opaque-2', 'opaque-1']);
});
it('uses published prices before tier-name hints and excludes incapable models', () => {
  const catalog = { models: ['named-mini', 'opaque-cheap', 'opaque-expensive', 'text-only'], modelInfo: {
    'opaque-cheap': { images: true, tools: true, cost: { input: 0.1, output: 0.2 } },
    'opaque-expensive': { images: true, tools: true, cost: { input: 10, output: 20 } },
    'text-only': { images: false, tools: false, cost: { input: 0, output: 0 } },
  } };
  expect(budgetModels(harness, account, catalog, Date.now(), 'vision')).toEqual(['opaque-cheap', 'opaque-expensive', 'named-mini']);
  expect(budgetModels(harness, account, catalog, Date.now(), 'tools')).not.toContain('text-only');
});
it('excludes models the account refused and those outside its free plan', () => {
  expect(budgetModels(harness, { ...account, refusedModels: { small: new Date().toISOString() }, plan: { name: 'Free', models: ['small', 'opaque'] } }, { models: ['small', 'opaque', 'pro'] })).toEqual(['opaque']);
});
it('selects the initiating Gemini account rather than a newer Claude chat', async () => {
  catalog.mockResolvedValue({ models: ['future-pro', 'future-flash', 'future-lite'] });
  const state = { accounts: [account], sessions: [
    { id: 'source', route: 'local', nativeHarness: 'gemini', accountId: 'one', updatedAt: 'a', model: 'future-pro' },
    { id: 'newer', route: 'local', nativeHarness: 'claude', accountId: 'other', updatedAt: 'z' },
  ] } as unknown as HarnessState;
  expect((await helperRoutes(state, { sessionId: 'source', count: 2 })).map(r => [r.harness, r.model, r.account.id])).toEqual([['gemini', 'future-flash', 'one'], ['gemini', 'future-lite', 'one']]);
  await expect(helperRoutes(state, { sessionId: 'source', model: 'invented' })).rejects.toThrow(/does not offer/);
  catalog.mockResolvedValue({ models: ['only'] });
  await expect(helperRoutes(state, { sessionId: 'source', count: 2 })).rejects.toThrow(/2 distinct/);
});
it('takes a model by the id an offered alias resolves to, and runs that exact id', async () => {
  catalog.mockResolvedValue({ models: ['sonnet', 'opus'], aliases: { sonnet: 'claude-sonnet-5-6', opus: 'claude-opus-5-6' } });
  const state = { accounts: [account], sessions: [{ id: 'source', route: 'local', nativeHarness: 'gemini', accountId: 'one', updatedAt: 'a' }] } as unknown as HarnessState;
  expect((await helperRoutes(state, { sessionId: 'source', model: 'claude-sonnet-5-6' }))[0]!.model).toBe('claude-sonnet-5-6');
  await expect(helperRoutes(state, { sessionId: 'source', model: 'claude-sonnet-5-5' })).rejects.toThrow(/does not offer/);
});
