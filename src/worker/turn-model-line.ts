/** The one `turn.model` lifecycle line a finished turn leaves: which model answered, how long it took, and what it used. Numbers and
 * names only. Tokens are those of the conversation's latest usage record, read only when this turn completed (a stopped or failed turn
 * has recorded none of its own: the record on the session is an earlier turn's). */
import type { HarnessSession } from '../session/model.js';

const only = (key: string, value: number | undefined): Record<string, number> =>
  typeof value === 'number' && Number.isFinite(value) ? { [key]: value } : {};

export function turnModelFields(session: HarnessSession | undefined, turnId: string, ms: number, outcome: string): Record<string, unknown> {
  const usage = outcome === 'completed' ? session?.lastUsage : undefined;
  return {
    turnId,
    model: session?.model ?? session?.reported?.model ?? null,
    ms,
    outcome: outcome.replace(/^error:.*/, 'error'),
    ...only('input', usage?.input), ...only('output', usage?.output), ...only('cached', usage?.cacheRead),
    ...only('contextUsed', usage?.contextUsed), ...only('contextWindow', usage?.contextWindow),
  };
}
