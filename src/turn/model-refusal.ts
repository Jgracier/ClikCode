/** A turn its model refused for capacity: the Gateway's 429 (the model is paused or throttled, with the time to retry)
 * or 503 (nothing can serve it now, with a time to retry or, out of credit, none). The turn's own retries are spent when
 * this reaches the worker, so what is queued behind it would meet the same refusal (2026-12-23: an Orchestrator chat ran
 * 70 queued notices into one, four minutes each). The status and the Gateway's retry time travel on the error itself,
 * never read back out of its words. */
export class ModelRefusedError extends Error {
  constructor(message: string, readonly statusCode: number, readonly retryAfter?: number) {
    super(message);
    this.name = 'ModelRefusedError';
  }
}

/** The error a failed agent turn ends with: a capacity refusal keeps its status and retry time. */
export function turnModelError(message: string, result: { statusCode?: number; retryAfter?: number; errorKind?: string }): Error {
  const { statusCode, retryAfter } = result;
  if ((statusCode === 429 || statusCode === 503) && result.errorKind !== 'quota') return new ModelRefusedError(message, statusCode, retryAfter);
  return new Error(message);
}

/** What a hold is about: the chat's route, provider and model as they were refused. Another choice is not held. */
export function modelChoiceKey(session: { route?: string | null; provider?: string | null; model?: string | null } | undefined): string {
  return `${session?.route ?? ''}|${session?.provider ?? ''}|${session?.model ?? 'auto'}`;
}

/** How long what is queued waits after a turn ended on `error`: until the time the model named, or (none named)
 * until the person's next turn. Undefined: not a capacity refusal, nothing waits. */
export function modelHoldAfter(error: unknown, now = Date.now()): { until?: number } | undefined {
  if (!(error instanceof ModelRefusedError)) return undefined;
  const after = error.retryAfter;
  return after !== undefined && Number.isFinite(after) && after > 0 ? { until: now + after * 1000 } : {};
}
