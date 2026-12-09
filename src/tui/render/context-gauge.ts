/** `41k/100k`: how much context the conversation holds against where it compacts -- the
 * auto-tuned level for its model (/compact auto), the fixed number (/compact 150k), or, with
 * compaction off, the model's window. Drawn left of the usage on the composer rule. */
import { compactCount } from '../../harness/protocol/format.js';
import type { HarnessSession } from '../../session/model.js';
import { isClikCodeAgent } from '../../session/route.js';
import { contextTokens, currentCompactAt, effectiveThreshold } from '../../turn/compaction.js';
import { contextThreshold } from '../../turn/context-tune.js';
import { knownVendorMeasures } from '../../turn/vendor-floors.js';
import { quiet } from '../../runtime/lifecycle-log.js';

/** What the gauge measures: tokens held, against `limit` (where it compacts, else the model's window; absent when neither is known). */
export function contextGaugeReading(session: HarnessSession | undefined): { used: number; limit?: number } | undefined {
  const usage = session?.lastUsage;
  const used = contextTokens(usage);
  if (!session || used === undefined) return undefined;
  const window = usage?.contextWindow && usage.contextWindow > 0 ? usage.contextWindow : undefined;
  const limit = compactPoint(session, window) ?? window;
  return { used, ...(limit ? { limit } : {}) };
}

export function contextGaugeLabel(session: HarnessSession | undefined): string | undefined {
  const reading = contextGaugeReading(session);
  if (!reading) return undefined;
  return reading.limit ? `${count(reading.used)}/${count(reading.limit)}` : `${count(reading.used)} context`;
}

/** The gauge as numbers, for a surface that draws its own (the canvas): the same reading the label is made from. */
export function contextGaugeInfo(session: HarnessSession | undefined, model?: string): { used: number; limit?: number; pct?: number; model?: string } | undefined {
  const reading = contextGaugeReading(session);
  if (!reading) return undefined;
  return {
    used: reading.used,
    ...(reading.limit ? { limit: reading.limit, pct: Math.min(100, Math.round(reading.used / reading.limit * 100)) } : {}),
    ...(model ? { model } : {}),
  };
}

/** `1M`, not `1.0M`. */
const count = (tokens: number): string => compactCount(tokens).replace(/\.0(?=[kM])/, '');

/** Where ClikCode compacts this conversation (worker/worker-turn.ts): undefined with compaction off. */
function compactPoint(session: HarnessSession, window: number | undefined): number | undefined {
  if (isClikCodeAgent(session) || !session.nativeHarness) return undefined;
  try {
    const model = session.model ?? session.reported?.model ?? null;
    const known = knownVendorMeasures(session.nativeHarness, model);
    const level = contextThreshold({ compactAt: currentCompactAt() }, session.nativeHarness, model, {
      ...(known.floor !== undefined ? { floor: known.floor } : {}),
      ...(known.window ?? window ? { window: known.window ?? window } : {}),
    });
    return level === undefined ? undefined : effectiveThreshold(level, session.compaction);
  } catch (error) {
    quiet('tui/context-gauge')(error);
    return undefined;
  }
}
