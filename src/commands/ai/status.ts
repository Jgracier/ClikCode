/** What ClikCode reports about itself: models, usage, gateway status. */

import { emitResult } from '../../cli/structured-output.js';
import { isJsonDefaultMode } from '../../cli/output-mode.js';
import { readState } from '../../session/state/read.js';
import { modelLabel } from '../../harness/model-label.js';
import { compactSetting } from '../../turn/compaction.js';
import { tunedModels } from '../../turn/context-tune.js';

export async function aiModelsList(): Promise<void> {
  const state = await readState({ transcripts: [] });
  emitResult({
    models: state.accounts.flatMap((account) => account.models.map((model) => ({
      accountId: account.id,
      account: account.label,
      provider: account.provider,
      model,
      // How ClikCode shows it beside the provider; `model` stays the real id.
      label: modelLabel(model, account.provider),
      status: account.status,
    }))),
  });
}

/** `clikcode usage`: what `/usage all` shows -- per provider, its accounts' allowances and totals, then
 * the last seven days -- not every recorded call. JSON: the per-provider totals (raw records and the
 * per-day rollups they are folded into) and the days. A latency average over every call is not shown:
 * a call's latency includes the time a turn waited on the user. */
export async function aiUsage(now: number = Date.now(), options: { by?: string; last?: string } = {}): Promise<void> {
  const state = await readState({ transcripts: [] });
  const [{ usageDays, usageReportAll, usagePeriodText }, { invocationRollups, invocationTokenCount }, { localHarnessForProvider }, { USAGE_PERIODS, usageByPeriod, tuneSaving }] = await Promise.all([
    import('../../tui/slash/usage-report.js'), import('../../session/state/invocations.js'), import('../../runtime/lazy-bridge.js'), import('../../session/usage-periods.js'),
  ]);
  const name = (provider: string): string => localHarnessForProvider(provider)?.displayName ?? provider;
  const by = options.by?.toLowerCase().replace(/ly$/, '').replace(/^dai$/, 'day') as (typeof USAGE_PERIODS)[number] | undefined;
  if (by !== undefined && !USAGE_PERIODS.includes(by)) throw new Error(`--by takes ${USAGE_PERIODS.join(', ')}`);
  const last = options.last !== undefined ? Number(options.last) : undefined;
  if (last !== undefined && !(Number.isInteger(last) && last > 0)) throw new Error('--last takes a whole number above 0');
  if (!isJsonDefaultMode()) {
    process.stdout.write(`${by ? usagePeriodText(state, by, { ...(last ? { last } : {}), providerName: name }) : usageReportAll(state, { accountId: null }, { now, providerName: name }).text}\n`);
    return;
  }
  if (by) {
    const rows = usageByPeriod(state, by);
    const keys = new Set([...new Set(rows.map((row) => row.period))].slice(0, last ?? 14));
    const kept = rows.filter((row) => keys.has(row.period));
    emitResult({ by, rows: kept, autoTune: tuneSaving(kept) });
    return;
  }
  type Totals = { provider: string; name: string; turns: number; maintenance: number; inputTokens: number; outputTokens: number; totalTokens: number; costUsd: number; unknownCostCalls: number };
  const providers = new Map<string, Totals>();
  const row = (provider: string): Totals => providers.get(provider) ?? providers.set(provider, { provider, name: name(provider), turns: 0, maintenance: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0, unknownCostCalls: 0 }).get(provider)!;
  for (const invocation of state.invocations) {
    const totals = row(invocation.provider);
    if (invocation.kind === 'maintenance') totals.maintenance += 1; else totals.turns += 1;
    totals.inputTokens += invocation.inputTokens ?? 0;
    totals.outputTokens += invocation.outputTokens ?? 0;
    totals.totalTokens += invocationTokenCount(invocation);
    if (invocation.costUsd === undefined) totals.unknownCostCalls += 1; else totals.costUsd += invocation.costUsd;
  }
  for (const rollup of invocationRollups(state)) {
    const totals = row(rollup.provider);
    totals.maintenance += rollup.maintenanceCalls ?? 0;
    totals.turns += rollup.calls - (rollup.maintenanceCalls ?? 0);
    totals.inputTokens += rollup.inputTokens;
    totals.outputTokens += rollup.outputTokens;
    totals.totalTokens += rollup.totalTokens ?? rollup.inputTokens + rollup.outputTokens;
    totals.unknownCostCalls += rollup.calls; // folded records keep no cost
  }
  const all = usageByPeriod(state, 'year');
  emitResult({ providers: [...providers.values()].sort((left, right) => left.name.localeCompare(right.name)), days: usageDays(state, now), autoTune: { ...tuneSaving(all), setting: compactSetting(state.globalSettings), models: tunedModels() } });
}
