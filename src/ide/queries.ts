/** The editor's screens as data (IDE protocol revision 2).
 *
 * The terminal draws its pickers as text; an editor draws its own widgets --
 * a provider·model menu in the composer, a history list, an account menu --
 * and needs the same facts as records. Every answer here is read from the
 * sources the terminal's pickers read (tui/pickers/*), in their order and
 * with their rules, so the two surfaces show the same thing. Choosing goes
 * the other way through `choose` in bridge.ts, onto the same commands the
 * pickers end in.
 */
import { parseRoles, ROLE_IDS } from '../session/roles.js';
import { quiet } from '../runtime/lifecycle-log.js';
import { sendModeOf } from '../turn/send-mode.js';
import { turnFacts } from '../session/conversation-state.js';
import type Conf from 'conf';
import { getApiKeyForUrl, getApiUrl } from '../gateway/credentials.js';
import { savedGatewayModels, gatewayModels, gatewayModelDetail, gatewayModelLabel, gatewayMakerName, gatewayModelsByMaker } from '../gateway/models.js';
import { gatewayAgents } from '../gateway/agents.js';
import { accountUsageReading } from '../harness/accounts/account-usage.js';
import { NATIVE_USAGE_PROBES } from '../harness/accounts/usage-probes.js';
import { nativeModelCatalogForPicker } from '../harness/accounts/model-catalog.js';
import { freePlanModels } from '../harness/accounts/free-plan.js';
import type { AiHarnessAccount, AiLocalHarnessDefinition } from '../harness/definition.js';
import {
  allLocalHarnesses, harnessCanRunTurns, harnessSupportsModelSelection,
  localHarnessForCommand, localHarnessForProvider,
} from '../runtime/lazy-bridge.js';
import { localModelLabel } from '../local-models/catalog.js';
import type { HarnessSession, HarnessState } from '../session/model.js';
import { GATEWAY_LABEL, isClikCodeAgent, isGatewayService } from '../session/route.js';
import { isClikCodeNotice } from '../session/clikcode-notice.js';
import { conversationPreview, transcriptWasLoaded } from '../session/list-facts.js';
import { titleFromFirstMessage } from '../session/title.js';
import { compareProviders, isBlankConversation, sessionPermissionModes } from '../session/options.js';
import { accountRow, accountUsage, effortChoices, GATEWAY_ID, harnessCanAddAccount, providerRows, usageWindows } from '../session/picker-rows.js';
import { livePendingTurns, liveWorkers } from '../session/liveness.js';
import { conversationRows } from '../session/conversation-rows.js';
import { sessionTranscriptMessages } from '../turn/checkpoint.js';
import { textTranscript } from '../turn/turn-activities.js';
import { modelRow } from '../tui/pickers/model.js';
import { planModeOnChat } from '../agent/plan-mode-setting.js';
import { CLIKCODE_USER_AGENT } from '../version.js';
import type {
  IdeAccount, IdeAccounts, IdeChatSettings, IdeConversation, IdeGateway, IdeModel, IdeModels,
} from './protocol.js';

/** How long the editor's model menu waits for a harness to list its models. */
const IDE_MODEL_DISCOVERY_WAIT_MS = 45_000;

function harnessOf(session: HarnessSession | undefined): AiLocalHarnessDefinition | undefined {
  if (!session || isClikCodeAgent(session)) return undefined;
  return session.nativeHarness ? localHarnessForCommand(session.nativeHarness)
    : session.provider ? localHarnessForProvider(session.provider) : undefined;
}

/** The account a model list is read with: the chat's own on that provider,
 * else the first ready one there. */
function accountFor(state: HarnessState, session: HarnessSession | undefined, harness: AiLocalHarnessDefinition): AiHarnessAccount | undefined {
  const own = session?.accountId ? state.accounts.find((item) => item.id === session.accountId) : undefined;
  if (own && own.provider === harness.provider) return own;
  return state.accounts.find((item) => item.provider === harness.provider && item.status === 'ready');
}

/** Every provider the terminal's /provider lists, in its order. */
export const providerList = providerRows;

/** A provider's models, as its /model picker lists them. */
export async function modelList(config: Conf, state: HarnessState, session: HarnessSession | undefined, provider: string): Promise<IdeModels> {
  if (provider === GATEWAY_ID) {
    // The roster is private to the key's account and never cached: asked beside the models, and a
    // roster that cannot be read still leaves the models choosable (as the terminal's picker).
    // A chat on a model on this computer has no use for them: an agent runs on a Gateway chat.
    const onThisComputer = session?.route === 'clikcode-local';
    const roster = onThisComputer ? Promise.resolve({ agents: [], agentsError: undefined }) : gatewayAgents({ config }).then(
      (agents) => ({ agents, agentsError: undefined }),
      (error: unknown) => ({ agents: [], agentsError: error instanceof Error ? error.message : String(error) }),
    );
    // Asked afresh on every open (the Gateway re-ranks each minute: which models it can serve, and from
    // which tier, move as subscriptions and balances do); the saved list stands in only when it cannot answer.
    const list = await gatewayModels({ config }).catch(async (error: unknown) => {
      const saved = await savedGatewayModels({ config });
      if (saved) return saved;
      // Signed out or offline, a chat on this computer's own model still has its Hosted AI row: no error to show.
      if (onThisComputer) return undefined;
      throw error;
    });
    if (!list) return { provider, custom: false, models: [], onThisComputer: localModelLabel(session?.model) ?? session?.model ?? 'a model on this computer' };
    const { agents, agentsError } = await roster;
    const current = session && isGatewayService(session) ? session.model ?? undefined : undefined;
    const currentAgent = session?.route === 'gateway' ? session.gatewayAgentId : undefined;
    return {
      provider, custom: false,
      ...(onThisComputer ? { onThisComputer: localModelLabel(session?.model) ?? session?.model ?? 'a model on this computer' } : {}),
      agents: agents.map((agent) => ({ id: agent.id, name: agent.name, detail: `Runs on ClikDeploy${agent.description ? ` · ${agent.description}` : ''}`, current: agent.id === currentAgent })),
      ...(agentsError ? { agentsError } : {}),
      models: [
        { id: 'auto', label: 'Auto', detail: 'the Gateway chooses', current: session?.route === 'gateway' && !current },
        ...gatewayModelsByMaker(list.models).map((model) => ({ id: model.id, group: gatewayMakerName(model), label: gatewayModelLabel(model), ...(gatewayModelDetail(model) ? { detail: gatewayModelDetail(model) } : {}), current: model.id === current })),
      ],
    };
  }
  const harness = localHarnessForCommand(provider);
  if (!harness) throw new Error(`unknown provider "${provider}"`);
  if (!harnessSupportsModelSelection(harness)) return { provider, models: [], custom: false, error: `${harness.displayName} does not publish a model selector.` };
  const onIt = session?.route === 'local' && session.nativeHarness === harness.command ? session : undefined;
  // The terminal's picker gives discovery 3 s and redraws when it lands; the
  // editor's menu shows a spinner and draws once, so it waits for the list.
  const account = accountFor(state, session, harness);
  const catalog = await nativeModelCatalogForPicker(harness, account, IDE_MODEL_DISCOVERY_WAIT_MS);
  const free = freePlanModels(harness, account, catalog);
  const effective = onIt?.model ?? catalog.configured ?? undefined;
  const models: IdeModel[] = [...catalog.models]
    .sort((left, right) => (left === effective ? -1 : right === effective ? 1 : left.localeCompare(right)))
    .map((model) => {
      // No "current" in the words: the menu's checkmark says which it is.
      const row = modelRow(harness, catalog, model, undefined, false, free);
      const detail = row.detail?.replace(/^·\s*/, '').trim();
      return { id: model, label: row.label, ...(detail ? { detail } : {}), current: Boolean(onIt) && model === effective };
    });
  return { provider, models, custom: true };
}

/** The conversations /resume lists: one row per conversation (its latest
 * chat), in the terminal board's sections and order (conversationRows). */
export async function conversationList(state: HarnessState, currentId: string | undefined): Promise<IdeConversation[]> {
  const sessions = state.sessions
    .filter((session) => session.status !== 'archived' || session.id === currentId)
    .filter((session) => session.id === currentId || !isBlankConversation(session));
  const workers = await liveWorkers();
  const pending = await livePendingTurns(sessions, workers.isLive, workers.background, workers.runningTurn);
  return conversationRows(sessions, { workerIsLive: workers.isLive, livenessKnown: workers.known, isOpen: workers.isOpen, runningTurn: workers.runningTurn, background: workers.background, awaitingYou: workers.awaitingYou, pending, ...(currentId ? { currentId } : {}) }).map((row): IdeConversation => {
    const latest = row.latest;
    const opened = transcriptWasLoaded(latest) || latest.messages !== undefined || latest.pendingTurn !== undefined;
    const messages = opened ? textTranscript(sessionTranscriptMessages(latest)) : [];
    // The last thing the user asked. While a turn runs that is its request, which joins the messages (and the row) only when it ends.
    const running = row.pending?.automatic || isClikCodeNotice(row.pending?.prompt ?? '') ? '' : (row.pending?.prompt ?? '').replace(/\s+/g, ' ').trim();
    const last = running || conversationPreview(latest, 140);
    // The name, or the same title the session itself would take from its first message (session/title.ts): short and on a word boundary.
    // The preview is the last thing asked, not a name, so it is only a fallback for a chat with no user message at all.
    const titled = latest.name?.replace(/\s+\(from [^)]+\)$/i, '').trim()
      || titleFromFirstMessage(opened ? messages.find((message) => message.role === 'user')?.content ?? '' : latest.listPreview ?? '')
      || 'Untitled chat';
    const harness = latest.nativeHarness ? localHarnessForCommand(latest.nativeHarness) : undefined;
    return {
      id: latest.id,
      title: titled,
      workspace: latest.workspace,
      ...(latest.route === 'gateway' || latest.route === 'clikcode-local' ? { provider: GATEWAY_LABEL } : harness ? { provider: harness.displayName } : {}),
      updatedAt: latest.updatedAt,
      messages: opened ? messages.length : (latest.listMessageCount ?? 0),
      ...(last ? { preview: last.slice(0, 140) } : {}),
      // Only a live generating turn is `working` (animated). An idle worker
      // still marks the row, but Active vs Past is by recency, not liveness.
      ...(row.activity ? { activity: row.activity } : {}),
      ...(row.activity === 'working' && row.pending ? { turn: turnFacts(row.pending) } : {}),
      ...(row.needsYou ? { needsYou: true } : {}),
      ...(row.liveness ? { liveness: row.liveness } : {}),
      ...(latest.resumeAt ? { resumeAt: latest.resumeAt.at } : {}),
      section: row.section,
      current: row.current,
    };
  });
}

/** Every account, grouped by provider, with its usage: what the account
 * record last published when `network` is off (instant), a fresh reading from
 * the vendor when it is on -- the terminal's account picker does both, in
 * that order. */
export async function accountList(state: HarnessState, session: HarnessSession | undefined, network: boolean): Promise<IdeAccounts> {
  const now = Date.now();
  const accounts = await Promise.all(state.accounts.map(async (account): Promise<IdeAccount> => {
    const harness = localHarnessForProvider(account.provider);
    const asked = network && harness && account.authKind === 'vendor-cli' && NATIVE_USAGE_PROBES[harness.command]
      ? await accountUsageReading(account, state, { network: true }).catch(quiet('ide/queries')) : undefined;
    const usage: IdeAccount['usage'] = asked ? { ...(asked.label ? { label: asked.label } : {}), windows: usageWindows(asked.windows) } : accountUsage(account, state, now);
    return { ...accountRow(account, harness, session, now), ...(usage ? { usage } : {}) };
  }));
  accounts.sort((left, right) => left.providerName.localeCompare(right.providerName) || left.label.localeCompare(right.label));
  const addable = allLocalHarnesses()
    .filter((harness) => harnessCanRunTurns(harness) && harnessCanAddAccount(harness))
    .sort((left, right) => compareProviders({ harness: left }, { harness: right }))
    .map((harness) => ({ provider: harness.command, name: harness.displayName }));
  const chatHarness = session?.route === 'local' && session.nativeHarness ? localHarnessForCommand(session.nativeHarness) : undefined;
  return {
    accounts, addable,
    ...(chatHarness ? { chat: { provider: chatHarness.command, name: chatHarness.displayName } } : {}),
  };
}

/** The choices the composer footer offers for this chat: what /effort and
 * /permissions would list, and the Settings rows that are a switch. */
export async function chatSettings(state: HarnessState, session: HarnessSession): Promise<IdeChatSettings> {
  const harness = harnessOf(session);
  const settings: IdeChatSettings = { send: sendModeOf(state.globalSettings) };
  const effort = await effortChoices(state, session, harness);
  if (effort) settings.effort = { ...(effort.current ? { current: effort.current } : {}), choices: effort.choices };
  if (isGatewayService(session)) settings.fast = session.speed === 'fast';
  const permissions = sessionPermissionModes(session, isClikCodeAgent(session) ? undefined : harness);
  if (permissions.length) settings.permissions = { current: session.permissionMode ?? 'ask', choices: [...permissions] };
  if (planModeOnChat(session, harness)) settings.plan = session.planMode === true;
  else if (harness?.planMode) settings.plan = session.harnessOptions?.[harness.planMode.option] === harness.planMode.value;
  settings.roles = { current: parseRoles(session.roles), choices: [...ROLE_IDS] };
  return settings;
}

/** Whether the Gateway is connected, and the credit its calls are paid from
 * (`GET /v1/credits`, the same ledger `clikcode usage --gateway` reads). */
export async function gatewayStatus(config: Conf, fetchImpl: typeof fetch = fetch): Promise<IdeGateway> {
  const apiUrl = getApiUrl(config);
  const apiKey = getApiKeyForUrl(config, apiUrl);
  if (!apiKey) return { connected: false, apiUrl };
  try {
    const response = await fetchImpl(new URL('/v1/credits', apiUrl), {
      headers: { authorization: `Bearer ${apiKey}`, accept: 'application/json', 'user-agent': CLIKCODE_USER_AGENT },
      signal: AbortSignal.timeout(10_000),
    });
    const body = await response.json().catch(quiet('ide/queries')) as { data?: Record<string, unknown> } | undefined;
    if (!response.ok || !body?.data) return { connected: true, apiUrl, error: `the Gateway answered HTTP ${response.status}` };
    return { connected: true, apiUrl, credit: creditOf(body.data) };
  } catch (error) {
    return { connected: true, apiUrl, error: error instanceof Error ? error.message : String(error) };
  }
}

/** The Gateway's credit record, whichever unit it states the balance in. */
export function creditOf(data: Record<string, unknown>): NonNullable<IdeGateway['credit']> {
  const number = (value: unknown): number | undefined => {
    const parsed = typeof value === 'string' ? Number(value) : typeof value === 'number' ? value : Number.NaN;
    return Number.isFinite(parsed) ? parsed : undefined;
  };
  const micro = number(data.balanceMicroUsd) ?? number(data.balance_micro_usd);
  const cents = number(data.balanceCents) ?? number(data.balance_cents);
  const usd = number(data.balanceUsd) ?? number(data.balance_usd);
  const balanceUsd = micro !== undefined ? micro / 1_000_000 : cents !== undefined ? cents / 100 : usd;
  const autoTopUp = data.auto_top_up && typeof data.auto_top_up === 'object' ? data.auto_top_up as Record<string, unknown> : undefined;
  return {
    unlimited: data.unlimited === true,
    ...(balanceUsd !== undefined ? { balanceUsd } : {}),
    ...(typeof data.allowed === 'boolean' ? { allowed: data.allowed } : {}),
    ...(typeof data.autoTopUpEnabled === 'boolean' ? { autoTopUp: data.autoTopUpEnabled }
      : typeof autoTopUp?.enabled === 'boolean' ? { autoTopUp: autoTopUp.enabled } : {}),
  };
}

/** A Stripe checkout page for Gateway credit; the editor opens it. */
export async function gatewayCheckoutUrl(config: Conf, fetchImpl: typeof fetch = fetch): Promise<string> {
  const apiUrl = getApiUrl(config);
  const apiKey = getApiKeyForUrl(config, apiUrl);
  if (!apiKey) throw new Error('Sign in to ClikDeploy Gateway first.');
  const response = await fetchImpl(new URL('/v1/credits/checkout', apiUrl), {
    method: 'POST',
    headers: { authorization: `Bearer ${apiKey}`, accept: 'application/json', 'content-type': 'application/json', 'user-agent': CLIKCODE_USER_AGENT },
    body: '{}',
  });
  const body = await response.json().catch(quiet('ide/queries')) as { data?: { url?: unknown } } | undefined;
  const url = typeof body?.data?.url === 'string' ? body.data.url : undefined;
  if (!response.ok || !url) throw new Error(`ClikDeploy Gateway credit: HTTP ${response.status}`);
  return url;
}

export { harnessOf as sessionHarnessDefinition };
