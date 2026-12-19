/** Context added while a conversation was using another harness. The old
 * vendor thread already holds everything before `through`; replaying it would
 * duplicate history and spend its context window again. */
import type { HarnessSession, TranscriptMessage } from '../session/model.js';
import { canonicalRecord } from '../session/canonical.js';
import { appendedTurnsPrompt } from './transfer.js';

export function returnPrompt(
  session: HarnessSession, messages: readonly TranscriptMessage[], through: number,
  request: string,
): string {
  const missed = messages.slice(through);
  if (!missed.length) return request;
  const delta = canonicalRecord({ ...session, messages: [...missed], pendingTurn: undefined, summary: undefined });
  return appendedTurnsPrompt(delta, request);
}
