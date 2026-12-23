/** Which model client feeds ClikCode's own agent for a session.
 *
 * The agent loop (run-turn.ts) is the same whichever inference is behind it;
 * only this choice differs by route. Keeping it in one function means the
 * turn path never asks "which route?" to build a client, and ClikCode Local's
 * engine (src/local-models) plugs in here and nowhere else. */

import { localReadableTokens } from '../../local-models/read-budget.js';
import type Conf from 'conf';
import { diagnostic, quiet } from '../../runtime/lifecycle-log.js';
import type { ModelClient } from '../model-client.js';
import { OpenAIModelClient } from './openai-client.js';
import { DecisionModelClient } from './decisions-model-client.js';
import { chatFinisher, chatWriter, writableTools } from './decisions-writer.js';
import { defaultTools } from '../tools/registry.js';
import { gatewaySubscriptionsOn, subscriptionsHeader } from '../../gateway/subscriptions.js';
import { STREAM_IDLE_TIMEOUT_MS } from './gateway-client.js';
import { gatewayStepOptions } from '../../gateway/options.js';
import { gatewayFeatureHeaders, sessionGatewayFeature } from '../../gateway/feature-tag.js';
import { ensureLocalModel, releaseLocalModelsOnExit, type LocalModelProgress } from '../../local-models/index.js';
import { getApiKeyForUrl, getApiUrl } from '../../gateway/credentials.js';
import { harnessCommand } from '../../session/state/paths.js';
import { CLIKCODE_VERSION } from '../../version.js';
import type { HarnessSession } from '../../session/model.js';

/** How the caller shows a local model coming up. The turn path passes the
 * waiting line (or stderr headless); nothing is shown when omitted. */
export interface LocalModelHooks {
  progress?: (update: LocalModelProgress) => void;
  /** The caller runs a turn on the model: it holds the server for that turn (ensureLocalModel `forTurn`). */
  forTurn?: boolean;
}

/** The Gateway's base URL and the credential for it, or the error that says
 * how to connect. Exported so everything else that talks to the same service
 * (its model list, its usage) resolves them identically. */
export function gatewayConnection(config: Conf): { baseUrl: string; apiKey: string } {
  const baseUrl = getApiUrl(config).replace(/\/$/, '');
  const apiKey = getApiKeyForUrl(config, baseUrl);
  if (!apiKey) throw new Error(`ClikDeploy Gateway is not connected; run \`${harnessCommand()} gateway login\` first`);
  return { baseUrl, apiKey };
}

/** The Gateway's own error codes (its OpenAI-compatible API) as the codes
 * the agent loop acts on (turn-recovery.ts stepRecovery) or the gateway route
 * checks (gateway/harness.ts). */
const GATEWAY_ERROR_CODES: Readonly<Record<string, string>> = {
  rate_limit_exceeded: 'MODEL_RATE_LIMITED',
  upstream_error: 'MODEL_ERROR',
  model_busy: 'MODEL_BUSY',
  capacity_busy: 'MODEL_BUSY',
  internal_error: 'INTERNAL_ERROR',
  context_length_exceeded: 'CONTEXT_TOO_LARGE',
  model_not_found: 'MODEL_UNAVAILABLE',
  no_model_available: 'NO_MODEL_AVAILABLE',
  gateway_disabled: 'CLIKCODE_DISABLED',
  insufficient_credits: 'AI_CREDIT_EXHAUSTED',
  // The user's own model, waking or loading on its GPU (ClikDeploy compute): waited for, not an error.
  model_starting: 'MODEL_STARTING',
};

/** A Gateway refusal with what to do about it added: the Gateway's own
 * message names the model or the limit, and the hint says where to go next. */
function gatewayErrorMessage(error: { status?: number; code?: string; message: string; retryAfter?: number }): string | undefined {
  const command = harnessCommand();
  const wait = error.retryAfter === undefined ? 'Try again in a minute.'
    : `Try again in ${error.retryAfter < 90 ? `${Math.ceil(error.retryAfter)}s` : `${Math.ceil(error.retryAfter / 60)} min`}.`;
  const hint = {
    insufficient_credits: `Run \`${command} gateway credit\` to add credit.`,
    rate_limit_exceeded: wait,
    model_not_found: 'Pick another model with /model, or let the Gateway choose (Auto).',
    no_model_available: 'No model can take this request right now: try again shortly, or pick one with /model.',
    gateway_disabled: 'ClikDeploy Gateway is turned off for this account; switch provider with /model meanwhile.',
  }[error.code ?? (error.status === 402 ? 'insufficient_credits' : error.status === 429 ? 'rate_limit_exceeded' : '')];
  return hint ? `${error.message} ${hint}` : undefined;
}

/** ClikDeploy Gateway's OpenAI-compatible API (`{baseUrl}/v1`), the same one
 * any OpenAI client uses. `model` is a name from its list; none sends `auto`
 * and the Gateway picks. The session id keeps a conversation on one
 * provider, so its prompt stays cached. `options` are the session's own
 * choices (effort, speed: gateway/options.ts); `vision` sends images to a
 * model that takes them. */
export function gatewayModelClient(input: {
  baseUrl: string; apiKey: string; sessionId?: string; model?: string; contextWindow?: number; maxOutput?: number;
  vision?: boolean;
  /** `model` is one of the user's own hosted models (the list marks it `own`): only those can be woken or start. */
  own?: boolean; options?: Readonly<Record<string, unknown>>; fetchImpl?: typeof fetch;
  /** The super admin's subscription switch (gateway/subscriptions.ts); the Gateway ignores it for anyone else. */
  subscriptions?: boolean;
  /**
   * What the calls are for (gateway/feature-tag.ts, `X-Tags: feature=<feature>`): `chat` for a user's own turn, else the
   * ClikCode work that makes them (the captcha voters, a sub-agent), so the Gateway's usage log tells them apart.
   * `subsidizedOnly`: served from the Gateway's credit, subscription and free-tier sources only
   * (`X-ClikDeploy-Spend: subsidized`; nothing left is a refusal, never a metered charge).
   */
  internal?: { feature: string; subsidizedOnly?: boolean };
}): OpenAIModelClient {
  const client = new OpenAIModelClient({
    baseUrl: input.baseUrl.replace(/\/+$/, ''),
    apiKey: input.apiKey,
    model: input.model ?? 'auto',
    label: 'ClikDeploy Gateway',
    privateReasoning: true,
    hosted: true,
    headers: {
      'x-client': `clikcode/${CLIKCODE_VERSION}`, ...(input.sessionId ? { 'x-session-id': input.sessionId } : {}),
      ...subscriptionsHeader(input.subscriptions ?? true),
      ...(input.internal ? gatewayFeatureHeaders(input.internal.feature) : {}),
      ...(input.internal?.subsidizedOnly ? { 'x-clikdeploy-spend': 'subsidized' } : {}),
    },
    errorCodes: GATEWAY_ERROR_CODES,
    // A hosted model starts answering in seconds: the long first-chunk wait
    // is for a CPU reading a deep prompt, not for a stalled connection. The
    // Gateway sends a `: keepalive` comment every 15s while a step is open,
    // and every byte of one restarts the clock (gateway-client.ts readWithin),
    // so a step thinking or writing a long call is never cut and resent.
    firstChunkTimeoutMs: STREAM_IDLE_TIMEOUT_MS,
    describeError: gatewayErrorMessage,
    ...(input.contextWindow ? { contextWindow: input.contextWindow } : {}),
    ...(input.maxOutput ? { maxOutputTokens: input.maxOutput } : {}),
    ...(input.vision ? { vision: true } : {}),
    ...(input.options && Object.keys(input.options).length ? { body: input.options } : {}),
    ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
  });
  // A step waiting on the user's own model asks the Gateway how its start is going. Only for a model the list marks as
  // the user's own: any other (Auto, a shared model) has no start, and the wake answered every turn with a 404.
  const model = input.model;
  if (model && input.own) client.startStatus = async () => (await import('../../gateway/own-models.js')).ownModelStatus(model, { timeoutMs: 4000 });
  // The same client for other work (a sub-agent): only what its calls are tagged for differs.
  client.forFeature = (feature) => gatewayModelClient({ ...input, internal: { ...input.internal, feature } });
  return client;
}

/** What the Gateway lists for the model this session will run (its pick, or
 * the Gateway's automatic one): its window, the most it writes in one answer,
 * and whether it takes images. */
async function gatewayModelFacts(session: HarnessSession, config: Conf): Promise<{ id?: string; contextWindow?: number; maxOutput?: number; vision?: boolean; decision?: boolean; own?: boolean }> {
  try {
    // Imported here: gateway/models.ts imports this module for gatewayConnection.
    const { savedGatewayModels, gatewayModels, sameGatewayModel } = await import('../../gateway/models.js');
    // Model facts tune the local loop; the Gateway resolves the actual model.
    // With a saved list a turn does not wait for the network. With none (the
    // first use on this machine) the list is fetched before the first step, so
    // the loop does not assume a 128k window and no vision: bounded by the
    // list request's own timeout, after which the turn runs on what it has.
    let list = await savedGatewayModels({ config });
    const fetchedNow = !list;
    if (!list) list = await gatewayModels({ config }).catch(quiet('agent/models/for-session'));
    let auto = list?.auto ?? null;
    const id = session.model ?? undefined;
    // However the id is spelled (an agent's own pin is `claude-opus-5-5`, the list `claude-opus-5.5`).
    let model = id ? list?.models.find((entry) => entry.id === id) ?? list?.models.find((entry) => sameGatewayModel(entry.id, id)) : undefined;
    // A newly selected model needs current context and output limits, even
    // without an image attachment. Refresh only when the saved list lacks it.
    if (id && !model && !fetchedNow) {
      list = await gatewayModels({ config });
      const wanted = session.model ?? undefined;
      model = wanted ? list.models.find((entry) => entry.id === wanted) ?? list.models.find((entry) => sameGatewayModel(entry.id, wanted)) : undefined;
      auto = list.auto;
    }
    // Auto runs under the facts the Gateway lists for `auto`: never a named model.
    const facts = id ? model : auto;
    return {
      ...(id ? { id } : {}),
      ...(facts?.contextWindow ? { contextWindow: facts.contextWindow } : {}),
      ...(facts?.maxOutput ? { maxOutput: facts.maxOutput } : {}),
      ...(facts?.vision ? { vision: true } : {}),
      ...(facts && 'decision' in facts && facts.decision ? { decision: true } : {}),
      ...(id && model?.own ? { own: true } : {}),
    };
  } catch {
    // fail-open-ok: the window only tunes the context profile, and without a
    // known vision model images stay described in text; the turn runs either way
    return session.model ? { id: session.model } : {};
  }
}

/** How a model client for a model on this computer names itself in messages ("Could not reach The local model at …"). */
const LOCAL_MODEL_LABEL = 'The local model';

/** The model client for a session that runs ClikCode's own agent. Async
 * because a local engine may have to load or start a model before its first
 * step. Throws, before any turn state is written, when the route cannot
 * serve a turn at all. */
export async function modelClientForSession(session: HarnessSession, config: Conf, local: LocalModelHooks = {}): Promise<ModelClient> {
  if (session.route === 'gateway') {
    const { baseUrl, apiKey } = gatewayConnection(config);
    const { id: modelId, decision, ...facts } = await gatewayModelFacts(session, config);
    // A decision model takes typed questions, not a chat: the same loop, fed
    // by the decisions door (decisions-model-client.ts). Only a named model
    // can be one; Automatic is always a chat model.
    if (decision && session.model) {
      // Free text a decision cannot write (a query, an address in prose) comes from one small chat step on the
      // Gateway's free capacity only, and only for tools that read or fetch (decisions-writer.ts).
      const writer = gatewayModelClient({ baseUrl, apiKey, sessionId: session.id, vision: true, subscriptions: gatewaySubscriptionsOn(config), internal: { feature: sessionGatewayFeature(), subsidizedOnly: true } });
      return new DecisionModelClient({
        baseUrl, apiKey, model: session.model, sessionId: session.id,
        feature: sessionGatewayFeature(),
        acceptsImages: writer.acceptsImages, writer: chatWriter(writer), writable: writableTools(defaultTools()), finisher: chatFinisher(writer),
      });
    }
    return gatewayModelClient({
      baseUrl, apiKey, sessionId: session.id, ...(session.model ? { model: session.model } : {}), ...facts,
      options: gatewayStepOptions(session, modelId), subscriptions: gatewaySubscriptionsOn(config),
      // The user's own turn (or the work the launching process names); ClikCode's work on it (a sub-agent) re-tags the client (ModelClient.forFeature).
      internal: { feature: sessionGatewayFeature() },
    });
  }
  if (session.route === 'clikcode-local') {
    // Every process that may take a lease lets go of it on exit, so a
    // headless send's model does not wait for the supervisor's next sweep.
    releaseLocalModelsOnExit();
    // Joining a running server is a health check; only a cold start pays
    // for the download, the load and the one-time measurement.
    const endpoint = await ensureLocalModel({
      ...(session.model ? { modelId: session.model } : {}), sessionId: session.id,
      ...(local.progress ? { progress: local.progress } : {}),
      ...(local.forTurn ? { forTurn: true } : {}),
    });
    if (endpoint.notice) diagnostic('local-model.notice', endpoint.notice);
    // A session with no pick runs what the engine chose; recording it keeps
    // later turns on the same model (another session's pick changes the
    // engine's default) and lets the status line name it. Persisted with
    // the turn's own state write.
    if (!session.model) session.model = endpoint.model;
    return new OpenAIModelClient({
      // The engine's URL ends in /v1 and the client appends /v1 itself.
      baseUrl: endpoint.baseUrl.replace(/\/v1\/?$/, ''), model: endpoint.model,
      contextWindow: endpoint.contextWindow, label: LOCAL_MODEL_LABEL,
      // The cache is part of the local-turn contract, not a server default:
      // unchanged history should be read once, on every supported machine.
      body: { cache_prompt: true },
      ...(endpoint.promptPerSecond ? { promptPerSecond: endpoint.promptPerSecond } : {}),
      // What a conversation carried in may hold: what this model reads in about two minutes, not what its window could carry.
      ...(localReadableTokens(endpoint.promptPerSecond) ? { readableTokens: localReadableTokens(endpoint.promptPerSecond)! } : {}),
    });
  }
  throw new Error(`a ${session.route} session runs a vendor harness, not ClikCode's own agent`);
}
