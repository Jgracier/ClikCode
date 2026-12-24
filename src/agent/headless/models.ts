/** Helper models come from the initiating harness's account catalog. Never
 * invent a model id or cross into another provider's quota. */
import type { AiHarnessAccount, AiLocalHarnessDefinition, ModelCatalogResult } from '../../harness/definition.js';
import type { HarnessState } from '../../session/model.js';
import { nativeModelCatalog } from '../../harness/accounts/model-catalog.js';
import { accountRefusesModel } from '../../harness/accounts/model-refusals.js';
import { accountCanTakeTurn } from '../../harness/accounts/usage-reading.js';
import { quotaScopeForModel } from '../../harness/accounts/quota-scope.js';
import { freePlanModels, planIsFree } from '../../harness/accounts/free-plan.js';
import { localHarnessForCommand } from '../../runtime/lazy-bridge.js';
import { agentRoute } from './route.js';

/** Free models first, then published input + output prices with equal token weighting.
 * Unpriced models use vendor tier hints; unknown tiers retain vendor order.
 * Explicitly unsupported capabilities are excluded; absent metadata remains unknown. */
export function budgetModels(harness: AiLocalHarnessDefinition, account: AiHarnessAccount, catalog: ModelCatalogResult, now = Date.now(), purpose?: 'vision' | 'tools'): string[] {
  const free = freePlanModels(harness, account, catalog);
  const rank = (id: string): number => {
    if (free.has(id)) return 0;
    const label = `${id} ${catalog.labels?.[id] ?? ''}`;
    if (/\b(nano|mini|haiku|luna|lite|small|flash)\b/i.test(label)) return 1;
    if (/\b(terra|sonnet|fast|medium)\b/i.test(label)) return 2;
    if (/\b(opus|astra|pro|ultra|max|large)\b/i.test(label)) return 4;
    return 3;
  };
  return [...new Set(catalog.models)].filter(id => id.trim() && !(purpose === 'vision' && catalog.modelInfo?.[id]?.images === false)
    && !(purpose === 'tools' && catalog.modelInfo?.[id]?.tools === false) && !accountRefusesModel(account, id, now)
    && (!planIsFree(account.plan) || !free.size || free.has(id))
    && accountCanTakeTurn(account, now, quotaScopeForModel(account, id)))
    .sort((a, b) => {
      if (free.has(a) !== free.has(b)) return free.has(a) ? -1 : 1;
      const ac = catalog.modelInfo?.[a]?.cost, bc = catalog.modelInfo?.[b]?.cost;
      if (!free.has(a)) {
        if (!!ac !== !!bc) return ac ? -1 : 1;
        if (ac && bc) return ac.input + ac.output - bc.input - bc.output || rank(a) - rank(b);
      }
      return rank(a) - rank(b);
    });
}

export async function helperRoutes(state: Pick<HarnessState, 'sessions' | 'accounts'>, options: { sessionId?: string; accountId?: string; attempted?: ReadonlyMap<string, number>; model?: string; count?: number; purpose?: 'vision' | 'tools' } = {}) {
  const first = agentRoute(state, { sessionId: options.sessionId, ...(options.accountId ? { accountId: options.accountId } : {}), attempted: options.attempted, model: '' });
  if ('error' in first) throw new Error(first.error);
  const harness = localHarnessForCommand(first.harness);
  if (!harness) throw new Error(`No harness definition for ${first.harness}.`);
  const catalog = await nativeModelCatalog(harness, first.account);
  const models = budgetModels(harness, first.account, catalog, Date.now(), options.purpose);
  if (options.model) {
    // A model named by the id an offered alias resolves to (claude-sonnet-5-6 for `sonnet`) is that alias's model: offered,
    // and run by its exact id.
    const offered = models.includes(options.model) || models.some(alias => catalog.aliases?.[alias] === options.model);
    if (!offered) throw new Error(`The ${first.harness} account does not offer the helper model ${options.model}.`);
    models.splice(0, models.length, options.model);
  }
  const count = options.count ?? 1;
  if (models.length < count) throw new Error(`${first.harness} offers ${models.length} usable models; this helper needs ${count} distinct models.`);
  return models.slice(0, count).map(model => ({ ...first, model }));
}
