/** Claude Code's own record of a compaction, from either wire it reaches ClikCode on. */
import type { VendorCompactionFacts } from './turn-observer.js';

const tokens = (value: unknown): number | undefined => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined;

/** The facts in a compaction record, or undefined where it says no trigger. Two shapes:
 * - stream-json `system/compact_boundary` `compact_metadata`: `{ trigger: 'auto'|'manual', pre_tokens, post_tokens }`;
 * - claude-agent-acp's compact row `rawOutput` (a client without ACP compaction updates):
 *   `{ trigger: 'automatic'|'idle'|'manual', preTokens, postTokens }` -- the adapter alone knows a
 *   `/compact` it sent itself (`idle`); the CLI calls that one `manual`. */
export function vendorCompactionFacts(record: unknown): VendorCompactionFacts | undefined {
  if (!record || typeof record !== 'object') return undefined;
  const value = record as Record<string, unknown>;
  const trigger = value.trigger === 'auto' || value.trigger === 'automatic' ? 'auto'
    : value.trigger === 'idle' ? 'idle' : value.trigger === 'manual' ? 'manual' : undefined;
  if (!trigger) return undefined;
  const preTokens = tokens(value.preTokens ?? value.pre_tokens);
  const postTokens = tokens(value.postTokens ?? value.post_tokens);
  return { trigger, ...(preTokens !== undefined ? { preTokens } : {}), ...(postTokens !== undefined ? { postTokens } : {}) };
}
