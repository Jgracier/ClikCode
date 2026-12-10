/** `clikcode session`: creating, listing, showing, closing and leaving a
 * session, and the policy each kind of session starts with. */

import { releaseHeldLocalModel } from './local-model.js';
import { catalogModel, resolveLocalModelId } from '../../local-models/catalog.js';
import { isBlankConversation } from '../../session/options.js';
import { gatewayModelForWord, gatewayModels, isAutomaticModelWord } from '../../gateway/models.js';
import { gatewayAgents } from '../../gateway/agents.js';
import { harnessCommand } from '../../session/state/paths.js';
import { effortChoicesFor } from '../../harness/accounts/effort-choices.js';
import { GATEWAY_DEFAULT_EFFORT, GATEWAY_EFFORTS, gatewayEffort } from '../../gateway/options.js';
import { randomUUID } from 'node:crypto';
import { emitResult } from '../../cli/structured-output.js';
import type { AiHarnessAccount, AiHarnessPermissionMode, AiHarnessRoute, AiLocalHarnessDefinition } from '../../harness/definition.js';
import type { HarnessSession, HarnessState } from '../../session/model.js';
import { recallRouteModel, rememberRouteModel } from '../../session/route-models.js';
import { modelIdFromLabel, nativeModelCatalog } from '../../harness/accounts/model-catalog.js';
import { harnessSupportsEffort, harnessSupportsModelSelection, localHarnessForCommand, localHarnessForProvider } from '../../runtime/lazy-bridge.js';
import { liveWorkers, sessionIsLive } from '../../session/liveness.js';
import { readState } from '../../session/state/read.js';
import { resolveDefaultSettings } from '../../session/state/settings.js';
import { writeState } from '../../session/state/write.js';
import { setEmitHarnessOutput } from '../account.js';
import { emitHarnessOutput } from '../../harness/output.js';
import { harnessCanRunTurns } from '../../runtime/lazy-bridge.js';
import { ensureNativeHarness } from '../../harness/transport/native/inspect.js';
import { normalizeModelWord, optionForHarness, parseHarnessOption, sessionPermissionModes, VALID_PERMISSION_MODES } from '../../session/options.js';
import { turnBackendForAccount } from '../../turn/account-routing.js';
import { newConversationSession } from './conversations.js';
import { isAiHarnessRoute, isClikCodeAgent, ROUTE_CHOICES_TEXT } from '../../session/route.js';
import { parseSandboxMode } from '../../agent/sandbox.js';
import { leaveProvider, parkNativeThread } from '../../session/native-thread.js';
import { forceStoreSession } from '../../session/ephemeral.js';
import { deleteConversations } from '../../session/state/deletions.js';

const CLIKCODE_LOCAL_FIXED_FIELDS = 'ClikCode Local runs ClikCode\'s own agent on a model this machine serves; account, provider, effort, and native sessions cannot be set per session (a model can, from ClikCode Local\'s catalog).';

/** A model a user names on `sessions create`/`sessions set` must be one the
 * harness actually publishes -- the same catalog its own picker draws from
 * (nativeModelCatalog / harness.modelDiscoveryArgv) -- rather than any
 * free-text string being stored and only failing once a real turn spawns the
 * vendor CLI with it. Silent when the catalog itself is empty (discovery
 * failed or the harness has none): a real vendor outage or a harness with no
 * discovery command must not block setting a model that may well be valid. */
export async function assertRealModel(harness: AiLocalHarnessDefinition | undefined, account: AiHarnessAccount | undefined, model: string): Promise<string> {
  if (!harness) return model;
  const catalog = await nativeModelCatalog(harness, account);
  // Typed as the lists show it (`big-pickle`), stored as the harness names it.
  const real = modelIdFromLabel(harness, catalog.models, model);
  if (catalog.models.length && !catalog.models.includes(real)) {
    throw new Error(`"${model}" is not a model ${harness.displayName} publishes. Choose one of: ${catalog.models.join(', ')}`);
  }
  return real;
}

/** A model for a Gateway session: `auto` (and its synonyms) hands the choice
 * back to the Gateway (null); anything else must be on the Gateway's list for
 * this account, matched without regard to case. A model missing from the
 * list is looked up once more on a fresh one before it is refused: the
 * Gateway's list differs between its instances from one second to the next
 * (203 models, then 155), and a cached or unlucky list refused a model the
 * Gateway served a moment before (bench/harness, 2026-10-10). */
export async function chooseGatewayModel(value: string): Promise<string | null> {
  if (isAutomaticModelWord(value)) return null;
  // The id however spelled, else the newest model the words name (`opus` → `claude-opus-5.5`):
  // a vendor alias carried from another provider names a model the Gateway also serves.
  let { models } = await gatewayModels();
  let found = gatewayModelForWord(models, value);
  if (!found) {
    models = (await gatewayModels({ fresh: true })).models;
    found = gatewayModelForWord(models, value);
  }
  if (!found) {
    const wanted = value.trim().toLowerCase();
    const near = models.filter((model) => model.id.toLowerCase().includes(wanted)).slice(0, 5).map((model) => model.id);
    throw new Error(`"${value.trim()}" is not a model ClikDeploy Gateway offers you${near.length ? `. Did you mean: ${near.join(', ')}` : '; see `' + harnessCommand() + ' models --gateway`'}.`);
  }
  return found.id;
}

/** Store the selected platform agent on this Gateway conversation. */
export async function selectGatewayAgent(id: string, agentId: string | undefined, agentName?: string): Promise<void> {
  const state = await readState({ transcripts: [id] });
  const session = state.sessions.find((item) => item.id === id);
  if (!session || session.route !== 'gateway') throw new Error('Select a Gateway session before choosing an agent.');
  if (agentId !== session.gatewayAgentId) {
    delete session.gatewayAgentThreadId;
    delete session.gatewayAgentName;
  }
  if (agentId) session.gatewayAgentId = agentId;
  else delete session.gatewayAgentId;
  if (agentId && agentName) session.gatewayAgentName = agentName;
  session.updatedAt = new Date().toISOString();
  // A configured but still blank chat must survive a restart.
  forceStoreSession(id);
  await writeState(state);
}

async function gatewayAgentChoice(value: string): Promise<string | undefined> {
  if (value.trim().toLowerCase() === 'none') return undefined;
  const agents = await gatewayAgents();
  const found = agents.find((agent) => agent.id === value.trim());
  if (!found) throw new Error(`Agent "${value}" is not available to this Gateway account; see \`clikcode gateway agents list\`.`);
  return found.id;
}

/** A running turn keeps its journal; an idle one can fold it into the transcript. */
function leaveVendorForRoute(session: HarnessSession): void {
  if (session.pendingTurn) parkNativeThread(session);
  else leaveProvider(session);
}

/** Gateway routing owns these fields as one policy unit. Keeping the mutation
 * centralized prevents route switches, slash settings, and headless setters
 * from leaving stale local harness/account controls attached to a remote
 * platform-managed session. */
export function applyGatewaySessionPolicy(session: HarnessSession, state?: HarnessState): void {
  if (session.nativeHarness && session.route !== 'gateway') {
    leaveVendorForRoute(session);
  }
  // A model chosen from the Gateway's own list stays; one carried over from
  // another route names a model the Gateway was never asked about.
  const keepModel = session.route === 'gateway';
  if (!keepModel) rememberRouteModel(session);
  session.route = 'gateway';
  session.accountId = null;
  session.provider = 'gateway';
  // Back on the Gateway: the model last used there (null = Automatic), not a default.
  if (!keepModel) session.model = recallRouteModel(session, 'gateway', state) ?? null;
  if (!keepModel) delete session.gatewayAgentId;
  if (!keepModel) delete session.gatewayAgentThreadId;
  if (!keepModel) delete session.gatewayAgentName;
  // A level chosen on the Gateway stays; one from a vendor harness means nothing here.
  if (!keepModel || !gatewayEffort(session)) session.effort = GATEWAY_DEFAULT_EFFORT;
  session.gatewayConfirmed = true;
  // The approval setting stays: the Gateway route's agent runs here and honours it.
  shedVendorHarness(session);
}

/** Leave the vendor harness and retain its thread for a later return. */
function shedVendorHarness(session: HarnessSession): void {
  parkNativeThread(session);
  // The model a vendor said it ran is not what the new route will run.
  if (session.reported?.model) delete session.reported.model;
  delete session.nativeHarness;
  delete session.harnessOptions;
}

/** ClikCode Local runs the same agent as the Gateway route, on a model this
 * machine serves, so it sheds the same vendor-harness fields. What differs is
 * everything the Gateway service decided: there is no platform routing to own
 * the model or effort. The model is one of the engine's catalog, kept when
 * the session already names one (a `sessions set --model` re-applies this
 * policy) and otherwise unset until the engine picks on the first turn; a
 * vendor's model id never survives the move. Effort is `auto` until the
 * engine publishes a control for it. The first turn uses an already
 * downloaded model; a new weight file is fetched only after /model consent. */
export function applyClikCodeLocalSessionPolicy(session: HarnessSession, state?: HarnessState): void {
  if (session.nativeHarness && session.route !== 'clikcode-local') {
    leaveVendorForRoute(session);
  }
  if (session.route !== 'clikcode-local') rememberRouteModel(session);
  const recalled = session.route === 'clikcode-local' ? undefined : recallRouteModel(session, 'clikcode-local', state);
  session.route = 'clikcode-local';
  session.accountId = null;
  session.provider = 'clikcode-local';
  session.model = recalled && catalogModel(recalled) ? recalled : session.model && catalogModel(session.model) ? session.model : null;
  session.effort = 'auto';
  // gatewayConfirmed marks an explicit Gateway choice; this is not one.
  delete session.gatewayConfirmed;
  delete session.gatewayAgentId;
  delete session.gatewayAgentThreadId;
  delete session.gatewayAgentName;
  shedVendorHarness(session);
}

/** The policy for whichever agent route `route` names, so a route switch in
 * any caller cannot apply one route's defaults to the other. */
export function applyClikCodeAgentSessionPolicy(session: HarnessSession, route: 'gateway' | 'clikcode-local', state?: HarnessState): void {
  if (route === 'gateway') applyGatewaySessionPolicy(session, state);
  else applyClikCodeLocalSessionPolicy(session, state);
}

export function applyFreshLocalSessionPolicy(state: HarnessState, session: HarnessSession): void {
  const defaults = resolveDefaultSettings(state, null);
  session.route = 'local';
  session.accountId = null;
  session.provider = null;
  session.model = null;
  session.effort = defaults.effort;
  session.permissionMode = defaults.permissionMode;
  delete session.gatewayConfirmed;
  delete session.gatewayAgentId;
  delete session.gatewayAgentThreadId;
  delete session.gatewayAgentName;
  shedVendorHarness(session);
}

setEmitHarnessOutput(emitHarnessOutput);

/** Find an account by id, or by label within the provider being asked for.
 *
 * A label is only unique per provider: one person signs in to Claude, Codex
 * and Antigravity with the same email, and every one of those accounts is
 * called that email. Matching on label alone returned whichever happened to
 * be stored first, so `--provider antigravity --account me@example.com` could
 * bind an Antigravity session to the OpenAI account of the same name -- and
 * then report that provider's quota. Confirmed live: it surfaced as
 * "Usage Exhausted" on an Antigravity account that was working perfectly.
 *
 * An id always wins, and with no provider named the old behaviour stands. */
function findAccount(
  state: HarnessState, labelOrId: string, provider?: string | null,
): AiHarnessAccount | undefined {
  const byId = state.accounts.find((item) => item.id === labelOrId);
  if (byId) return byId;
  const sameLabel = state.accounts.filter((item) => item.label === labelOrId);
  return (provider ? sameLabel.find((item) => item.provider === provider) : undefined) ?? sameLabel[0];
}

export async function aiSessionCreate(options: { route: AiHarnessRoute; account?: string; provider?: string; model?: string; agent?: string; effort?: string }): Promise<void> {
  if (!isAiHarnessRoute(options.route)) throw new Error(ROUTE_CHOICES_TEXT);
  if (options.agent && options.route !== 'gateway') throw new Error('A Gateway agent requires --route gateway.');
  const gatewayAgentId = options.agent ? await gatewayAgentChoice(options.agent) : undefined;
  if (options.route === 'gateway' && (options.account || options.provider)) {
    throw new Error('ClikDeploy Gateway account and provider are selected by platform routing and cannot be overridden per session.');
  }
  if (options.route === 'gateway' && options.effort && !(GATEWAY_EFFORTS as readonly string[]).includes(options.effort)) {
    throw new Error(`ClikDeploy Gateway effort must be one of ${GATEWAY_EFFORTS.join(', ')}`);
  }
  if (options.route === 'clikcode-local' && (options.account || options.provider || options.effort)) {
    throw new Error(CLIKCODE_LOCAL_FIXED_FIELDS);
  }
  const localModel = options.route === 'clikcode-local' && options.model ? resolveLocalModelId(options.model) : undefined;
  // `--provider claude` means Claude Code, the same name /claude and
  // `accounts login claude` take; the provider id (`anthropic`) still works.
  const named = options.provider ? localHarnessForCommand(options.provider) : undefined;
  const state = await readState({ transcripts: [] });
  const account = options.account ? findAccount(state, options.account, named?.provider ?? options.provider) : undefined;
  if (options.route === 'local' && options.account && !account) throw new Error(`No account named "${options.account}"`);
  // The same guard aiSessionSet already applied. Without it, a label that
  // exists under several providers silently bound the session to the wrong
  // one instead of saying so.
  if (account && options.provider && (named?.provider ?? options.provider) !== account.provider) {
    throw new Error(`account "${account.label}" belongs to ${account.provider}, not ${options.provider}`);
  }
  const provider = named?.provider ?? options.provider ?? account?.provider ?? null;
  const harness = provider ? localHarnessForProvider(provider) : undefined;
  if (provider && !harness && options.route === 'local') {
    throw new Error(account && account.provider === provider
      ? `${provider} is no longer a supported tool; remove the account "${account.label}" with \`clikcode accounts remove ${account.id}\``
      : `unknown local provider "${provider}"`);
  }
  // A Gateway model is checked against the Gateway's list below, not a harness's.
  const model = options.model === undefined || options.route === 'gateway' ? undefined : normalizeModelWord(options.model);
  if (model && harness && !harnessSupportsModelSelection(harness)) throw new Error(`${harness.displayName} does not publish a model selector.`);
  if (model) await assertRealModel(harness, account, model);
  if (options.effort && harness) {
    const effortOption = optionForHarness(harness, 'effort');
    if (!effortOption) throw new Error(`${harness.displayName} does not publish a configurable reasoning-effort flag.`);
    const choices = (await effortChoicesFor(harness, account, model)).values;
    parseHarnessOption(choices.length ? { ...effortOption, values: choices } : effortOption, options.effort);
  }
  const defaults = resolveDefaultSettings(state, provider);
  const now = new Date().toISOString();
  const id = randomUUID();
  const session: HarnessSession = {
    id, conversationId: id, route: options.route, accountId: options.route === 'gateway' ? null : account?.id ?? null,
    provider: options.route === 'gateway' ? 'gateway' : provider,
    model: options.route === 'gateway'
      ? (options.model !== undefined ? await chooseGatewayModel(options.model) : null)
      : model ?? (provider ? state.providerSettings[provider]?.model : undefined) ?? null,
    effort: options.route === 'gateway' ? options.effort ?? GATEWAY_DEFAULT_EFFORT : options.effort ?? (harness && !harnessSupportsEffort(harness) ? '' : defaults.effort),
    // Every route: on the agent routes the agent is ClikCode's own, running
    // here, and it honours the same approval setting.
    permissionMode: defaults.permissionMode,
    ...(options.route === 'gateway' ? { gatewayConfirmed: true as const } : {}),
    ...(gatewayAgentId ? { gatewayAgentId } : {}),
    createdAt: now, updatedAt: now, status: 'active',
  };
  if (options.route === 'clikcode-local') {
    applyClikCodeLocalSessionPolicy(session, state);
    if (localModel) session.model = localModel;
  }
  state.sessions.push(session);
  // Asked for by id and this process then exits: a draft held only in its
  // memory would print an id no later command could find.
  forceStoreSession(id);
  await writeState(state);
  // Bound to an account now, as the app binds one, so the next command can
  // send; without it every created chat failed "no account selected".
  if (options.route === 'local') await (await import('./harness.js')).ensureChatReady(id);
  emitResult({ session: (await readState({ transcripts: [id] })).sessions.find((item) => item.id === id) ?? session });
}

export async function aiSessionsList(): Promise<void> {
  // The index: a listing is each chat's facts (title, preview, message
  // count), not every chat's history -- `sessions show <id>` has that.
  const state = await readState({ transcripts: [] });
  // `live` is computed here rather than read off the record, because nothing
  // stores it: a session is live when a presence record or a worker says so, and both
  // expire on their own. This replaced a `status` the worker wrote and a sweep
  // that corrected it -- see session/liveness.ts for why caching it was the
  // bug rather than the sweep being in the wrong place.
  const { known, isLive: workerIsLive, isOpen, background } = await liveWorkers();
  // Blank chats are not listed: a launch that was closed without typing is
  // not a conversation anyone can go back to (session/blank.ts).
  // Nor is the copy of a chat that moved to another machine: it is listed there.
  const sessions = state.sessions.filter((session) => !session.movedTo && !isBlankConversation(session))
    .map((session) => {
      // What a live worker is waiting on: the background commands by pid, with age, cpu and last output.
      const commands = background(session.id)?.commands;
      // Which workers run could not be read: `live` is not known, and says so beside it.
      return { ...session, live: sessionIsLive(session, workerIsLive, isOpen), ...(!known && session.status === 'active' ? { liveness: 'unknown' } : {}), ...(commands?.length ? { backgroundCommands: commands } : {}) };
    });
  emitResult({ sessions });
}

/** The very first launch on a machine, with nothing to carry forward. */
function firstEverSession(state: HarnessState, workspace: string, now: string): HarnessSession {
  const defaults = resolveDefaultSettings(state, null);
  const id = randomUUID();
  return {
    id, conversationId: id, route: 'local', accountId: null, provider: null, model: null,
    effort: defaults.effort, permissionMode: defaults.permissionMode, workspace,
    createdAt: now, updatedAt: now, status: 'active',
  };
}

/**
 * The conversation a bare `clikcode` opens. Always a new one: resuming a
 * specific chat is an explicit act -- `/resume`, or `sessions open <id>` --
 * never a side effect of opening a terminal. Picking up the most recent chat
 * meant two terminals opened in a row landed in the same conversation, and it
 * made "start working" and "reopen yesterday's thread" the same gesture.
 *
 * How you work carries over: provider, account, model, effort, permissions.
 * That is a preference, not a conversation. The workspace deliberately does
 * not -- a new conversation belongs to the directory it was launched from, not
 * to wherever the last one happened to run.
 */
export function launchSession(
  state: HarnessState, workspace: string, now = new Date().toISOString(),
): HarnessSession {
  const recent = [...state.sessions].sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  const previous = recent.find((session) => session.route === 'local' && session.nativeHarness) ?? recent[0];
  return previous
    ? { ...newConversationSession(state, previous, now), workspace }
    : firstEverSession(state, workspace, now);
}

export async function aiSessionShow(id: string): Promise<void> {
  const state = await readState({ transcripts: [id] });
  const session = state.sessions.find((item) => item.id === id);
  if (!session) throw new Error(`AI session "${id}" was not found`);
  emitResult({ session });
}


/** Ending a session, both ways it can end.
 *
 * Close and leave share the whole decision and differ only in the tail, so
 * they are one function: an EMPTY session is dropped either way (it has no
 * branch worth preserving, and /exit is how nearly every session ends -- that
 * is why blank "opened and did nothing" chats accumulated forever), while a
 * non-empty one is either marked closed or left open.
 *
 * Leaving deliberately does NOT close: closing a terminal must not make the
 * next startup fall back to an older provider branch of the same
 * conversation. Leaving touches the current branch so it stays the default
 * next launch, without changing its provider-owned session identity.
 */
async function endSession(id: string, intent: 'close' | 'leave'): Promise<void> {
  const state = await readState({ transcripts: [id] });
  const session = state.sessions.find((item) => item.id === id);
  if (!session) throw new Error(`AI session "${id}" was not found`);
  const announce = (): void => {
    if (intent === 'close') emitHarnessOutput({ panel: 'session-closed', sessionId: session.id, closed: true });
  };
  if (intent === 'close') {
    // A closed session no longer holds a ClikCode Local model, if this process held it.
    await releaseHeldLocalModel(session.id);
  }
  // Never started: not kept, by the same rule /resume hides it by.
  if (isBlankConversation(session)) {
    deleteConversations(state, [id]);
    await writeState(state);
    return announce();
  }
  const now = new Date().toISOString();
  if (intent === 'close') {
    if (session.status !== 'closed') {
      session.status = 'closed';
      session.closedAt = now;
      session.updatedAt = now;
      await writeState(state);
    }
  } else {
    session.status = 'active';
    delete session.closedAt;
    session.updatedAt = now;
    await writeState(state);
  }
  announce();
}

/** Close is centralized even when the selected native agent has already exited. */
export const aiSessionClose = (id: string): Promise<void> => endSession(id, 'close');

/** Save-and-leave lifecycle used by /exit. */
export const aiSessionLeave = (id: string): Promise<void> => endSession(id, 'leave');

export async function aiSessionSet(id: string, options: { route?: AiHarnessRoute; account?: string; provider?: string; model?: string; agent?: string; effort?: string; permissions?: AiHarnessPermissionMode; nativeSession?: string; sandbox?: string }): Promise<void> {
  if (options.route !== undefined && !isAiHarnessRoute(options.route)) throw new Error(ROUTE_CHOICES_TEXT);
  const sandbox = options.sandbox === undefined ? undefined : parseSandboxMode(options.sandbox);
  if (options.sandbox !== undefined && !sandbox) throw new Error('sandbox must be off or workspace');
  if (options.permissions !== undefined && !VALID_PERMISSION_MODES.includes(options.permissions)) throw new Error('permissions must be ask, bypass, or auto');
  const state = await readState({ transcripts: [id] });
  const index = state.sessions.findIndex((item) => item.id === id);
  if (index < 0) throw new Error(`AI session "${id}" was not found`);
  const current = state.sessions[index];
  const effectiveRoute = options.route ?? current.route;
  if (options.agent !== undefined && effectiveRoute !== 'gateway') throw new Error('A Gateway agent requires the Gateway route.');
  const gatewayAgentId = options.agent !== undefined ? await gatewayAgentChoice(options.agent) : undefined;
  if (effectiveRoute === 'gateway' && (options.account || options.provider || options.nativeSession)) {
    throw new Error('ClikDeploy Gateway account, provider, and native sessions are selected by platform routing and cannot be overridden per session.');
  }
  if (effectiveRoute === 'gateway' && options.effort && options.effort !== 'default' && !(GATEWAY_EFFORTS as readonly string[]).includes(options.effort)) {
    throw new Error(`ClikDeploy Gateway effort must be one of default, ${GATEWAY_EFFORTS.join(', ')}`);
  }
  // The Gateway's model is the user's to choose, from the Gateway's own list.
  const gatewayModel = effectiveRoute === 'gateway' && options.model !== undefined
    ? await chooseGatewayModel(options.model)
    : undefined;
  if (effectiveRoute === 'clikcode-local' && (options.account || options.provider || options.effort || options.nativeSession)) {
    throw new Error(CLIKCODE_LOCAL_FIXED_FIELDS);
  }
  const account = options.account === undefined
    ? undefined
    : findAccount(state, options.account, options.provider ?? current.provider);
  if (options.account !== undefined && !account) throw new Error(`No account named "${options.account}"`);
  if (account && options.provider && options.provider !== account.provider) {
    throw new Error(`account "${account.label}" belongs to ${account.provider}, not ${options.provider}`);
  }
  if (!account && options.provider && current.accountId) {
    const currentAccount = state.accounts.find((item) => item.id === current.accountId);
    if (currentAccount && currentAccount.provider !== options.provider) {
      throw new Error(`account "${currentAccount.label}" belongs to ${currentAccount.provider}; select a matching account when changing provider`);
    }
  }
  if (options.nativeSession !== undefined) {
    if (!current.nativeHarness) throw new Error('launch a native harness for this ClikCode session before attaching its native session id');
    const harness = localHarnessForCommand(current.nativeHarness);
    if (!harness?.session?.resumeIdPrefix) throw new Error(`${harness?.displayName ?? current.nativeHarness} does not declare exact native-session resume support`);
    if (!options.nativeSession.trim()) throw new Error('native session id cannot be empty');
  }
  const selectedHarness = account
    ? localHarnessForProvider(account.provider)
    : options.provider
      ? localHarnessForProvider(options.provider)
      : current.nativeHarness ? localHarnessForCommand(current.nativeHarness) : undefined;
  if (effectiveRoute === 'local' && (options.account || options.provider) && !selectedHarness) {
    throw new Error(`unknown local provider "${options.provider ?? account?.provider}"`);
  }
  const model = options.model === undefined ? undefined
    : effectiveRoute === 'gateway' ? gatewayModel ?? null
      : effectiveRoute === 'clikcode-local' ? resolveLocalModelId(options.model) : normalizeModelWord(options.model);
  if (model && effectiveRoute !== 'gateway' && effectiveRoute !== 'clikcode-local' && selectedHarness && !harnessSupportsModelSelection(selectedHarness)) {
    throw new Error(`${selectedHarness.displayName} does not publish a model selector.`);
  }
  if (model && effectiveRoute !== 'gateway') await assertRealModel(selectedHarness, account ?? state.accounts.find((item) => item.id === current.accountId), model);
  if (options.effort && selectedHarness) {
    const effortOption = optionForHarness(selectedHarness, 'effort');
    if (!effortOption) throw new Error(`${selectedHarness.displayName} does not publish a configurable reasoning-effort flag.`);
    const effortAccount = account ?? state.accounts.find((item) => item.id === current.accountId);
    const choices = (await effortChoicesFor(selectedHarness, effortAccount, model ?? current.model)).values;
    parseHarnessOption(choices.length ? { ...effortOption, values: choices } : effortOption, options.effort);
  }
  if (sandbox && !isClikCodeAgent({ route: effectiveRoute })) throw new Error("The sandbox applies to ClikCode's own agent (the gateway or clikcode-local route).");
  if (options.permissions && !sessionPermissionModes({ route: effectiveRoute }, selectedHarness).includes(options.permissions)) {
    if (!selectedHarness) throw new Error('Choose a provider before setting permissions.');
    throw new Error(`${selectedHarness.displayName} does not support ${options.permissions} permissions.`);
  }
  const base: HarnessSession = { ...current };
  if (base.nativeHarness && (effectiveRoute !== 'local' || (selectedHarness && selectedHarness.command !== base.nativeHarness))) {
    leaveVendorForRoute(base);
  }
  if (options.route === 'local' && isClikCodeAgent(current)) applyFreshLocalSessionPolicy(state, base);
  const next: HarnessSession = {
    ...base,
    ...(options.route ? { route: options.route } : {}),
    ...(account ? { accountId: account.id, provider: options.provider ?? account.provider } : {}),
    ...(options.provider ? { provider: options.provider } : {}),
    ...(options.model !== undefined ? { model } : {}),
    ...(options.effort ? { effort: effectiveRoute === 'gateway' && options.effort === 'default' ? GATEWAY_DEFAULT_EFFORT : options.effort } : {}),
    ...(options.permissions ? { permissionMode: options.permissions } : {}),
    ...(sandbox === 'off' ? { sandbox } : {}),
    ...(options.nativeSession !== undefined ? { nativeSessionId: options.nativeSession.trim() } : {}),
    updatedAt: new Date().toISOString(),
  };
  if (sandbox === 'workspace') delete next.sandbox;
  if (effectiveRoute !== 'gateway') {
    delete next.gatewayAgentId;
    delete next.gatewayAgentThreadId;
    delete next.gatewayAgentName;
  } else if (options.agent !== undefined) {
    if (gatewayAgentId !== next.gatewayAgentId) {
      delete next.gatewayAgentThreadId;
      delete next.gatewayAgentName;
    }
    if (gatewayAgentId) next.gatewayAgentId = gatewayAgentId;
    else delete next.gatewayAgentId;
  }
  if (effectiveRoute === 'gateway' || effectiveRoute === 'clikcode-local') applyClikCodeAgentSessionPolicy(next, effectiveRoute, state);
  else if (account) {
    if (turnBackendForAccount(account) === 'vendor' && selectedHarness && harnessCanRunTurns(selectedHarness)) {
      // Another account of the same harness keeps the thread: it moves to
      // that account's profile before the next turn (session/carry.ts).
      if (next.nativeHarness !== selectedHarness.command) parkNativeThread(next);
      next.nativeHarness = selectedHarness.command;
    } else {
      parkNativeThread(next);
      delete next.nativeHarness;
    }
  }
  // Choosing a harness installs it here too, as it does from /provider: before
  // the change is saved, so a harness that cannot be installed leaves the
  // session as it was, with the reason. An install takes a while, and the
  // state read above may be stale by then -- so after one, start over.
  if (effectiveRoute === 'local' && (options.provider || options.account) && selectedHarness && harnessCanRunTurns(selectedHarness)
    && await ensureNativeHarness(selectedHarness)) {
    return aiSessionSet(id, options);
  }
  state.sessions[index] = next;
  await writeState(state);
  emitResult({ session: next });
}
