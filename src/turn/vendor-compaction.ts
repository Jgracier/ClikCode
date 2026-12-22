/** A vendor's own record of a compaction it made (harness/events/compaction-facts.ts), wherever it
 * arrives -- a ClikCode turn (turn/vendor-observer.ts) or work the vendor did with no turn open
 * (worker/vendor-background.ts: claude-agent-acp's idle compaction). One place logs it and keeps
 * where the vendor compacts by itself (turn/vendor-floors.ts `trigger`). */
import { lifecycle } from '../runtime/lifecycle-log.js';
import type { VendorCompactionFacts } from '../harness/events/turn-observer.js';
import { modelThreshold } from './context-tune.js';
import { rememberVendorMeasure } from './vendor-floors.js';

export interface VendorCompactionSource {
  harness: string;
  model: string | null | undefined;
  conversation: string;
  /** ClikCode's settings: with compaction off no threshold reached the vendor, and its automatic
   * compaction is the vendor's own default. */
  settings: { compactAt?: unknown } | undefined;
  /** The model's window, where known: a count past it is an estimate of a thread that outgrew the
   * model (compaction.ts overWindow), no point the vendor compacts at. */
  window?: number;
}

/** Log the compaction with the vendor's numbers, and keep an automatic one's starting point as the
 * vendor's own trigger for this harness and model. */
export function noteVendorCompactionFacts(source: VendorCompactionSource, facts: VendorCompactionFacts): void {
  const vendorDefault = modelThreshold(source.settings, source.harness, source.model) === undefined;
  lifecycle('turn.vendor-compaction', {
    harness: source.harness, model: source.model ?? undefined, trigger: facts.trigger,
    preTokens: facts.preTokens, postTokens: facts.postTokens, vendorDefault,
  });
  const point = facts.preTokens;
  if (facts.trigger !== 'auto' || !vendorDefault || !point) return;
  if (source.window && point > source.window) return;
  void rememberVendorMeasure(source.harness, source.model, source.conversation, { trigger: point });
}
