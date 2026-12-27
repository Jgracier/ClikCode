/** CAPTCHA picture questions use the initiating chat's subscription models and
 * the explicitly subsidized Gateway roster. Gateway candidates are discovered
 * once per solve by human-check-hands.ts; no metered Gateway source is allowed.
 *
 * One shape throughout: a small roster of models is asked the same question at once, each answer is parsed, and an
 * answer counts only when voters agree. Waiting stops as soon as enough of them do, so the slowest model never
 * holds a puzzle up. */
import { fallback, quiet, swallowed } from '../../runtime/lifecycle-log.js';
import type { ImageInput, ModelClient } from '../model-client.js';
import type { GatewayModelList } from '../../gateway/models.js';
import { gatewayFeatureHeaders } from '../../gateway/feature-tag.js';

// ── who is asked ────────────────────────────────────────────────────────────────────────────────────────────────

export type Roster = 'tile' | 'click' | 'order' | 'text';
const VOTERS = 3;
/** Allow the native batch's 90-second deadline to expire before the outer vote.
 * A timed-out request yields its seat without disabling the model for later puzzles. */
export const VOTE_MS = 100_000;
/** A grid square's yes/no starts with this many voters: two that agree decide it, exactly as two of three did, so the third is
 * asked only when they differ, one fails, or they are slow (HEDGE_MS). Grids are nearly all of a run's asks. */
const LEAD_VOTERS = 2;
export const HEDGE_MS = 8_000;
/** When the third seat is a Gateway model, it is also asked this long after the first leader answers while the other leader still has
 * not. All three asked at once (3ea1ec35) cut a 12 s tail, but every square then fired a third Gateway request that the two quick leaders
 * nearly always settled first: on 2026-12-09 about a third of the solver's ~27,000 Gateway asks were cancelled seconds in, which the
 * Gateway logs as client aborts mid-fallback. Leaders answer in 1-2.5 s at the median (AiGatewayAttempt p50, 2026-12-09). */
export const GATEWAY_HEDGE_MS = 1_000;
/** The most asks one run may make. Of 193 cleared reCAPTCHA runs (2026-11-14 to 26, three voters a square) the largest took 409
 * asks, about 300 with two; failed ones ran to 649. */
export const MAX_ASKS = 300;
/** This many questions in a row that fewer than two voters answered: voting is not working (no quota, no listed voter), and no
 * further ask can produce an agreed answer. */
export const DEAD_QUESTIONS = 8;


/** What one solver run asked of the models: how many asks went to which model, how each voter sided with the
 * answer that was given, and the hard questions themselves (for the tally and the stored answer set). */
export interface AskMeter {
  asks: number;
  /** Asks cancelled because the vote settled without them (the Gateway sees each as a client abort). */
  cancelled: number;
  /** Questions in a row that fewer than two voters answered (DEAD_QUESTIONS). */
  dead: number;
  unavailable?: string;
  models: Record<string, number>;
  /** Voters the Gateway refused for want of a subsidized source, by model (CAPTCHA_SUBSIDIZED_ONLY). */
  unsubsidized?: Record<string, number>;
  votes: Array<{ roster: Roster; model: string; withWinner: boolean }>;
  samples: Array<{ roster: Roster; text: string; images: ImageInput[]; answers: Record<string, string> }>;
}
export const newMeter = (): AskMeter => ({ asks: 0, cancelled: 0, dead: 0, models: {}, votes: [], samples: [] });
/** Why a run should put no more questions to the voters, or undefined while it should go on. */
export function askingStopped(meter: AskMeter | undefined): string | undefined {
  if (!meter) return undefined;
  if (meter.unavailable) return meter.unavailable;
  if (meter.dead >= DEAD_QUESTIONS) return `the voting models are not answering (${meter.dead} questions in a row without two answers)`;
  return meter.asks >= MAX_ASKS ? `the run reached its limit of ${MAX_ASKS} model asks` : undefined;
}

/** `order`: the roster's models in the order measured on this machine (captcha-log.ts voterOrder), when known.
 * `meter`: where to count the asks. The rest are seams for tests: fake voters, a fixed clock, a signal. */
export interface AskOptions { signal?: AbortSignal; /** How long the leading voters have before the third is asked too (HEDGE_MS; a seam for tests). */ hedgeMs?: number; /** GATEWAY_HEDGE_MS (a seam for tests). */ gatewayHedgeMs?: number; /** One voter's time limit per answer (VOTE_MS; a seam for tests). */ voteMs?: number; modelClientsOf?: () => Promise<ModelClient[]>; /** Named voters, best first, in place of the roster (a seam for tests of who sits in and who stands in). */ voters?: () => Promise<Voter[]>; now?: () => number; meter?: AskMeter; order?: Partial<Record<Roster, readonly string[]>>;
  /** Native subscription voters (a test seam). */
  seats?: { subscription?: () => Promise<Voter[]>; gateway?: (roster: Roster) => Promise<Voter[]> } }

/** A grid square's yes/no is asked with a short answer. Measured on 48 hand-labelled squares (2026-11-26, gemma-4-26b,
 * nemotron-3.5-super-vl, hy4-flash): every square answered, 46 to 47 right, 2 output tokens and half the time. With reasoning on
 * under the old 300-token cap, two of those models gave no answer to a quarter of them (30% of all votes in production ran to the cap). */
/** Room for a model whose reasoning cannot be turned off to still reach its one word; unused otherwise. */
const TILE_MAX_TOKENS = 1_500;

export interface Voter { name: string; key?: string; client: ModelClient }

/** Every seat is served subsidized-only (X-ClikDeploy-Spend: subsidized): from provider credit, a subscription or a free tier, never a
 * metered key. The owner's rule: internal work spends no unsubsidized money. MEASURED 2026-12-09: qwen3.6-35b-a3b (Scaleway) and
 * gemma-4-26b-a4b (Scaleway, Cloudflare) made ~85k of the solver's calls in 3 days, metered ($22.65); they are off the roster.
 * Each one below read a stored text captcha through the Gateway with the header (2026-12-09, AiGatewayAttempt): gpt-4.1-mini on
 * Microsoft Foundry credit (2.7 s; 95.3% of 1,963 tile votes), nemotron-3.5-super-vl-120b-a12b on NVIDIA's free tier (2.7 s; 96.5% of
 * 12,322 as nemotron-3.5-super-vl), qwen4-35b-a3b on ModelScope's free tier (25 s with reasoning; listed without vision, yet read it),
 * gemma-4-31b on Google's free tier (49 s: last). qwen4-max (98.0% of 2,458) and glm-5.3-flash (97.2% of 4,301) are on the OpenCode Go
 * subscription, held until its weekly allowance resets; they sit out until then. gpt-5.2 (Foundry credit) declined the captcha.
 * The first three that can answer vote, the others stand in for one that fails. Others are chosen by `--captcha-voters`,
 * CLIKCODE_CAPTCHA_GATEWAY_VOTERS or the captchaVoters setting (gatewayVoterNames); `none` or an empty env value turns the seats off. */
export const GATEWAY_VOTERS = ['qwen4-max', 'gpt-4.1-mini', 'nemotron-3.5-super-vl-120b-a12b', 'qwen4-35b-a3b', 'glm-5.3-flash', 'gemma-4-31b'] as const;
/** Voters ask with X-ClikDeploy-Spend: subsidized. A refused voter (no subsidized source left) sits out an hour (benchFor), is counted
 * (unsubsidizedRefusals, the run's meter) and written to the lifecycle log, which `clikcode logs check` reports. Never a metered fallback. */
export const CAPTCHA_SUBSIDIZED_ONLY = true;
/** Never served by OpenRouter: its free daily allowance is for agents and chat, which one captcha run drained (2026-11-26). */
const IGNORED_PROVIDERS = ['openrouter'] as const;
const gatewayClients = new Map<string, Promise<ModelClient>>();
/** The env variable a run's choice of Gateway voters travels in (`--captcha-voters` sets it for its process). */
export const GATEWAY_VOTERS_ENV = 'CLIKCODE_CAPTCHA_GATEWAY_VOTERS';
const VOTER_NAME = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$/;
/** A voter list as written: comma-separated model names, `none` (or nothing) for no Gateway voters. Throws on a name that cannot be one. */
export function parseVoterList(text: string, what = '--captcha-voters'): string[] {
  const value = text.trim();
  if (!value || value.toLowerCase() === 'none') return [];
  const names = [...new Set(value.split(',').map(name => name.trim()).filter(Boolean))];
  const bad = names.filter(name => !VOTER_NAME.test(name) || name.toLowerCase() === 'none');
  if (bad.length) throw new Error(`${what}: ${bad.map(name => JSON.stringify(name)).join(', ')} ${bad.length === 1 ? 'is not a model name' : 'are not model names'} (comma list of Gateway models, or none).`);
  return names;
}
/** Which Gateway models vote, in order: CLIKCODE_CAPTCHA_GATEWAY_VOTERS (set by `--captcha-voters`; empty or `none`: no seats), else the
 * `captchaVoters` computer setting, else the current subsidized vision models from the Gateway catalog. */
export async function gatewayVoterNames(stateDir?: string, measuredOrder: readonly string[] = []): Promise<{ names: string[]; from: 'option' | 'setting' | 'default' }> {
  const named = process.env[GATEWAY_VOTERS_ENV];
  if (named !== undefined) return { names: parseVoterList(named, GATEWAY_VOTERS_ENV), from: 'option' };
  const [{ computerTunable }, { stateDirectory }] = await Promise.all([import('./settings.js'), import('../../session/store/paths.js')]);
  const setting = (await computerTunable(stateDir ?? stateDirectory(), 'captchaVoters')).trim();
  if (setting) return { names: parseVoterList(setting, 'captchaVoters'), from: 'setting' };
  // The list is account-scoped and the available sources change as credit, free
  // allowances and providers change. A hard-coded model can remain in /v1/models
  // while no subsidized source can serve it; the spend guard then refuses every
  // vote. Use the Gateway's current source inventory when it exposes one.
  try {
    const { gatewayModels } = await import('../../gateway/models.js');
    const list = await gatewayModels({ subscriptions: true });
    return { names: subsidizedVisionVoters(list, GATEWAY_VOTERS, measuredOrder), from: 'default' };
  } catch (error) {
    // A Gateway catalog outage must not prevent the computer's own subscription
    // voters from answering. No Gateway call is attempted without a fresh list.
    quiet('agent/computer/captcha-model')(`Gateway voter catalog unavailable: ${error instanceof Error ? error.message : String(error)}`);
    return { names: [], from: 'default' };
  }
}

const SUBSIDIZED_ACCESS = new Set(['subscription', 'free', 'credit']);
const MIN_RELIABILITY_SAMPLE = 8;
const MIN_RELIABILITY = 0.7;
const MAX_GATEWAY_VOTERS = GATEWAY_VOTERS.length;

/** Current model IDs safe to ask as Gateway voters: vision-capable and with a
 * currently serving credit, subscription or free source. Persisted 7-day
 * provider health excludes a source that has repeatedly failed, while small
 * samples remain eligible so a newly available model can be tried. Preferred
 * models keep their measured order; other currently safe models are reserves. */
export function subsidizedVisionVoters(list: GatewayModelList, preferred: readonly string[] = GATEWAY_VOTERS, measuredOrder: readonly string[] = []): string[] {
  const models = list.models.filter(model => model.vision === true);
  const usable = new Map<string, { score: number; attempts: number }>();
  for (const model of models) {
    if (model.sources) {
      const sources = model.sources.filter(source => SUBSIDIZED_ACCESS.has(source.access) && source.status === 'serving' && !IGNORED_PROVIDERS.includes(source.id as typeof IGNORED_PROVIDERS[number])
        && (source.attempts7d === undefined || source.attempts7d < MIN_RELIABILITY_SAMPLE || (source.successRate7d ?? 0) >= MIN_RELIABILITY));
      if (!sources.length) continue;
      usable.set(model.id, { score: Math.max(...sources.map(source => source.successRate7d ?? -1)), attempts: Math.max(...sources.map(source => source.attempts7d ?? 0)) });
    } else if (model.access && SUBSIDIZED_ACCESS.has(model.access)) {
      usable.set(model.id, { score: -1, attempts: 0 });
    }
  }
  // Site-accepted answers are the relevant accuracy signal. Prefer those
  // measured winners before the bootstrap roster, then use provider health for
  // models without enough CAPTCHA evidence.
  const ordered = [...new Set([...measuredOrder, ...preferred])].filter(id => usable.has(id));
  const seen = new Set(ordered);
  const reserves = [...usable.entries()].filter(([id]) => !seen.has(id))
    .sort((a, b) => b[1].score - a[1].score || b[1].attempts - a[1].attempts || a[0].localeCompare(b[0]));
  // poll() uses the first VOTERS as active seats and the rest as sequential
  // reserves. Keep the old roster's total budget so a large Gateway catalog
  // cannot turn one CAPTCHA round into an unbounded chain of model calls.
  return [...ordered, ...reserves.map(([id]) => id)].slice(0, MAX_GATEWAY_VOTERS);
}
export interface VoterCheck { seated: string[]; unavailable: Array<{ name: string; why: string }>; unchecked?: boolean }
/** Holds voter names to what the Gateway lists: a name it does not list is reported, never seated silently. With no list at hand
 * (the Gateway did not answer) the names stay seated and `unchecked` says so; with no Gateway connection none can be seated. */
export async function checkCaptchaVoters(names: readonly string[], list?: () => Promise<readonly { id: string }[]>): Promise<VoterCheck> {
  if (!names.length) return { seated: [], unavailable: [] };
  let models: readonly { id: string }[];
  try {
    models = await (list ?? (async () => (await import('../../gateway/models.js')).gatewayModels({ subscriptions: true }).then(l => l.models)))();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/not connected/i.test(message)) return { seated: [], unavailable: names.map(name => ({ name, why: 'ClikDeploy Gateway is not connected' })) };
    return { seated: [...names], unavailable: [], unchecked: true };
  }
  const { sameGatewayModel } = await import('../../gateway/models.js');
  const seated: string[] = [], unavailable: VoterCheck['unavailable'] = [];
  for (const name of names) {
    const listed = models.find(model => model.id === name) ?? models.find(model => sameGatewayModel(model.id, name));
    if (listed) seated.push(listed.id); else unavailable.push({ name, why: 'not listed by the Gateway' });
  }
  return { seated, unavailable };
}
export async function gatewayVoters(roster: Roster, measuredOrder: readonly string[] = []): Promise<Voter[]> {
  const { names: models } = await gatewayVoterNames(undefined, measuredOrder);
  const out: Voter[] = [];
  for (const model of models) {
    // A grid square's yes/no is asked with reasoning off: two output tokens, half the time (measured 2026-11-26).
    const quick = roster === 'tile';
    const key = `${model}${quick ? ' quick' : ''}`;
    let client = gatewayClients.get(key);
    if (!client) {
      client = (async () => {
        const [{ gatewayModelClient }, { gatewayConnection }, Conf] = await Promise.all([import('../models/for-session.js'), import('../../platform/gateway-connection.js'), import('conf').then(m => m.default)]);
        const { baseUrl, apiKey } = gatewayConnection(new Conf({ projectName: 'clikcode', configFileMode: 0o600 }));
        // Tagged so the solver's calls are counted apart from agent turns, and served subsidized-only (CAPTCHA_SUBSIDIZED_ONLY).
        return gatewayModelClient({ baseUrl, apiKey, vision: true, model, internal: { feature: 'captcha-vote', subsidizedOnly: CAPTCHA_SUBSIDIZED_ONLY }, options: { provider: { ignore: [...IGNORED_PROVIDERS] }, ...(quick ? { reasoning_effort: 'none' } : {}) } });
      })();
      gatewayClients.set(key, client);
      client.catch(() => gatewayClients.delete(key));
    }
    try { out.push({ name: model, key: `gateway:${key}`, client: await client }); }
    catch (error) { quiet('agent/computer/captcha-model')(`Gateway voter ${model} unavailable: ${error instanceof Error ? error.message : String(error)}`); }
  }
  return out;
}

/** Models that just failed (out of credit, overloaded) sit out for five minutes, so a vote is not held up -- or
 * left one voter short -- by a model that cannot answer right now. */
const benched = new Map<string, number>();
const benchReasons = new Map<string, string>();
const BENCH_MS = 5 * 60_000;
/** A refusal a few minutes will not change: out of credit (402), or no source the voter may spend serves the model (404, e.g. none
 * subsidized). Asked again every five minutes it was a refused request per seat per five minutes, for the whole run. */
const LONG_BENCH_MS = 60 * 60_000;
/** How long a voter that failed with `error` sits out. */
export function benchFor(error: unknown): number {
  const { kind, statusCode } = (error ?? {}) as { kind?: string; statusCode?: number };
  return kind === 'quota' || statusCode === 402 || statusCode === 404 || isUnsubsidizedRefusal(error) ? LONG_BENCH_MS : BENCH_MS;
}
/** A subsidized-only voter the Gateway refused because no credit, subscription or free-tier source serves it now (404
 * no_provider_matches, or the refusal's own words). */
export function isUnsubsidizedRefusal(error: unknown): boolean {
  const { statusCode, message } = (error ?? {}) as { statusCode?: number; message?: string };
  if (statusCode === 404 && /no_provider_matches|X-ClikDeploy-Spend|credit, a subscription or a free tier/i.test(message ?? '')) return true;
  // Every subsidized source it has is out of credit (a free tier's allowance spent: electron-hub ':free' answered 402 on 2026-12-09).
  return CAPTCHA_SUBSIDIZED_ONLY && statusCode === 503 && /out of credit/i.test(message ?? '');
}
/** Refusals of a subsidized-only voter in this process, by model: counted, never a metered fallback. */
export const unsubsidizedRefusals = new Map<string, number>();
/** Count and report one refusal: the run's meter, the process count, and a lifecycle line (`clikcode logs check` lists it). */
function noteUnsubsidized(name: string, error: unknown, meter: AskMeter | undefined): void {
  unsubsidizedRefusals.set(name, (unsubsidizedRefusals.get(name) ?? 0) + 1);
  if (meter) (meter.unsubsidized ??= {})[name] = (meter.unsubsidized[name] ?? 0) + 1;
  swallowed('agent/computer/captcha-unsubsidized', new Error(`captcha voter ${name} sits out: no subsidized source (${error instanceof Error ? error.message.slice(0, 160) : String(error)})`));
}
/** A model declining the task in words (some decline anything that names a captcha) rather than answering it. */
const REFUSAL = /\bI(?:'m| am)? (?:cannot|can't|can not|won't|will not|am unable|am not able|unable|not able)\b|\bprohibited\b|\b(?:against|violates?) (?:my|the|our) (?:guidelines|polic(?:y|ies)|rules)\b/i;
/** Whether a model is sitting out right now (it failed or declined lately). */
export const isBenched = (name: string, now = Date.now()): boolean => (benched.get(name) ?? 0) > now;

/** Reset transient solver failures; native routes are read from the chat each time. */
export function resetCaptchaVoters(): void { benched.clear(); benchReasons.clear(); }

export async function votersFor(roster: Roster, options: AskOptions): Promise<Voter[]> {
  if (options.voters) return options.voters();
  if (options.modelClientsOf) return (await options.modelClientsOf()).map(client => ({ name: '', client }));
  const native = options.seats?.subscription ?? (async () => (await import('./captcha-subscription.js')).subscriptionVoters());
  // Models that answer, asked first (measured 2026-12-06: this chat's Claude models decline picture captchas, and 92 of 99 reCAPTCHA picture
  // runs ended with no two voters answering). The chat's own subscription voters follow as spares. Each seat's score is kept per model name
  // (captcha-voters.json), so which ones perform best shows in the tally.
  // Gateway seats are the solver's to ask for (seats.gateway, human-check-hands.ts); a caller that seats nothing gets the chat's voters only.
  const voters = [...await (options.seats?.gateway?.(roster) ?? []), ...await native()];
  const now = (options.now ?? Date.now)();
  const measured = options.order?.[roster] ?? [];
  const available = voters.filter(voter => !isBenched(voter.key ?? voter.name, now));
  if (voters.length && !available.length) throw new Error(`Picture voters temporarily unavailable: ${voters.map(v => `${v.name}: ${benchReasons.get(v.key ?? v.name) ?? 'recent failure'}`).join('; ')}`);
  // The challenge's accepted answer ranks models, not the route that supplied
  // them. Stable ordering preserves the configured roster for unmeasured ties.
  return available.sort((a, b) => {
    const rank = (name: string) => { const at = measured.indexOf(name); return at < 0 ? measured.length : at; };
    return rank(a.name) - rank(b.name);
  });
}

// ── asking and agreeing ─────────────────────────────────────────────────────────────────────────────────────────

/** Run every voter, but stop waiting as soon as the answers in hand satisfy `agreed` (two voters matching is
 * enough: the third, slowest one is not waited for). Resolves with all answers once every voter is done otherwise. */
export async function untilAgreed<T>(asks: Array<Promise<T | undefined>>, agreed: (answers: Array<T | undefined>) => boolean): Promise<Array<T | undefined>> {
  const answers: Array<T | undefined> = asks.map(() => undefined);
  return new Promise(resolve => {
    let pending = asks.length, settled = false;
    if (!pending) resolve(answers);
    asks.forEach((ask, index) => {
      void ask.then(value => { answers[index] = value; }, () => undefined).then(() => { // fallback-ok: a voter that fails gives no answer, the same as one that has none
        pending--;
        if (settled) return;
        if (pending === 0 || agreed(answers)) { settled = true; resolve([...answers]); }
      });
    });
  });
}

interface Question<T> { roster: Roster; system: string; text: string; images: ImageInput[]; parse: (text: string) => T | undefined; maxOutputTokens?: number;
  /** Enough answers are in: stop waiting for the rest. */ enough?: (answers: Array<T | undefined>) => boolean;
  /** Voters asked at once; the others only when these do not settle it. Every voter at once when unset. */ lead?: number }
interface Polled<T> { answers: Array<T | undefined>; voters: number; /** Who gave each answer. */ names: string[]; roster: Roster }

/** Put one question to the roster's voters. Returns each voter's parsed answer (undefined for one that failed or
 * said nothing usable) and how many voters there were; `undefined` when no voter could be reached. Never throws. */
async function poll<T>(question: Question<T>, options: AskOptions): Promise<Polled<T> | undefined> {
  if (askingStopped(options.meter)) return undefined;
  let all: Voter[];
  try { all = await votersFor(question.roster, options); }
  catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    if (options.meter) { options.meter.dead = DEAD_QUESTIONS; options.meter.unavailable = reason; }
    quiet('agent/computer/captcha-model')(reason); return undefined;
  }
  if (!all.length) {
    if (options.meter) { options.meter.dead = DEAD_QUESTIONS; options.meter.unavailable = 'the initiating chat has no available native subscription vision voters'; }
    return undefined;
  }
  // Fakes handed in by a test all vote; otherwise three vote and the rest are spares.
  const voting = options.modelClientsOf ? all : all.slice(0, VOTERS);
  const spares = options.modelClientsOf ? [] : all.slice(VOTERS);
  const names = voting.map(voter => voter.name);
  // Voters still thinking when the vote is settled are told to stop: nobody waits for them or pays for the rest.
  const settled = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, settled.signal]) : settled.signal;
  const meter = options.meter;
  const sample = meter && question.roster !== 'tile' && meter.samples.length < 12 ? { roster: question.roster, text: question.text, images: question.images, answers: {} as Record<string, string> } : undefined;
  if (sample) meter!.samples.push(sample);
  const ask = async (voter: Voter, seat: number): Promise<T | undefined> => {
    names[seat] = voter.name;
    if (meter) { meter.asks++; meter.models[voter.name || 'test'] = (meter.models[voter.name || 'test'] ?? 0) + 1; }
    const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(options.voteMs ?? VOTE_MS)]);
    try {
      const result = await voter.client.step({
        system: question.system,
        items: [{ type: 'text', role: 'user', text: question.text, images: question.images }],
        tools: [], toolChoice: 'none', maxOutputTokens: question.maxOutputTokens ?? 800,
        // The vote's own signal (settled, or the run stopped), and this voter's own time limit: past it, it counts as having failed.
        signal: requestSignal,
        onTextDelta: () => undefined,
      });
      if (await voteLogOn()) console.error(`vote ${question.roster} ${voter.name}: ${JSON.stringify(result.text.slice(0, 160))}`);
      if (sample) sample.answers[voter.name || `voter-${seat + 1}`] = result.text.slice(0, 600);
      const answer = question.parse(result.text);
      if (answer !== undefined) return answer;
      // No usable answer: a refusal, or prose with no answer in it. That voter is not counted; the next model in the roster is asked in
      // its place (a vote of two that must match exactly is a far weaker check than three). A model that refused sits out for a while.
      if (REFUSAL.test(result.text) && voter.name) {
        benched.set(voter.key ?? voter.name, (options.now ?? Date.now)() + BENCH_MS);
        benchReasons.set(voter.key ?? voter.name, 'the model declined the picture question');
      }
      const spare = spares.shift();
      return spare ? ask(spare, seat) : undefined;
    } catch (error) {
      if (signal.aborted) { if (meter && settled.signal.aborted && !options.signal?.aborted) meter.cancelled++; return undefined; }
      const message = error instanceof Error ? error.message : String(error);
      if (await voteLogOn()) console.error(`vote ${question.roster} ${voter.name} failed: ${message.slice(0, 160)}`);
      quiet('agent/computer/captcha-model')(message);
      if (voter.name && isUnsubsidizedRefusal(error)) noteUnsubsidized(voter.name, error, meter);
      // A voter that cannot answer sits out for a while and the next model in the roster votes in its place.
      // A request deadline says nothing about whether this account/model is
      // available for the next grid. Never disable every voter for it.
      if (voter.name && !requestSignal.aborted && !(error instanceof Error && /^(?:AbortError|TimeoutError)$/.test(error.name))) {
        benched.set(voter.key ?? voter.name, (options.now ?? Date.now)() + benchFor(error));
        benchReasons.set(voter.key ?? voter.name, message.slice(0, 240));
      }
      const spare = spares.shift();
      return spare ? ask(spare, seat) : undefined;
    }
  };
  const enough = question.enough;
  const done = (got: Array<T | undefined>): boolean => voting.length > 1 && !!enough && enough(got);
  const lead = !options.modelClientsOf && question.lead ? question.lead : voting.length;
  const asks = voting.slice(0, lead).map(ask);
  if (lead < voting.length) {
    // The reserve is released when the leaders have answered without settling it, when they are slow, or when the vote ends. A Gateway
    // reserve is not left behind a slow leader for long: GATEWAY_HEDGE_MS after the other leader answered (measured 2026-12-09: one
    // voter's 12 s tail held a vote that the other two had half settled at 2 s), yet it is not asked at all when the leaders agree quickly.
    let release!: () => void;
    const released = new Promise<void>(resolve => { release = resolve; });
    const timers = [setTimeout(release, options.hedgeMs ?? HEDGE_MS)];
    signal.addEventListener('abort', release, { once: true });
    void Promise.all(asks).then(got => { if (!done(got)) release(); });
    if (voting[lead]?.key?.startsWith('gateway:')) for (const leader of asks) void leader.then(() => { timers.push(setTimeout(release, options.gatewayHedgeMs ?? GATEWAY_HEDGE_MS)); });
    void released.then(() => timers.forEach(clearTimeout));
    asks.push(...voting.slice(lead).map((voter, index) => released.then(() => signal.aborted ? undefined : ask(voter, lead + index))));
  }
  const answers = await untilAgreed(asks, done);
  settled.abort();
  // Settling a vote intentionally cancels the remaining seats. An accepted answer
  // is evidence that voting works, even when this question can settle early.
  // A vote cut short by the run's own end says nothing about the voters.
  if (meter && !options.signal?.aborted) meter.dead = done(answers) || answers.filter(answer => answer !== undefined).length >= 2 ? 0 : meter.dead + 1;
  return { answers, voters: voting.length, names: [...names], roster: question.roster };
}

/** Note, for the answer that was given, which voters sided with it (the measure a roster is later ordered by). */
function credit<T>(polled: Polled<T>, options: AskOptions, sides: (answer: T) => boolean): void {
  const meter = options.meter;
  if (!meter) return;
  polled.answers.forEach((answer, seat) => {
    const model = polled.names[seat];
    if (answer !== undefined && model && meter.votes.length < 600) meter.votes.push({ roster: polled.roster, model, withWinner: sides(answer) });
  });
}

/** The value most voters gave, or undefined on a tie for first place. */
function majority<T>(answers: Array<T | undefined>): T | undefined {
  const counts = new Map<T, number>();
  for (const answer of answers) if (answer !== undefined) counts.set(answer, (counts.get(answer) ?? 0) + 1);
  const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1]);
  if (!ranked.length) return undefined;
  if (ranked.length > 1 && ranked[0]![1] === ranked[1]![1]) return undefined;
  return ranked[0]![0];
}
/** The answer that wins the vote: given by at least two voters and by more than any other. One reading alone --
 * a single voter, or the only one of three that answered -- is never an answer; the caller treats it as none. */
export function agreed<T>(answers: Array<T | undefined>): T | undefined {
  const winner = majority(answers);
  return winner !== undefined && answers.filter(answer => answer === winner).length >= 2 ? winner : undefined;
}
const sharedBy = <T>(answers: Array<T | undefined>, count: number): boolean => { const seen = new Map<T, number>(); for (const a of answers) if (a !== undefined) { const n = (seen.get(a) ?? 0) + 1; if (n >= count) return true; seen.set(a, n); } return false; };

type Point = { x: number; y: number };
const near = (a: Point, b: Point, radius: number): boolean => Math.hypot(a.x - b.x, a.y - b.y) <= radius;
const mean = (values: number[]): number => values.reduce((total, v) => total + v, 0) / values.length;
const inPicture = (p: unknown): p is Point => !!p && typeof (p as Point).x === 'number' && typeof (p as Point).y === 'number' && (p as Point).x >= 0 && (p as Point).x <= 1 && (p as Point).y >= 0 && (p as Point).y <= 1;

/** The points in a model's answer: {"points": [...]} or a single {"x","y"}; values outside 0..1 are dropped. */
export function parsePoints(text: string): Point[] | undefined {
  const list = /\{\s*"points"\s*:\s*\[[\s\S]*?\]\s*\}/.exec(text);
  try {
    if (list) {
      const points = (JSON.parse(list[0]) as { points?: unknown }).points;
      if (Array.isArray(points)) return (points as unknown[]).filter(inPicture).map(p => ({ x: p.x, y: p.y }));
    }
    const one = /\{[^{}]*"x"[^{}]*\}/.exec(text);
    if (one) { const p = JSON.parse(one[0]) as unknown; return inPicture(p) ? [{ x: p.x, y: p.y }] : []; }
  } catch { return undefined; } // fallback-ok: a voter's text that does not parse is no answer
  return undefined;
}

/** The whole answer two voters share: the same number of spots, each within `radius` of one of the other's.
 * A voter who adds or misses one spot does not count as agreeing -- for checks where one wrong click loses the
 * round and asking for another challenge is free. Empty when no two match. */
export function sameAnswer(answers: Array<Point[] | undefined>, radius = 0.08): Point[] {
  const given = answers.filter((a): a is Point[] => !!a && a.length > 0);
  for (let i = 0; i < given.length; i++) for (let j = i + 1; j < given.length; j++) {
    const a = given[i]!, b = given[j]!;
    if (a.length !== b.length) continue;
    const used = new Set<number>();
    const pairs = a.map(p => { const k = b.findIndex((q, index) => !used.has(index) && near(p, q, radius)); if (k >= 0) used.add(k); return k; });
    if (pairs.every(k => k >= 0)) return a.map((p, index) => ({ x: (p.x + b[pairs[index]!]!.x) / 2, y: (p.y + b[pairs[index]!]!.y) / 2 }));
  }
  return [];
}

/** Position by position, the point at least two voters agree on (within `radius`); undefined if any position
 * has no agreement or the voters disagree on how many there are. */
export function agreedInOrder(answers: Array<Point[] | undefined>, radius = 0.09): Point[] | undefined {
  const given = answers.filter((a): a is Point[] => !!a && a.length > 0);
  if (given.length < 2) return undefined;
  const lengths = new Map<number, number>();
  for (const a of given) lengths.set(a.length, (lengths.get(a.length) ?? 0) + 1);
  const count = [...lengths.entries()].sort((x, y) => y[1] - x[1])[0]![0];
  const same = given.filter(a => a.length === count);
  if (same.length < 2) return undefined;
  const out: Point[] = [];
  for (let i = 0; i < count; i++) {
    const points = same.map(a => a[i]!);
    const anchor = points.find(p => points.filter(q => near(p, q, radius)).length >= 2);
    if (!anchor) return undefined;
    const close = points.filter(q => near(anchor, q, radius));
    out.push({ x: mean(close.map(q => q.x)), y: mean(close.map(q => q.y)) });
  }
  return out;
}

// ── the questions ───────────────────────────────────────────────────────────────────────────────────────────────

/** One square asked about: the whole challenge with that square outlined in red, the task, and the grid size. */
export interface TileQuestion { image: ImageInput; instruction: string; target: string; size: number;
  /** The widget said a matching square is still unselected ("Please select all matching images"): one voter seeing the target is
   * enough, and every voter is waited for. The majority missed that square last time, so the majority cannot be what decides. */
  lenient?: boolean }

export function tileQuestionText(question: Pick<TileQuestion, 'instruction' | 'target' | 'size'>): string {
  const whole = question.size >= 4
    ? 'The squares together form one photo, so count the square if even a small part of it shows the object.'
    : 'Each square is a separate photo.';
  return `This is an image-selection test: "${question.instruction}". One square is outlined in red. Does the red-outlined square contain any part of ${question.target}? ${whole} Answer one word: yes or no.`;
}
/** A one-word answer: the first yes or no in it. A model declining ("I can't say yes or no to captchas") gave none: undefined, so it
 * takes the refusal path (benched, its seat handed on) instead of counting as a vote. */
export const yesNo = (text: string): boolean | undefined => {
  if (REFUSAL.test(text)) return undefined;
  const word = /\b(yes|no)\b/i.exec(text)?.[1];
  return word === undefined ? undefined : word.toLowerCase() === 'yes';
};

/** Does the outlined square hold any part of the target? At least two voters agreeing, and more than disagree, decide;
 * anything less (a tie, a single answer, none) is undefined, which the grid takes as "no". One square at a time, outlined in the whole picture, reads far better than asking for
 * a list of squares: the model sees the context and judges one place. */
export async function askTileMatch(question: TileQuestion, options: AskOptions = {}): Promise<boolean | undefined> {
  const enough = question.lenient ? (got: Array<boolean | undefined>) => got.includes(true) : (got: Array<boolean | undefined>) => sharedBy(got, 2);
  const polled = await poll({ roster: 'tile', system: 'You answer image-selection questions with one word: yes or no.', text: tileQuestionText(question), images: [question.image], parse: yesNo, maxOutputTokens: TILE_MAX_TOKENS, enough, ...(question.lenient ? {} : { lead: LEAD_VOTERS }) }, options);
  if (!polled) return undefined;
  const votes = polled.answers.filter((v): v is boolean => v !== undefined);
  if (!votes.length) return undefined;
  // Lenient: one voter seeing the target is enough, by design (the majority's "no" was just refused by the widget).
  const yes = question.lenient ? votes.includes(true) : agreed(votes);
  if (yes === undefined) return undefined;
  credit(polled, options, answer => answer === yes);
  return yes;
}

/** A whole grid asked about at once: the challenge picture with every square numbered in its corner, the task, and the grid size. */
export interface GridQuestion { image: ImageInput; instruction: string; target: string; size: number }

export function gridQuestionText(question: Pick<GridQuestion, 'instruction' | 'target' | 'size'>): string {
  const n = question.size * question.size;
  return `This is an image-selection test: "${question.instruction}". The picture is a ${question.size} by ${question.size} grid of ${n} squares, each with a small white number on black in its top-left corner (1 to ${n}, left to right, then top to bottom). `
    + (question.size >= 4 ? 'The squares together form one photo, so an object spreads over several squares: name every square that shows any part of it, including a small part at an edge. ' : 'Each square is a separate photo. ')
    + `Which numbered squares contain any part of ${question.target}? If none do, answer an empty list. Answer with JSON only: {"squares": [<number>, ...]}.`;
}

/** The squares named in a voter's JSON answer, or undefined when it holds none (a refusal or prose). */
export function parseGridSquares(text: string, squares: number): number[] | undefined {
  const list = /"squares"\s*:\s*\[([^\]]*)\]/.exec(text)?.[1];
  if (list === undefined) return undefined;
  return [...new Set(list.split(',').map(n => Number(n.trim())).filter(n => Number.isInteger(n) && n >= 1 && n <= squares))].sort((a, b) => a - b);
}

/** Which squares of a numbered grid hold the target: those most of the answering voters name (every one of two). Asking about the whole picture
 * is what the sixteen-square reCAPTCHA needs: its object spreads over several squares, and one outlined square at a time cleared 1% of such
 * rounds (15 of 1,331, captcha-log 2026-12-08/09). Squares are returned 1-based. Undefined is no usable answer (fewer than two voters answered). */
export async function askGridSquares(question: GridQuestion, options: AskOptions = {}): Promise<number[] | undefined> {
  const total = question.size * question.size;
  const polled = await poll({ roster: 'order', system: 'You answer image-selection questions with JSON only.', text: gridQuestionText(question), images: [question.image], parse: answer => parseGridSquares(answer, total), maxOutputTokens: 1200 }, options);
  if (!polled) return undefined;
  const answers = polled.answers.filter((a): a is number[] => a !== undefined);
  if (answers.length < 2) return undefined;
  const votes = new Map<number, number>();
  for (const answer of answers) for (const square of answer) votes.set(square, (votes.get(square) ?? 0) + 1);
  const need = answers.length === 2 ? 2 : Math.floor(answers.length / 2) + 1;
  const picked = [...votes].filter(([, count]) => count >= need).map(([square]) => square).sort((a, b) => a - b);
  credit(polled, options, answer => picked.length === answer.length && picked.every(square => answer.includes(square)));
  return picked;
}

/** Which squares of a grid show the same thing as an example picture (GeeTest's "select N images with" + a
 * sample)? The squares, numbered from 1 left to right then top to bottom, that at least two voters name -- the
 * `want` most-named of them. The whole grid is asked about at once: the squares are told apart by comparing them
 * with each other, which a square on its own does not allow. Undefined is no usable answer. */
export async function askSquaresLikeExample(example: ImageInput, grid: ImageInput, want: number, squares = 9, options: AskOptions = {}): Promise<number[] | undefined> {
  const parse = (answer: string): number[] | undefined => {
    const list = /"squares"\s*:\s*\[([^\]]*)\]/.exec(answer)?.[1];
    if (list === undefined) return undefined;
    return [...new Set(list.split(',').map(n => Number(n.trim())).filter(n => Number.isInteger(n) && n >= 1 && n <= squares))];
  };
  const text = `The first picture is an example. The second picture is a grid of ${squares} drawings, numbered 1 to ${squares} from left to right, then top to bottom. `
    + `Exactly ${want} of the drawings show${want === 1 ? 's' : ''} the same object as the example; it may be rotated, resized, recoloured or on another background. `
    + 'Compare the shapes and their parts carefully. Answer with JSON only: {"squares": [<number>, ...]}.';
  const polled = await poll({ roster: 'order', system: 'You match drawings to an example and reply with JSON only.', text, images: [example, grid], parse }, options);
  if (!polled) return undefined;
  const votes = new Map<number, number>();
  for (const answer of polled.answers) for (const square of answer ?? []) votes.set(square, (votes.get(square) ?? 0) + 1);
  const need = 2;
  const picked = [...votes].filter(([, count]) => count >= need).sort((a, b) => b[1] - a[1]).slice(0, want).map(([square]) => square);
  if (picked.length) credit(polled, options, answer => picked.every(square => answer.includes(square)));
  return picked;
}

/** Where to click on a free-form challenge ("click the icon that is different", "find all foods eaten hot"): the
 * spots, as fractions of the picture, when at least two voters give the same whole answer. A challenge about
 * motion ("the island the moving animal never visited") is sent as a short series of frames in order. An empty
 * list means the voters saw nothing to click, said it is a drag puzzle, or did not agree -- the caller asks for its drags, then for
 * another challenge.
 * `undefined` is no usable answer at all. */
export async function askClickPoints(images: ImageInput | ImageInput[], instruction: string, options: AskOptions = {}): Promise<Point[] | undefined> {
  const frames = Array.isArray(images) ? images : [images];
  const series = frames.length > 1 ? `These ${frames.length} pictures are frames of the same puzzle taken half a second apart, in order; watch what moves. ` : '';
  // A puzzle answered by dragging is said to be one, so its drag is asked for instead: on 2026-11-23 hCaptcha's "Drag the letter to the place
  // where it fits" and "Move the correct piece to complete the pattern" (drawn on a canvas, with no draggable markup to tell them by) were
  // asked where to click first, two voters agreed on the drop spot, it was clicked, and every such round was refused.
  const text = `${series}This is a visual puzzle. The instruction is: "${instruction}". Where should one click to answer it? `
    + 'If it is answered by dragging something (moving a piece, a letter, a shape or a slider to where it fits) rather than by clicking, answer {"points": []} and nothing else. '
    + 'If it asks for several things, give a point for each one. Give the spots that are the answer; a begin, proceed or continue button counts when the instruction says to start or begin. Never a skip, refresh or close button. Give each point as fractions of the picture\'s width and height'
    + (frames.length > 1 ? ' (on the last frame)' : '') + '. Answer with JSON only: {"points": [{"x": 0.0-1.0, "y": 0.0-1.0}]}.';
  const polled = await poll({ roster: 'click', system: 'You locate answers to visual puzzles and reply with JSON only.', text, images: frames, parse: parsePoints, maxOutputTokens: 1500, enough: got => sameAnswer(got).length > 0 }, options);
  if (!polled || polled.answers.every(a => a === undefined)) return undefined;
  // One voter alone (an account with a single vision model) agrees with nobody: no answer, the caller asks for another challenge.
  const spots = sameAnswer(polled.answers);
  if (spots.length) credit(polled, options, answer => sameAnswer([answer, spots]).length > 0);
  return spots;
}

/** The spots to click, in order, on a "select in this order" challenge: small example icons and a picture holding
 * a rough drawing of each. Undefined is no agreed answer. */
export async function askOrderedPoints(image: ImageInput, options: AskOptions = {}): Promise<Point[] | undefined> {
  const text = 'This is a "select in this order" puzzle. At the top right are small black icons, in order from left to right. The large picture below contains hand-drawn coloured outline drawings; '
    + 'each small icon matches exactly one drawing (the same object, drawn as a rough outline). For each small icon, in order, give the centre of its matching drawing as fractions of the whole image width and height. '
    + 'Answer with JSON only: {"points": [{"x": 0.0-1.0, "y": 0.0-1.0}]}, one point per icon.';
  const polled = await poll({ roster: 'order', system: 'You match icons to drawings and reply with JSON only.', text, images: [image], parse: parsePoints, maxOutputTokens: 1500, enough: got => !!agreedInOrder(got) }, options);
  if (!polled) return undefined;
  const inOrder = agreedInOrder(polled.answers);
  if (inOrder?.length) credit(polled, options, answer => !!agreedInOrder([answer, inOrder]));
  return inOrder;
}

/** One piece to drag: its number, where to grab it and where to drop it (fractions of the picture). */
export type NumberedDrag = { n: number; from: Point; to: Point };

export function parseDrags(text: string): NumberedDrag[] | undefined {
  const found = /\{\s*"drags"\s*:\s*\[[\s\S]*\]\s*\}/.exec(text);
  if (!found) return undefined;
  try {
    const drags = (JSON.parse(found[0]) as { drags?: unknown }).drags;
    if (!Array.isArray(drags)) return undefined;
    return (drags as Array<{ n?: unknown; from?: unknown; to?: unknown }>).filter(d => typeof d.n === 'number' && inPicture(d.from) && inPicture(d.to))
      .map(d => ({ n: d.n as number, from: { x: (d.from as Point).x, y: (d.from as Point).y }, to: { x: (d.to as Point).x, y: (d.to as Point).y } }));
  } catch { return undefined; } // fallback-ok: a voter's text that does not parse is no answer
}

/** The drags at least two voters agree on, piece by piece (same number, grab and drop points within `radius`),
 * averaged, in number order. */
export function agreedDrags(answers: Array<NumberedDrag[] | undefined>, radius = 0.09): NumberedDrag[] {
  // A piece is part of the puzzle when two voters name it (one voter alone may have seen a stray mark). Dragging only some of the
  // pieces of a puzzle never completes it, so an answer counts only when every one of those pieces has an agreed move.
  const named = new Map<number, number>();
  for (const answer of answers) for (const n of new Set((answer ?? []).map(d => d.n))) named.set(n, (named.get(n) ?? 0) + 1);
  const wanted = [...named].filter(([, count]) => count >= 2).map(([n]) => n).sort((a, b) => a - b);
  const out: NumberedDrag[] = [];
  for (const n of wanted) {
    const given = answers.map(a => a?.find(d => d.n === n)).filter((d): d is NumberedDrag => !!d);
    const alike = (d: NumberedDrag, e: NumberedDrag) => near(d.to, e.to, radius) && near(d.from, e.from, radius);
    const anchor = given.find(d => given.filter(e => alike(d, e)).length >= 2);
    if (!anchor) return [];
    const close = given.filter(e => alike(anchor, e));
    out.push({ n, from: { x: mean(close.map(d => d.from.x)), y: mean(close.map(d => d.from.y)) }, to: { x: mean(close.map(d => d.to.x)), y: mean(close.map(d => d.to.y)) } });
  }
  return out;
}

/** Every piece to drag on a drag puzzle ("drag the segments to complete the line", "drag the item into the
 * pattern", a slider that fits a piece into its gap): piece by piece, where two voters agree. An empty list means
 * no agreement; undefined no usable answer. */
export async function askDrags(image: ImageInput, instruction: string, options: AskOptions = {}): Promise<NumberedDrag[] | undefined> {
  const text = `This puzzle's instruction is: "${instruction}". If it is answered by clicking or selecting rather than by dragging something, answer {"drags": []} and nothing else. Otherwise it is a drag puzzle. If numbered pieces form one continuous line (or complete picture) in number order, the pieces labelled "Move" are out of place and the others are already placed. `
    + 'For a slider, the one piece is the slider handle (number it 1) and it is dropped where the puzzle piece fits its gap. '
    + 'For each piece to move, give where to grab it (the centre of its numbered circle, or of the piece) and where that point should end up. Fractions of the whole image. '
    + 'Answer with JSON only: {"drags": [{"n": 2, "from": {"x": 0.0, "y": 0.0}, "to": {"x": 0.0, "y": 0.0}}]}.';
  const polled = await poll({ roster: 'order', system: 'You solve drag puzzles and reply with JSON only.', text, images: [image], parse: parseDrags, maxOutputTokens: 1500, enough: got => agreedDrags(got).length > 0 && got.filter(Boolean).length >= 2 }, options);
  if (!polled || polled.answers.every(a => a === undefined)) return undefined;
  const drags = agreedDrags(polled.answers);
  if (drags.length) credit(polled, options, answer => agreedDrags([answer, drags]).length === drags.length);
  return drags;
}

/** Which of several numbered pictures answers an instruction (Arkose's "use the arrows to pick the image that..."):
 * the pick at least two voters share, numbered from 1 in the order given; a tie, a lone pick or none is undefined. */
export async function askPick(images: ImageInput[], instruction: string, options: AskOptions = {}): Promise<number | undefined> {
  const text = `These ${images.length} pictures are the options of one visual puzzle, numbered 1 to ${images.length} in the order given. The instruction is: "${instruction}". `
    + 'Which one option is the correct answer? Answer with JSON only: {"pick": <number>}.';
  const parse = (answer: string): number | undefined => { const pick = Number(/"pick"\s*:\s*(\d+)/.exec(answer)?.[1]); return Number.isInteger(pick) && pick >= 1 && pick <= images.length ? pick : undefined; };
  const polled = await poll({ roster: 'order', system: 'You choose the option that answers a visual puzzle and reply with JSON only.', text, images, parse, enough: got => sharedBy(got, 2) }, options);
  const pick = polled ? agreed(polled.answers) : undefined;
  if (polled && pick !== undefined) credit(polled, options, answer => answer === pick);
  return pick;
}

export function parseCaptchaText(text: string): string | undefined {
  const found = /\{[^{}]*"text"\s*:\s*"([^"]*)"[^{}]*\}/.exec(text);
  const value = found?.[1]?.replace(/\s+/g, '');
  return value && value.length <= 12 ? value : undefined;
}

/** The characters in a classic "type what you see" captcha picture, exactly as drawn (case kept, no spaces), or
 * undefined when it could not be read. A reading two voters share wins, else the character vote below; voters
 * that disagree leave it unread (a new picture is cheap, a wrong code is a failed submit): one model alone
 * misreads a 7 as a 1 now and then. */
/** When no whole reading wins, the readings of the commonest length are voted on one character at a time: three
 * voters that each misread a different character still spell the right code between them. Undefined when fewer
 * than three readings share a length or some position has no majority. */
export function characterVote(readings: Array<string | undefined>): string | undefined {
  const byLength = new Map<number, string[]>();
  for (const reading of readings) if (reading) byLength.set(reading.length, [...(byLength.get(reading.length) ?? []), reading]);
  const same = [...byLength.values()].sort((a, b) => b.length - a.length)[0];
  if (!same || same.length < 3) return undefined;
  let out = '';
  for (let i = 0; i < same[0]!.length; i++) {
    const char = majority(same.map(reading => reading[i]!));
    if (char === undefined) return undefined;
    out += char;
  }
  return out;
}

export async function askCaptchaText(image: ImageInput, options: AskOptions = {}): Promise<string | undefined> {
  const polled = await poll({ roster: 'text', system: 'You read distorted text in pictures and reply with JSON only.', images: [image], parse: parseCaptchaText, enough: got => sharedBy(got, 2),
    text: 'This picture is a text captcha: distorted letters and digits on a noisy background. Read the characters exactly as drawn, keeping upper and lower case, ignoring lines and noise. '
      + 'If it shows a simple sum (like 3 + 4), give the result instead. Answer with JSON only: {"text": "..."}.' }, options);
  if (!polled) return undefined;
  const reading = agreed(polled.answers) ?? characterVote(polled.answers);
  if (reading) credit(polled, options, answer => answer === reading);
  return reading;
}

// ── listening ───────────────────────────────────────────────────────────────────────────────────────────────────

/** Speech-to-text for the spoken challenge: Cartesia Ink (ink-whisper) through the Gateway's own /v1/audio/transcriptions, and nothing else
 * (owner rule 2026-12-24: all voice and speech is Cartesia; the second opinions from other vendors, whisper-large-v3 and scribe_v2, are gone).
 * A clip that gives no words is asked once more; a refused answer is a new clip, which is asked the same way. */
export const TRANSCRIBE_MODEL = 'ink-whisper';
/** Asks per clip: the first, and one more when Ink gave an error or no words. */
export const TRANSCRIBE_TRIES = 2;
const TRANSCRIBE_MS = 30_000;
/** Internal work, served subsidized-only like the voters (Ink is on the subscription) and tagged apart from agent turns. A clip no subsidized
 * source can take is a refusal (that model gives nothing, the next is asked), never a metered charge. */
export const TRANSCRIBE_HEADERS = (apiKey: string): Record<string, string> => ({ authorization: `Bearer ${apiKey}`, ...gatewayFeatureHeaders('captcha-audio'), ...(CAPTCHA_SUBSIDIZED_ONLY ? { 'x-clikdeploy-spend': 'subsidized' } : {}) });

export interface TranscriptOptions { signal?: AbortSignal; fetchImpl?: typeof fetch; connection?: { baseUrl: string; apiKey: string };
  /** Clips of this run the widget has already refused (said in the trace; Ink is asked either way). */ rejected?: number;
  /** Where a model that failed and the one that took over are said (a counted, visible fallback). */ trace?: (line: string) => void }

/** The words spoken in an audio challenge clip, through the account's Gateway. Ink first; the next model only when the one before gave an
 * error or no words, and each such step is said in `trace`. Never throws. `lastModel` of the options' result is reported via trace. */
export async function askTranscript(audio: Buffer, mimeType: string, options: TranscriptOptions = {}): Promise<string | undefined> {
  let connection = options.connection;
  try {
    if (!connection) {
      const { gatewayConnection } = await import('../../platform/gateway-connection.js');
      const Conf = (await import('conf')).default;
      connection = gatewayConnection(new Conf({ projectName: 'clikcode', configFileMode: 0o600 }));
    }
  } catch (error) {
    options.trace?.(`audio: no Gateway connection to transcribe with (${error instanceof Error ? error.message : String(error)})`);
    return undefined;
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  const name = /wav/i.test(mimeType) ? 'clip.wav' : /ogg/i.test(mimeType) ? 'clip.ogg' : 'clip.mp3';
  for (let index = 0; index < TRANSCRIBE_TRIES; index++) {
    const model = TRANSCRIBE_MODEL;
    if (options.signal?.aborted) return undefined;
    let why = 'no words';
    try {
      const form = new FormData();
      form.append('model', model);
      form.append('language', 'en');
      form.append('file', new Blob([new Uint8Array(audio)], { type: mimeType }), name);
      const timeout = AbortSignal.timeout(TRANSCRIBE_MS);
      const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
      const response = await fetchImpl(`${connection.baseUrl}/v1/audio/transcriptions`, { method: 'POST', headers: TRANSCRIBE_HEADERS(connection.apiKey), body: form, signal });
      if (response.ok) {
        const text = String(((await response.json()) as { text?: unknown }).text ?? '').trim();
        if (text) { options.trace?.(`audio: ${model} heard "${text.slice(0, 80)}"${index > 0 ? ' (asked again after the first gave nothing)' : (options.rejected ?? 0) > 0 ? ` (a new clip after ${options.rejected} refused)` : ''}`); return text; }
      } else why = `HTTP ${response.status}`;
    } catch (error) {
      why = error instanceof Error ? error.message.slice(0, 80) : String(error).slice(0, 80);
    }
    options.trace?.(`audio: ${model} gave nothing (${why})`);
  }
  return undefined;
}

/** What gets typed for an audio challenge: lower case, no punctuation, single spaces. */
export function cleanTranscript(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9\s']/g, ' ').replace(/\s+/g, ' ').trim();
}

/** The digits in a spoken-number clip (Arkose's audio challenge), whether heard as "4 7 1" or "four seven one". */
export function spokenDigits(text: string): string {
  const words: Record<string, string> = { zero: '0', oh: '0', one: '1', two: '2', to: '2', too: '2', three: '3', four: '4', for: '4', five: '5', six: '6', seven: '7', eight: '8', ate: '8', nine: '9' };
  return text.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).map(word => /^\d+$/.test(word) ? word : words[word] ?? '').join('');
}

/** `clikcode computer settings captchaVoteLog on`: each voter's answer goes to stderr. Read once per process. */
let voteLog: Promise<boolean> | undefined;
function voteLogOn(): Promise<boolean> {
  voteLog ??= Promise.all([import('./settings.js'), import('../../session/store/paths.js')]).then(([settings, paths]) => settings.computerTunable(paths.stateDirectory(), 'captchaVoteLog')).catch(fallback('agent/computer/captcha-model', false));
  return voteLog;
}
