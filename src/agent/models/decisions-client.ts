/** THE DECISIONS DOOR, as a ClikCode caller sees it: a typed decision asked of
 * a Jev-class decision model through ClikDeploy Gateway (`POST /v1/decisions`,
 * OpenAI's Decisions shape; /v1/systemone is the same door in TypeSafe's shape).
 *
 * What goes up is evidence and questions, never a chat: a decision model has no
 * conversation. What comes back is, per question, the choice (or a probability
 * for a yes/no) with its full distribution. Nothing here reasons about the
 * answer: the frame that wrote the questions reads it back
 * (agent/tools/decision-frame.ts).
 *
 * A model that does not serve decisions is a clear refusal naming the model,
 * never a chat call in its place: the Gateway answers 404 model_not_found. */
import { quiet } from '../../runtime/lifecycle-log.js';
import { CLIKCODE_USER_AGENT } from '../../version.js';
import { wellFormedJsonStringify } from '../../runtime/well-formed-text.js';
import { ModelClientError, parseRetryAfter } from './gateway-client.js';

export interface DecisionChoice { value: string; probability: number }

/** One question as the Gateway takes it (OpenAI's Decisions shape). */
export type DecisionQuestionBody =
  | { name: string; type: 'predicate'; instructions: string }
  | { name: string; type: 'choice'; instructions?: string; choices: { value: string; description?: string | null }[] };

/** One answer as the Gateway writes it back. */
export interface DecisionAnswerBody {
  name: string;
  type: 'predicate' | 'choice' | 'score' | 'refusal';
  /** A predicate's probability of true, 0..1. */
  probability?: number;
  /** A choice's pick, and every choice's probability. */
  choice?: string;
  probabilities?: DecisionChoice[] | Record<string, number>;
  score?: number;
  confidence?: number;
}

export interface DecisionUsage { inputTokens?: number; outputTokens?: number; costUsd?: number }

export interface DecisionResult {
  answers: DecisionAnswerBody[];
  usage: DecisionUsage;
  /** The model the Gateway says answered, verbatim. */
  servedModel?: string;
}

export interface DecisionsOptions {
  baseUrl: string;
  apiKey: string;
  model: string;
  /** The feature tag the call is logged under (gateway/feature-tag.ts). */
  headers?: Readonly<Record<string, string>>;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 60_000;

/** The answers as a map by name, a choice's distribution normalized to a list. */
export function answersByName(answers: readonly DecisionAnswerBody[]): Record<string, { type: string; choice?: string; probability?: number; probabilities: DecisionChoice[] }> {
  const out: Record<string, { type: string; choice?: string; probability?: number; probabilities: DecisionChoice[] }> = {};
  for (const answer of answers) {
    const probabilities: DecisionChoice[] = Array.isArray(answer.probabilities)
      ? answer.probabilities.filter((entry): entry is DecisionChoice => !!entry && typeof entry.value === 'string' && typeof entry.probability === 'number')
      : answer.probabilities && typeof answer.probabilities === 'object'
        ? Object.entries(answer.probabilities).flatMap(([value, probability]) => (typeof probability === 'number' ? [{ value, probability }] : []))
        : [];
    out[answer.name] = {
      type: answer.type,
      ...(answer.choice !== undefined ? { choice: answer.choice } : {}),
      ...(answer.probability !== undefined ? { probability: answer.probability } : {}),
      probabilities,
    };
  }
  return out;
}

/** Ask one decision model. The body is the door's own shape; the answer is
 * read as the door writes it (decisions-serve.ts decisionAnswerBody). */
export async function askDecision(options: DecisionsOptions, input: unknown, questions: readonly DecisionQuestionBody[]): Promise<DecisionResult> {
  const base = options.baseUrl.replace(/\/+$/, '');
  const url = `${base.endsWith('/v1') ? base : `${base}/v1`}/decisions`;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const deadline = AbortSignal.timeout(timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
  let response: Response;
  let body: { answers?: unknown; usage?: Record<string, unknown>; model?: unknown; error?: { message?: unknown; code?: unknown; type?: unknown } } | undefined;
  try {
    response = await (options.fetchImpl ?? fetch)(url, {
      method: 'POST',
      headers: {
        accept: 'application/json', 'content-type': 'application/json',
        authorization: `Bearer ${options.apiKey}`, 'user-agent': CLIKCODE_USER_AGENT,
        ...options.headers,
      },
      // No unpaired surrogate may reach the wire (runtime/well-formed-text.ts): the whole request would be refused.
      body: wellFormedJsonStringify({ model: options.model, input, questions }),
      signal,
    });
    body = await response.json().catch(quiet('agent/models/decisions-client')) as typeof body;
    signal.throwIfAborted();
  } catch (error) {
    if (options.signal?.aborted) throw error;
    if (deadline.aborted) throw new ModelClientError(`ClikDeploy Gateway decision request timed out after ${timeoutMs} ms.`, { kind: 'other' });
    throw new ModelClientError(`Could not reach ClikDeploy Gateway at ${options.baseUrl}: ${error instanceof Error ? error.message : String(error)}`, { kind: 'other' });
  }
  if (!response.ok) {
    const message = typeof body?.error?.message === 'string' ? body.error.message : `HTTP ${response.status}`;
    const code = typeof body?.error?.code === 'string' ? body.error.code : undefined;
    const retryAfter = parseRetryAfter(response.headers.get('retry-after'));
    // The loop's three kinds: out of usage or credit is quota, a refused key is auth, anything else is other.
    // The Gateway's own code stays on the error so the recovery can read it.
    const kind = response.status === 429 || response.status === 402 || code === 'insufficient_credits' || code === 'rate_limit_exceeded' ? 'quota'
      : response.status === 401 || response.status === 403 ? 'auth' : 'other';
    throw new ModelClientError(`ClikDeploy Gateway decisions: ${message}`, {
      kind, statusCode: response.status, ...(code ? { code } : {}), ...(retryAfter !== undefined ? { retryAfter } : {}),
    });
  }
  const answers = Array.isArray(body?.answers) ? body!.answers.filter((entry): entry is DecisionAnswerBody => !!entry && typeof entry === 'object' && typeof (entry as { name?: unknown }).name === 'string') : [];
  const usage = body?.usage ?? {};
  const number = (value: unknown): number | undefined => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);
  const inputTokens = number(usage.input_tokens) ?? number(usage.total_input_tokens);
  const outputTokens = number(usage.output_tokens) ?? number(usage.total_output_tokens);
  const costUsd = number(usage.cost);
  return {
    answers,
    usage: { ...(inputTokens !== undefined ? { inputTokens } : {}), ...(outputTokens !== undefined ? { outputTokens } : {}), ...(costUsd !== undefined ? { costUsd } : {}) },
    ...(typeof body?.model === 'string' ? { servedModel: body.model } : {}),
  };
}
