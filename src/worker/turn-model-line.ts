/** The one `turn.model` lifecycle line a finished turn leaves: which model answered, how long it took, and what it used. Numbers and
 * names only. Tokens are those of the conversation's latest usage record, read only when this turn completed (a stopped or failed turn
 * has recorded none of its own: the record on the session is an earlier turn's). */
import type { HarnessSession } from '../session/model.js';

const only = (key: string, value: number | undefined): Record<string, number> =>
  typeof value === 'number' && Number.isFinite(value) ? { [key]: value } : {};

export function turnModelFields(session: HarnessSession | undefined, turnId: string, turnStarted: number, outcome: string): Record<string, unknown> {
  // Only a usage record written during this turn is this turn's: a completed turn that reported none (a vendor that publishes no counts,
  // a turn with no model call) leaves the previous turn's on the session, and that is not reported as this one's.
  const recorded = session?.lastUsage;
  const fresh = outcome === 'completed' && recorded !== undefined && Date.parse(recorded.at) >= turnStarted;
  const usage = fresh ? recorded : undefined;
  return {
    turnId,
    model: session?.model ?? session?.reported?.model ?? null,
    ...(outcome === 'completed' && !fresh ? { usage: 'none' } : {}),
    ...only('input', usage?.input), ...only('output', usage?.output), ...only('cached', usage?.cacheRead),
    ...only('contextUsed', usage?.contextUsed), ...only('contextWindow', usage?.contextWindow),
  };
}
