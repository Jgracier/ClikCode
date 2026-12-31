/** The models ClikDeploy Gateway offers this account, for choosing one.
 *
 * The Gateway owns the list (`GET /v1/models`, OpenAI's model list): one entry per model, whichever of its providers serves it. Choosing
 * one stores its id on the session and sends it as `model` with every step;
 * the Gateway serves that model from its cheapest provider and never swaps in
 * a different one. No choice (`null`) sends `auto`: the Gateway picks. */

import { quiet } from '../runtime/lifecycle-log.js';
import Conf from 'conf';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { withoutFreeTag } from '../harness/model-label.js';
import { stateDirectory } from '../session/store/paths.js';
import { gatewayConnection } from '../platform/gateway-connection.js';
import { CLIKCODE_USER_AGENT } from '../version.js';
import { gatewaySubscriptionsOn, subscriptionsHeader } from '../platform/gateway.js';

/** One provider that serves a model, as the Gateway tells the super admin: its tier, and what it has and has done for THIS model.
 * Each fact is absent where the Gateway does not know it (never shown as zero). */
export interface GatewayModelSource {
  id: string;
  access: GatewayAccess;
  /** The free allowance as the Gateway has it written down for this provider: a sentence, with where it was read. */
  terms?: { text: string; evidence?: string };
  creditUsd?: number;
  /** About this many tokens of this model its credit buys at the list price (3 input to 1 output). */
  tokensEstimated?: number;
  /** Last 7 days: attempts made for this model, and the share that served (0..1). */
  attempts7d?: number;
  successRate7d?: number;
  /** serving | idle | held | no-credit | down. */
  status?: string;
}

interface GatewayModel {
  id: string;
  /** A decision model (the Gateway's `type: 'decision'`): it takes typed
   * questions over evidence, not a chat. Choosing one runs the agent loop
   * through the decisions door (agent/models/decisions-model-client.ts). */
  decision?: boolean;
  /** The lab that made it (`anthropic`, `meta`), as the Gateway names it; absent when unknown. Never who serves it. */
  maker?: string;
  contextWindow?: number;
  /** Takes images beside text: ClikCode sends a message's images to it. */
  vision?: boolean;
  /** A reasoning model: /effort changes how hard it thinks. */
  reasoning?: boolean;
  /** The most it writes in one answer. */
  maxOutput?: number;
  /** Its fastest provider's measured generation rate. */
  tokensPerSecond?: number;
  /** What a call costs this account, $ per 1M tokens: the full price, the
   * discount in force, and the price charged. Absent when the account is not
   * charged (unlimited) or the Gateway predates prices. */
  price?: GatewayModelPrice;
  /** What kind of model the Gateway says it is, from `tags` on its list entry. Searchable in /model: the tag is in the row. */
  tags?: string[];
  /** Which tier the Gateway serves it from right now. Sent to the super admin
   * only: everyone else sees the model alone. */
  access?: GatewayAccess;
  /** The funded sources that can serve it, in the order the Gateway tries them. Sent to the super admin only: they choose one after
   * the model. Everyone else is routed by the Gateway and never sees one. */
  sources?: GatewayModelSource[];
  /** One of the user's own models: one they run on ClikDeploy compute (GPUs they rent, or their own
   * server), not charged per token. `asleep` and `starting` ones are chosen like any other: the first
   * message waits for the model to come up (agent/turn-model-step.ts waitForModelStart).
   * `tools` false: the runtime it was started on cannot answer tool calls for it. */
  own?: { state: 'running' | 'asleep' | 'starting' | 'failed'; detail?: string; tools: boolean; /** The model the deployment serves: the list id is an opaque deployment id. */ modelId?: string };
}

type GatewayAccess = 'subscription' | 'free' | 'credit' | 'paid';
const ACCESS = new Set<string>(['subscription', 'free', 'credit', 'paid']);

/** A model as a row names it: `claude-opus-5-5 (subscription)` where the Gateway says which tier serves it. */
export function gatewayModelLabel(model: GatewayModel): string {
  if (model.own?.modelId) return `${withoutFreeTag(model.own.modelId)} (Hosted AI)`;
  const name = withoutFreeTag(model.id);
  return model.decision ? `${name} (decision)` : model.access && model.access !== 'paid' ? `${name} (${model.access})` : name;
}

const MAKER_NAMES: Readonly<Record<string, string>> = {
  openai: 'OpenAI', xai: 'xAI', zai: 'Z.ai', ibm: 'IBM', bytedance: 'ByteDance', nousresearch: 'Nous Research',
  inclusionai: 'inclusionAI', aionlabs: 'AionLabs', 'nex-agi': 'Nex AGI', 'nomic-ai': 'Nomic', deepseek: 'DeepSeek',
  minimax: 'MiniMax', moonshot: 'Moonshot AI', thinkingmachines: 'Thinking Machines', sao10k: 'Sao10K', nvidia: 'NVIDIA',
};

/** The group of the user's own models in a list: first, above every maker. */
const OWN_MODELS_GROUP = 'Your models';
/** The operator's private endpoint's models: the Gateway tags them `private` for the super admin alone. */
const PRIVATE_MODELS_GROUP = 'Private · only your account';

/** Where a model sits in a list of models: the user's own, its maker's name, or "Other". */
export function gatewayMakerName(model: GatewayModel): string {
  if (model.tags?.includes('private')) return PRIVATE_MODELS_GROUP;
  if (model.own) return OWN_MODELS_GROUP;
  const maker = model.maker;
  if (!maker) return 'Other';
  return MAKER_NAMES[maker] ?? maker.replace(/(^|[-_ ])(\w)/g, (_m, space: string, letter: string) => `${space ? ' ' : ''}${letter.toUpperCase()}`);
}

/** The models ordered by maker (the private ones first, then the user's own, then A to Z, Other last), each group in the list's own order. */
export function gatewayModelsByMaker(models: readonly GatewayModel[]): GatewayModel[] {
  const key = (model: GatewayModel): string => (model.tags?.includes('private') ? '\u0000' : model.own ? '' : model.maker ? gatewayMakerName(model).toLowerCase() : '\uffff');
  return [...models].sort((left, right) => key(left).localeCompare(key(right)));
}

interface GatewayModelPrice {
  full: { inMTok: number; outMTok: number };
  discountPercent: number;
  charged: { inMTok: number; outMTok: number };
}

/** What the Gateway says about Auto itself. Never which model it picks:
 * the Gateway does not say, and the client must not show or lean on it. */
interface GatewayAutoFacts { contextWindow?: number; maxOutput?: number; vision?: boolean }

export interface GatewayModelList {
  /** The facts the Gateway lists for `auto`; null from a Gateway that lists none. */
  auto: GatewayAutoFacts | null;
  models: GatewayModel[];
  /** The super admin's subscription switch (subscriptions.ts), as the list was asked for. Absent for
   * everyone else: its presence is what shows the switch. */
  subscriptions?: boolean;
  /** Speech-to-text models (`/v1/audio/transcriptions`), with the tier that serves each. Not chat models, so never
   * in `models`; the captcha solver's audio challenges choose from these. */
  speech?: Array<{ id: string; access?: GatewayAccess }>;
}

export interface GatewayUncensoredConsent {
  version: string;
  terms: string;
  accepted: boolean;
  acceptedAt: string | null;
}

/** Read the current, account-scoped uncensored-model agreement from the Gateway. */
async function uncensoredConsentRequest(
  options: { config?: Conf; fetchImpl?: typeof fetch; timeoutMs?: number },
  version?: string,
): Promise<GatewayUncensoredConsent> {
  const { baseUrl, apiKey } = gatewayConnection(options.config ?? new Conf({ projectName: 'clikcode', configFileMode: 0o600 }));
  const response = await (options.fetchImpl ?? fetch)(`${baseUrl}/v1/uncensored-consent`, {
    ...(version !== undefined ? { method: 'POST', body: JSON.stringify({ accepted: true, version }) } : {}),
    headers: {
      authorization: `Bearer ${apiKey}`, accept: 'application/json', 'user-agent': CLIKCODE_USER_AGENT,
      ...(version !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    signal: AbortSignal.timeout(options.timeoutMs ?? MODELS_TIMEOUT_MS),
  });
  // A Gateway that answers with something other than JSON (an error page) has no body to read.
  const body = (await response.json().catch(quiet('gateway/uncensored-consent')) ?? {}) as Partial<GatewayUncensoredConsent> & { error?: { message?: string } };
  if (!response.ok || typeof body.version !== 'string' || typeof body.terms !== 'string' || typeof body.accepted !== 'boolean') {
    throw new Error(body.error?.message ?? `the ClikDeploy Gateway did not return the agreement (HTTP ${response.status})`);
  }
  return { version: body.version, terms: body.terms, accepted: body.accepted, acceptedAt: typeof body.acceptedAt === 'string' ? body.acceptedAt : null };
}

export function gatewayUncensoredConsent(options: { config?: Conf; fetchImpl?: typeof fetch; timeoutMs?: number } = {}): Promise<GatewayUncensoredConsent> {
  return uncensoredConsentRequest(options);
}

/** Record an explicit acceptance of exactly the agreement version just shown to the user. */
export function acceptGatewayUncensoredTerms(version: string, options: { config?: Conf; fetchImpl?: typeof fetch; timeoutMs?: number } = {}): Promise<GatewayUncensoredConsent> {
  return uncensoredConsentRequest(options, version);
}

/** One row's detail: the model's token price, then what it can do beyond
 * text (images, reasoning) and how fast it answers. Which of the Gateway's
 * providers serves it, and on what terms, is the Gateway's own decision (the
 * cheapest available) and not the user's concern. */
export function gatewayModelDetail(model: GatewayModel): string {
  if (model.own) {
    return [
      model.own.state === 'asleep' ? 'asleep: wakes when used (a few minutes)' : model.own.state === 'failed' ? `failed${model.own.detail ? `: ${model.own.detail}` : ''}` : model.own.state === 'starting' ? 'starting' : 'running',
      'on your compute, no per-token charge',
      model.own.tools ? '' : 'no tool calls',
    ].filter(Boolean).join(' · ');
  }
  // A phone row has room for little: the tag and the price. What a model can do (images, reasoning,
  // speed) is not what picks it, so it is left off rather than cut off.
  return [
    model.tags?.includes('private') ? 'private' : '',
    model.tags?.includes('abliterated') ? 'abliterated' : '',
    model.tags?.includes('uncensored') ? 'uncensored' : '',
    model.price ? gatewayPriceLabel(model.price, false) : '',
  ].filter(Boolean).join(' · ');
}

/** `$4/$20 per 1M`, or with a discount `$4/$20 → $3/$15 per 1M (25% off)`: input/output. */
export function gatewayPriceLabel(price: GatewayModelPrice, unit = true): string {
  const money = (n: number) => `$${Number(n.toFixed(n < 1 ? 3 : 2))}`;
  const pair = (rate: { inMTok: number; outMTok: number }) => `${money(rate.inMTok)}/${money(rate.outMTok)}`;
  const full = pair(price.full);
  const charged = pair(price.charged);
  const per = unit ? ' per 1M' : '';
  if (price.discountPercent <= 0 || charged === full) return `${charged}${per}`;
  return `${full} → ${charged}${per} (${price.discountPercent}% off)`;
}

const TTL_MS = 60_000;
const MODELS_TIMEOUT_MS = 15_000;
/** One list per lane: the picker's (the user's switch) and the subscriptions lane internal work asks on (captcha votes). */
const cachedByLane = new Map<boolean, { baseUrl: string; auth: string; at: number; list: GatewayModelList }>();

/** The model list includes account-specific access and prices. Keep a digest,
 * never the credential itself, beside its cache entry. */
function authDigest(apiKey: string): string {
  return createHash('sha256').update(apiKey).digest('hex');
}

/** The last list this machine received, kept on disk so /model opens at once
 * and refreshes in place instead of waiting on the Gateway. */
function diskCachePath(): string {
  return join(stateDirectory(), 'cache', 'gateway-models.json');
}

/** The last list received from `baseUrl`, however old, or undefined. */
export async function savedGatewayModels(options: { config?: Conf } = {}): Promise<GatewayModelList | undefined> {
  const config = options.config ?? new Conf({ projectName: 'clikcode', configFileMode: 0o600 });
  const { baseUrl, apiKey } = gatewayConnection(config);
  try {
    const saved = JSON.parse(await readFile(diskCachePath(), 'utf8')) as { baseUrl?: string; auth?: string; subscriptions?: boolean; list?: GatewayModelList };
    // A list asked for with the other switch position is another list (subscription models or not).
    const sameSwitch = (saved.subscriptions ?? true) === gatewaySubscriptionsOn(config);
    return saved.baseUrl === baseUrl && saved.auth === authDigest(apiKey) && sameSwitch && Array.isArray(saved.list?.models) ? saved.list : undefined;
  } catch {
    // fail-open-ok: no saved list (first use, or unreadable) means the picker waits for the Gateway, as before.
    return undefined;
  }
}

async function saveGatewayModels(baseUrl: string, auth: string, subscriptions: boolean, list: GatewayModelList): Promise<void> {
  const file = diskCachePath();
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify({ baseUrl, auth, subscriptions, at: Date.now(), list }), { mode: 0o600 });
}

/** One model however it is spelled: `claude-opus-5-5` and `claude-opus-5.5` (case, `.`, `_` folded). */
export function sameGatewayModel(a: string, b: string): boolean {
  const fold = (id: string) => id.trim().toLowerCase().split('/').pop()!.replace(/[._]/g, '-');
  return fold(a) === fold(b);
}

/**
 * The Gateway's own spelling of a model an agent pinned in another: the agent record says `subq-savant-1-5`, the Gateway lists
 * `subq-savant-1.5`, and the harness checks the id it is handed against the Gateway's model lookup, which knows only the listed one.
 * Exact up to spelling, never a nearer model: an id the list does not hold comes back as it was.
 */
export function gatewayModelSpelling(models: readonly GatewayModel[], id: string): string {
  return models.find((model) => model.id === id)?.id ?? models.find((model) => sameGatewayModel(model.id, id))?.id ?? id;
}

/**
 * The model a typed word names in the Gateway's list: the id itself, however spelled; else the
 * newest model whose name holds every word (`opus` → `claude-opus-5.5`, ahead of `claude-opus-5`
 * and of its dearer `-fast` lane). Undefined when nothing holds them.
 */
export function gatewayModelForWord(models: readonly GatewayModel[], value: string): GatewayModel | undefined {
  const exact = models.find((model) => sameGatewayModel(model.id, value));
  if (exact) return exact;
  const words = value.trim().toLowerCase().split(/[\s-]+/).filter(Boolean);
  const parts = (id: string) => id.toLowerCase().split(/[-._/:\s]+/);
  const holding = models.filter((model) => words.every((word) => parts(model.id).includes(word)));
  const version = (id: string) => parts(id).filter((part) => /^\d+$/.test(part)).map(Number);
  const newer = (a: GatewayModel, b: GatewayModel): number => {
    const x = version(a.id);
    const y = version(b.id);
    for (let i = 0; i < Math.max(x.length, y.length); i += 1) if ((y[i] ?? -1) !== (x[i] ?? -1)) return (y[i] ?? -1) - (x[i] ?? -1);
    return Number(parts(a.id).includes('fast')) - Number(parts(b.id).includes('fast'));
  };
  return [...holding].sort(newer)[0];
}

export function isAutomaticModelWord(value: string): boolean {
  return /^(auto|automatic|default|gateway)$/i.test(value.trim());
}

export async function gatewayModels(
  options: { config?: Conf; fetchImpl?: typeof fetch; fresh?: boolean; timeoutMs?: number; /** The lane to list: the user's switch unless given. Internal work that runs on the subscriptions lane (captcha votes) lists that lane, or its seats are chosen from a list its calls never use. */ subscriptions?: boolean } = {},
): Promise<GatewayModelList> {
  const config = options.config ?? new Conf({ projectName: 'clikcode', configFileMode: 0o600 });
  const { baseUrl, apiKey } = gatewayConnection(config);
  const auth = authDigest(apiKey);
  const subscriptions = options.subscriptions ?? gatewaySubscriptionsOn(config);
  // Only the picker's own lane is saved to disk and offered when the Gateway does not answer.
  const pickerLane = subscriptions === gatewaySubscriptionsOn(config);
  const cached = cachedByLane.get(subscriptions);
  if (!options.fresh && cached && cached.baseUrl === baseUrl && cached.auth === auth && Date.now() - cached.at < TTL_MS) return cached.list;
  let response: Response;
  let body: { data?: unknown; error?: unknown; clikcode?: { subscriptions?: unknown } } | undefined;
  try {
    // Bounded: a Gateway that accepts the connection and never answers must not hold /model, or a turn's first image, forever.
    const signal = AbortSignal.timeout(options.timeoutMs ?? MODELS_TIMEOUT_MS);
    response = await (options.fetchImpl ?? fetch)(`${baseUrl}/v1/models`, {
      headers: { authorization: `Bearer ${apiKey}`, accept: 'application/json', 'user-agent': CLIKCODE_USER_AGENT, ...subscriptionsHeader(subscriptions) },
      signal,
    });
    body = await response.json().catch(quiet('gateway/models')) as typeof body;
  } catch (error) {
    // A Gateway that does not answer in time: the last list received is better than none.
    const saved = pickerLane ? await savedGatewayModels({ config }) : undefined;
    if (saved) return saved;
    throw error;
  }
  if (!response.ok || !Array.isArray(body?.data)) {
    // A Gateway that predates its OpenAI-compatible API answers 404.
    const error = body?.error;
    const message = typeof error === 'string' ? error : error && typeof error === 'object' && typeof (error as { message?: unknown }).message === 'string' ? (error as { message: string }).message : undefined;
    const reason = message ?? (response.status === 404 ? 'this Gateway does not offer a model choice yet' : `HTTP ${response.status}`);
    throw Object.assign(new Error(`ClikDeploy Gateway models: ${reason}`), { statusCode: response.status });
  }
  const switchState = body.clikcode?.subscriptions;
  const list = { ...fromOpenAIModelList(body.data), ...(typeof switchState === 'boolean' ? { subscriptions: switchState } : {}) };
  cachedByLane.set(subscriptions, { baseUrl, auth, at: Date.now(), list });
  // fail-open-ok: a list that cannot be saved still answers this request; only the next instant open is lost.
  if (pickerLane) await saveGatewayModels(baseUrl, auth, subscriptions, list).catch(quiet('gateway/models'));
  return list;
}

/** The id the Gateway takes for "you choose". */
const GATEWAY_AUTO_MODEL = 'auto';

/** OpenAI's model list, as the Gateway sends it, to the list ClikCode shows:
 * `auto` is not a row: it supplies the facts Auto runs under. */
export function fromOpenAIModelList(data: readonly unknown[]): GatewayModelList {
  let auto: GatewayAutoFacts | null = null;
  const models: GatewayModel[] = [];
  const speech: Array<{ id: string; access?: GatewayAccess }> = [];
  for (const raw of data) {
    if (!raw || typeof raw !== 'object') continue;
    const entry = raw as {
      id?: unknown; owned_by?: unknown; root?: unknown; type?: unknown; access?: unknown; context_length?: unknown; max_output_tokens?: unknown; tokens_per_second?: unknown;
      capabilities?: { vision?: unknown; reasoning?: unknown; tools?: unknown }; pricing?: Record<string, unknown>; tags?: unknown; sources?: unknown;
      deployment?: { state?: unknown; modelId?: unknown; detail?: unknown };
    };
    if (typeof entry.id !== 'string' || !entry.id) continue;
    if (typeof entry.type === 'string' && /transcri|speech|stt|audio/i.test(entry.type)) {
      speech.push({ id: entry.id, ...(typeof entry.access === 'string' && ACCESS.has(entry.access) ? { access: entry.access as GatewayAccess } : {}) });
      continue;
    }
    // Media and embedding models share this list; chat models run a conversation, and decision models
    // run the same loop through the decisions door. Everything else cannot run a turn here.
    if (entry.type !== undefined && entry.type !== 'chat' && entry.type !== 'decision') continue;
    if (entry.id === GATEWAY_AUTO_MODEL) {
      const contextWindow = typeof entry.context_length === 'number' && entry.context_length > 0 ? entry.context_length : undefined;
      const maxOutput = typeof entry.max_output_tokens === 'number' && entry.max_output_tokens > 0 ? entry.max_output_tokens : undefined;
      auto = {
        ...(contextWindow ? { contextWindow } : {}),
        ...(maxOutput ? { maxOutput } : {}),
        ...(entry.capabilities?.vision === true ? { vision: true } : {}),
      };
      continue;
    }
    // One of the user's own models (owned_by self-hosted, with its deployment's state).
    if (entry.owned_by === 'self-hosted' && entry.deployment && typeof entry.deployment === 'object') {
      const state = entry.deployment.state === 'asleep' || entry.deployment.state === 'starting' ? entry.deployment.state : entry.deployment.state === 'running' ? 'running' : 'failed';
      models.push({
        id: entry.id,
        own: { state, ...(typeof entry.deployment.detail === 'string' ? { detail: entry.deployment.detail } : {}), tools: entry.capabilities?.tools !== false, ...(typeof entry.deployment.modelId === 'string' && entry.deployment.modelId ? { modelId: entry.deployment.modelId } : {}) },
        ...(typeof entry.context_length === 'number' && entry.context_length > 0 ? { contextWindow: entry.context_length } : {}),
      });
      continue;
    }
    const pricing = entry.pricing;
    const num = (key: string) => (typeof pricing?.[key] === 'number' ? pricing[key] as number : undefined);
    const charged = { inMTok: num('input_per_mtok'), outMTok: num('output_per_mtok') };
    models.push({
      id: entry.id,
      ...(entry.type === 'decision' ? { decision: true } : {}),
      ...(typeof entry.owned_by === 'string' && entry.owned_by && entry.owned_by !== 'clikdeploy' ? { maker: entry.owned_by } : {}),
      ...(typeof entry.access === 'string' && ACCESS.has(entry.access) ? { access: entry.access as GatewayAccess } : {}),
      ...(Array.isArray(entry.sources)
        ? (() => {
            const sources = entry.sources.flatMap((item): GatewayModelSource[] => {
              const source = item as { id?: unknown; access?: unknown; credit_usd?: unknown; tokens_estimated?: unknown; attempts_7d?: unknown; success_rate_7d?: unknown; status?: unknown; terms?: unknown } | null;
              if (!(typeof source?.id === 'string' && source.id && typeof source.access === 'string' && ACCESS.has(source.access))) return [];
              const count = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined);
              const creditUsd = count(source.credit_usd);
              const tokensEstimated = count(source.tokens_estimated);
              const attempts7d = count(source.attempts_7d);
              const successRate7d = count(source.success_rate_7d);
              const terms = source.terms as { text?: unknown; evidence?: unknown } | null | undefined;
              return [{
                id: source.id,
                access: source.access as GatewayAccess,
                ...(typeof terms?.text === 'string' && terms.text ? { terms: { text: terms.text, ...(typeof terms.evidence === 'string' && terms.evidence ? { evidence: terms.evidence } : {}) } } : {}),
                ...(creditUsd !== undefined ? { creditUsd } : {}),
                ...(tokensEstimated !== undefined ? { tokensEstimated } : {}),
                ...(attempts7d !== undefined ? { attempts7d } : {}),
                ...(successRate7d !== undefined ? { successRate7d } : {}),
                ...(typeof source.status === 'string' && source.status ? { status: source.status } : {}),
              }];
            });
            return sources.length ? { sources } : {};
          })()
        : {}),
      ...(Array.isArray(entry.tags) && entry.tags.some((tag) => typeof tag === 'string') ? { tags: entry.tags.filter((tag): tag is string => typeof tag === 'string') } : {}),
      ...(typeof entry.context_length === 'number' && entry.context_length > 0 ? { contextWindow: entry.context_length } : {}),
      ...(entry.capabilities?.vision === true ? { vision: true } : {}),
      ...(entry.capabilities?.reasoning === true ? { reasoning: true } : {}),
      ...(typeof entry.max_output_tokens === 'number' && entry.max_output_tokens > 0 ? { maxOutput: entry.max_output_tokens } : {}),
      ...(typeof entry.tokens_per_second === 'number' && entry.tokens_per_second > 0 ? { tokensPerSecond: entry.tokens_per_second } : {}),
      ...(charged.inMTok !== undefined && charged.outMTok !== undefined
        ? {
            price: {
              full: { inMTok: num('full_input_per_mtok') ?? charged.inMTok, outMTok: num('full_output_per_mtok') ?? charged.outMTok },
              discountPercent: num('discount_percent') ?? 0,
              charged: { inMTok: charged.inMTok, outMTok: charged.outMTok },
            },
          }
        : {}),
    });
  }
  return { auto, models, ...(speech.length ? { speech } : {}) };
}

/** The model a Gateway session shows on screen: a private deployment is stored under an opaque list id, so show the
 * model it serves (from the list in memory), never the id. */
export function gatewaySessionModelLabel(modelId: string): string {
  if (!modelId.startsWith('private-deployment:')) return modelId;
  const served = [...cachedByLane.values()].map(entry => entry.list.models.find(model => model.id === modelId)?.own?.modelId).find(Boolean);
  return served ? `${withoutFreeTag(served)} (Hosted AI)` : 'Hosted AI model';
}

/** Test seam. */
export function resetGatewayModelCache(): void {
  cachedByLane.clear();
}
