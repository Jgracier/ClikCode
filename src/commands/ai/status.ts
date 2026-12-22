/** What ClikCode reports about itself: models, usage, gateway status. */

import { quiet } from '../../runtime/lifecycle-log.js';
import type Conf from 'conf';
import { getApiKeyForUrl, getApiUrl } from '../../gateway/credentials.js';
import { emitResult } from '../../cli/structured-output.js';
import { isJsonDefaultMode } from '../../cli/output-mode.js';
import { harnessCommand } from '../../session/state/paths.js';
import { readState } from '../../session/state/read.js';
import { CLIKCODE_USER_AGENT } from '../../version.js';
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

/** Reports the separate ClikDeploy OAuth/API-key gateway identity, never a BYO provider login. */
export async function aiGatewayStatus(config: Conf): Promise<void> {
  const apiUrl = getApiUrl(config);
  const connected = Boolean(getApiKeyForUrl(config, apiUrl));
  emitResult({
    route: 'gateway',
    connected,
    apiUrl,
    authentication: 'oauth-or-api-key',
    credentialBoundary: 'gateway-auth-only',
    // How to connect is only worth saying to someone who is not.
    ...(connected ? {} : {
      hint: `Run \`${harnessCommand()} gateway login\` to connect ClikDeploy Gateway, or use \`${harnessCommand()} accounts add\` for a provider login that stays local.`,
    }),
  });
}

/** The reason in a Gateway error body: OpenAI's `{ error: { message } }`, or
 * the platform's `{ error: "..." }`; else the status, or `missing` for a 404
 * from a Gateway older than the endpoint. */
function gatewayErrorReason(body: { error?: unknown } | undefined, status: number, missing: string): string {
  const error = body?.error;
  if (typeof error === 'string' && error) return error;
  if (error && typeof error === 'object' && typeof (error as { message?: unknown }).message === 'string') return (error as { message: string }).message;
  return status === 404 ? missing : `HTTP ${status}`;
}

/** What the signed-in account used through the Gateway, per model, and the
 * credit it is paid from (`GET /v1/usage` and `GET /v1/credits`). */
export async function aiGatewayUsage(config: Conf, options: { days?: string } = {}, fetchImpl: typeof fetch = fetch): Promise<void> {
  const apiUrl = getApiUrl(config);
  const apiKey = getApiKeyForUrl(config, apiUrl);
  if (!apiKey) throw new Error(`Not signed in to ClikDeploy Gateway. Run \`${harnessCommand()} gateway login\`.`);
  const days = options.days === undefined ? undefined : Number(options.days);
  if (days !== undefined && (!Number.isInteger(days) || days < 1 || days > 90)) throw new Error('--days must be a whole number from 1 to 90');
  const url = new URL('/v1/usage', apiUrl);
  if (days !== undefined) url.searchParams.set('days', String(days));
  const headers = { authorization: `Bearer ${apiKey}`, accept: 'application/json', 'user-agent': CLIKCODE_USER_AGENT };
  const [response, creditResponse] = await Promise.all([fetchImpl(url, { headers }), fetchImpl(new URL('/v1/credits', apiUrl), { headers })]);
  const body = await response.json().catch(quiet('commands/ai/status')) as { data?: unknown; error?: unknown } | undefined;
  if (!response.ok || !body?.data) {
    throw Object.assign(new Error(`ClikDeploy Gateway usage: ${gatewayErrorReason(body, response.status, 'this Gateway does not report usage yet')}`), { statusCode: response.status });
  }
  const credit = await creditResponse.json().catch(quiet('commands/ai/status')) as { data?: unknown } | undefined;
  emitResult({ apiUrl, ...(body.data as Record<string, unknown>), ...(creditResponse.ok && credit?.data ? { credit: credit.data } : {}) });
}

/** Buy AI credit for the signed-in account: the Gateway returns a Stripe
 * Checkout page, opened here when there is a display to open it on. Paying it
 * adds the credit and saves the card for later top-ups. */
export async function aiGatewayCredit(
  config: Conf,
  options: { amount?: string; autoTopup?: string } = {},
  deps: { fetchImpl?: typeof fetch; open?: (url: string, environment: NodeJS.ProcessEnv) => Promise<boolean>; environment?: NodeJS.ProcessEnv } = {},
): Promise<void> {
  const apiUrl = getApiUrl(config);
  const apiKey = getApiKeyForUrl(config, apiUrl);
  if (!apiKey) throw new Error(`Not signed in to ClikDeploy Gateway. Run \`${harnessCommand()} gateway login\`.`);
  if (options.autoTopup !== undefined) {
    await setAutoTopUp(apiUrl, apiKey, options.autoTopup, deps.fetchImpl ?? fetch);
    return;
  }
  const amountUsd = options.amount === undefined ? undefined : Number(options.amount);
  if (amountUsd !== undefined && (!Number.isInteger(amountUsd) || amountUsd < 5 || amountUsd > 500)) {
    throw new Error('--amount must be a whole number of dollars from 5 to 500');
  }
  const response = await (deps.fetchImpl ?? fetch)(new URL('/v1/credits/checkout', apiUrl), {
    method: 'POST',
    headers: { authorization: `Bearer ${apiKey}`, accept: 'application/json', 'content-type': 'application/json', 'user-agent': CLIKCODE_USER_AGENT },
    body: JSON.stringify(amountUsd === undefined ? {} : { amountUsd }),
  });
  const body = await response.json().catch(quiet('commands/ai/status')) as { data?: { url?: unknown; amountCents?: unknown }; error?: unknown } | undefined;
  const url = typeof body?.data?.url === 'string' ? body.data.url : undefined;
  if (!response.ok || !url) {
    throw Object.assign(new Error(`ClikDeploy Gateway credit: ${gatewayErrorReason(body, response.status, 'this Gateway does not sell credit yet')}`), { statusCode: response.status });
  }
  const { signInReach, openLoginUrl } = await import('../../gateway/login/url.js');
  const environment = deps.environment ?? process.env;
  // What really happened: a browser opener that failed is not reported as opened.
  const opened = signInReach(environment).opensBrowserHere && await (deps.open ?? openLoginUrl)(url, environment);
  emitResult({ apiUrl, checkoutUrl: url, amountCents: body?.data?.amountCents ?? null, opened });
}

/** Turn automatic top-up on or off: the saved card is charged for more credit
 * when it runs low. The same switch as the billing settings page. */
async function setAutoTopUp(apiUrl: string, apiKey: string, value: string, fetchImpl: typeof fetch): Promise<void> {
  const word = value.trim().toLowerCase();
  if (word !== 'on' && word !== 'off') throw new Error('--auto-topup must be on or off');
  const response = await fetchImpl(new URL('/v1/credits', apiUrl), {
    method: 'PATCH',
    headers: { authorization: `Bearer ${apiKey}`, accept: 'application/json', 'content-type': 'application/json', 'user-agent': CLIKCODE_USER_AGENT },
    body: JSON.stringify({ autoTopUpEnabled: word === 'on' }),
  });
  const body = await response.json().catch(quiet('commands/ai/status')) as { data?: { autoTopUpEnabled?: unknown }; error?: unknown } | undefined;
  if (!response.ok || typeof body?.data?.autoTopUpEnabled !== 'boolean') {
    throw Object.assign(new Error(`ClikDeploy Gateway auto top-up: ${gatewayErrorReason(body, response.status, 'this Gateway does not offer automatic top-up yet')}`), { statusCode: response.status });
  }
  emitResult({ apiUrl, autoTopUpEnabled: body.data.autoTopUpEnabled });
}

/** The models ClikDeploy Gateway offers the signed-in account, cheapest access
 * first -- what `/model` and `sessions set --model` choose from. */
export async function aiGatewayModels(config: Conf): Promise<void> {
  const { gatewayModels, gatewayPriceLabel } = await import('../../gateway/models.js');
  const { models } = await gatewayModels({ config, fresh: true });
  emitResult({
    // The model, its price and what it can do: which provider serves it is the Gateway's decision.
    models: models.map((model) => ({
      id: model.id,
      ...(model.access ? { access: model.access } : {}),
      ...(model.tags?.length ? { tags: model.tags } : {}),
      ...(model.price ? { price: gatewayPriceLabel(model.price), priceUsdPerMTok: model.price } : {}),
      ...(model.contextWindow ? { contextWindow: model.contextWindow } : {}),
      ...(model.maxOutput ? { maxOutput: model.maxOutput } : {}),
      ...(model.vision ? { vision: true } : {}),
      ...(model.reasoning ? { reasoning: true } : {}),
      ...(model.tokensPerSecond ? { tokensPerSecond: model.tokensPerSecond } : {}),
      // Super admin only: every funded source that can serve it, in the Gateway's own order, so a
      // provider can be chosen after the model. Absent for everyone else, as the Gateway sends it.
      ...(model.sources?.length ? { sources: model.sources } : {}),
      // One of your own models, on ClikDeploy compute: how it is (running, starting, asleep), and whether it takes tools.
      ...(model.own ? { own: model.own } : {}),
    })),
  });
}
