/** Exact conversation replay for a provider or parked native thread. A
 * switch does not summarize, condense, or omit turns; compaction remains an
 * explicit operation in turn/compaction-run.ts. The framing is transport
 * plumbing, stripped when the vendor transcript is read back into ClikCode. */

import { readFile } from 'node:fs/promises';
import type { CanonicalRecord, CanonicalToolCall, CanonicalTurn } from '../session/canonical.js';
import type { HarnessSession } from '../session/model.js';
import { escapeFailoverContent, FAILOVER_PREAMBLE } from './failover-prompt.js';
import { fallback } from '../runtime/lifecycle-log.js';
import { BYTES_PER_TOKEN } from '../agent/token-measure.js';

/** Smallest budget: what every handoff had before it was sized to a model. */
const TRANSFER_MIN_BYTES = 48 * 1024;
/** The budget when nothing has reported the model's window: the same
 * assumption a written thread makes (thread-start.ts NATIVE_DEFAULT_BYTES),
 * not the minimum. An unknown window is not a small one -- a vendor whose
 * models no catalog lists (Antigravity's `claude-opus-4-6-thinking`) was
 * handed 48 KB of a 1,260-turn chat on every account failover. */
export const TRANSFER_UNKNOWN_WINDOW_BYTES = 400 * 1024;
/** Largest budget. A hard ceiling for a very large window, not a target: the
 * window decides. It was 200 KB (a fifth of the window), and a 1,000-turn
 * conversation moved to Codex arrived as 90-200 KB of it. */
export const TRANSFER_MAX_BYTES = 1024 * 1024;
/** Share of the receiving model's context window the transfer may take, the
 * same half a written thread gets (thread-start.ts NATIVE_WINDOW_SHARE),
 * leaving the rest for the vendor's own system prompt, tools and the work. */
const TRANSFER_WINDOW_SHARE = 0.5;
/** Room argv needs beside the prompt (flags, ids, paths). */
const ARGV_HEADROOM_BYTES = 4 * 1024;


/** How many bytes a transfer may take.
 *
 * - `contextWindow` (tokens), when known: TRANSFER_WINDOW_SHARE of it,
 *   between TRANSFER_MIN_BYTES and TRANSFER_MAX_BYTES. Unknown: the default
 *   above (still held to `argvLimit` for a harness that takes it in argv).
 * - `argvLimit`: the harness takes its prompt as a command-line argument
 *   (maxPromptArgvBytes, 96 KB: Linux caps one argument at 128 KiB), so the
 *   whole prompt has to fit there or the turn fails before it starts. */
export function transferBudget(input: { contextWindow?: number; argvLimit?: number; capTokens?: number }): number {
  const byWindow = input.contextWindow && input.contextWindow > 0
    ? Math.floor(input.contextWindow * TRANSFER_WINDOW_SHARE * BYTES_PER_TOKEN)
    : TRANSFER_UNKNOWN_WINDOW_BYTES;
  // Never more than the compaction threshold (turn/vendor-thread-takeup.ts).
  const fromWindow = input.capTokens && input.capTokens > 0 ? Math.min(byWindow, Math.floor(input.capTokens * BYTES_PER_TOKEN)) : byWindow;
  const sized = Math.min(TRANSFER_MAX_BYTES, Math.max(TRANSFER_MIN_BYTES, fromWindow));
  return input.argvLimit ? Math.min(sized, Math.max(8 * 1024, input.argvLimit - ARGV_HEADROOM_BYTES)) : sized;
}

/** The receiving model's context window in tokens, where something has
 * reported it -- never a compiled-in table (vendor facts go stale):
 *
 * 1. what the vendor itself said on a turn of that harness and model
 *    (`lastUsage.contextWindow`, the newest such session);
 * 2. the models.dev catalog ClikCode or OpenCode already keeps on disk
 *    (read, never fetched here: this runs before a turn). */
export async function targetContextWindow(
  sessions: readonly HarnessSession[], harness: string, model: string | null | undefined,
  catalogFiles: readonly string[] = [],
): Promise<number | undefined> {
  if (!model) return undefined;
  const reported = sessions
    .filter((session) => session.nativeHarness === harness && (session.model === model || session.reported?.model === model)
      && (session.lastUsage?.contextWindow ?? 0) > 0)
    .sort((left, right) => Date.parse(right.lastUsage?.at ?? '') - Date.parse(left.lastUsage?.at ?? ''))[0];
  if (reported) return reported.lastUsage!.contextWindow;
  const bare = model.replace(/\[.*\]$/, '').split('/').at(-1)!;
  // A variant a vendor spells with a suffix (`-thinking`, an effort level) is the
  // same model, with the same window, as the catalog's plain id.
  const plain = bare.replace(/-(?:thinking|minimal|low|medium|high|xhigh|max)$/i, '');
  for (const file of catalogFiles) {
    const text = await readFile(file, 'utf8').catch(fallback('turn/transfer', ''));
    if (!text) continue;
    try {
      const catalog = JSON.parse(text) as Record<string, { models?: Record<string, { limit?: { context?: unknown } }> }>;
      for (const provider of Object.values(catalog)) {
        const context = (provider?.models?.[model] ?? provider?.models?.[bare] ?? provider?.models?.[plain])?.limit?.context;
        if (typeof context === 'number' && context > 0) return context;
      }
    } catch { /* fail-open-ok: an unreadable catalog only means the minimum budget */ }
  }
  return undefined;
}

function outcome(call: CanonicalToolCall): string {
  if (call.status === 'failed') return call.exitCode !== undefined ? ` (failed, exit ${call.exitCode})` : ' (failed)';
  if (call.status === 'unfinished') return ' (not finished)';
  return '';
}

/** A turn in full, with every output ClikCode retained. */
function verbatimTurn(turn: CanonicalTurn): string {
  const blocks: string[] = [];
  if (turn.user.trim() || turn.attachments.length) {
    const attached = turn.attachments.length ? `\n[attached: ${turn.attachments.join(', ')}]` : '';
    blocks.push(`<message role="user">\n${escapeFailoverContent(turn.user)}${escapeFailoverContent(attached)}\n</message>`);
  }
  const answer = turn.parts.map((part) => {
    if (part.type === 'text') return part.text;
    const output = part.call.output?.length ? `\n${part.call.output.map((line) => `  ${line}`).join('\n')}` : '';
    return `\n[tool: ${part.call.label}${outcome(part.call)}]${output}\n`;
  }).join('');
  const interrupted = turn.interrupted ? '\n[interrupted here: this answer was cut off]' : '';
  if (answer || interrupted) blocks.push(`<message role="assistant">\n${escapeFailoverContent(answer)}${interrupted}\n</message>`);
  return blocks.join('\n');
}

/** Frame an exact conversation transfer, preserving each carried turn in
 * order and in full. A note can account for history too large to fit. */
export function appendedTurnsPrompt(record: CanonicalRecord, request: string, historyNote?: string): string {
  const history = record.turns.map(verbatimTurn).filter(Boolean).join('\n\n');
  if (!history && !historyNote) return request;
  const context = [historyNote, history].filter(Boolean).join('\n\n');
  return `${FAILOVER_PREAMBLE}\n\n${context}\n\n<current_request>\n${escapeFailoverContent(request)}\n</current_request>`;
}

/** A fresh thread receives the same exact transcript format after provider
 * changes and parked-thread returns. Compaction remains a separate operation. */
export function transferPrompt(record: CanonicalRecord, request: string, options: { interrupted?: boolean; historyNote?: string } = {}): string {
  const turns = record.turns.map((turn, index) => options.interrupted && index === record.turns.length - 1
    ? { ...turn, interrupted: true } : turn);
  return appendedTurnsPrompt({ ...record, turns }, request, options.historyNote);
}
