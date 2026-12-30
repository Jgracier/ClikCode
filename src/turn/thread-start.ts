/** The one way a provider takes up a conversation it has no live thread for.
 *
 * Every route there -- a provider switch, switching back to one used before,
 * a fork, "Resume in", an account failover whose thread could not be carried,
 * a thread the vendor no longer knows -- ends here, and one rule decides:
 *
 *   (a) the target harness has a native-thread writer (NativeSessionStore
 *       `writer`) that accepts the installed vendor build: the canonical
 *       record is written as the vendor's own thread, in the taking-over
 *       account's profile, and the turn resumes it by id. The vendor then
 *       holds the conversation as if it had been there all along.
 *   (b) otherwise: the transfer prompt (turn/transfer.ts).
 *
 * Either way the conversation is fitted to the receiving model first: the
 * newest whole turns that fit, nothing added, nothing summarized. A chat that
 * began in that provider would have been compacted by the vendor long before
 * it reached a size the model cannot hold, so the thread starts where that
 * chat would be, and the vendor compacts it normally from there.
 *
 * A writer that declines, fails or throws is (b) for that turn: the transfer
 * always works, so nothing here can fail the turn. So is a model route that
 * keeps no history (keepsNoHistory): a written thread would be resumed into
 * a provider that never sees it. */

import { quiet } from '../runtime/lifecycle-log.js';
import type { AiLocalHarnessDefinition } from '../harness/definition.js';
import { type CanonicalRecord, type CanonicalTurn } from '../session/canonical.js';
import type { NativeSessionEnvironment, NativeThreadWriter, NativeThreadWritten } from '../session/discovery/stores.js';
import { modelProvider } from '../runtime/lazy-bridge.js';
import { historyBudget, transferBudget, transferPrompt } from './transfer.js';
import { contextTokens } from './compaction.js';
import type { HarnessSession } from '../session/model.js';

/** The model runs behind a provider that keeps no history between one-shot
 * turns (catalog `turn.statelessProviders`: Goose's `claude-code`). Its
 * thread is forgotten after every turn, and no thread is written for it:
 * only the transfer reaches the model. */
export function keepsNoHistory(
  harness: AiLocalHarnessDefinition, model: string | null, session?: { statelessRoutes?: readonly string[] },
): boolean {
  if (harness.turn?.stateless) return true;
  // What an earlier turn of this chat found out (see rememberStatelessRoute).
  if (session?.statelessRoutes?.includes(statelessRouteKey(harness, model))) return true;
  if (!model) return false;
  // Both catalog declarations name providers that forget the thread: Goose's
  // `statelessProviders`, OpenClaw's `statelessRoute.values` (the route its
  // result reports, which is also the provider prefix of the model).
  const stateless = [...(harness.turn?.statelessProviders ?? []), ...(harness.turn?.statelessRoute?.values ?? [])];
  return stateless.length > 0 && stateless.includes(modelProvider(harness, model) ?? '');
}

const statelessRouteKey = (harness: Pick<AiLocalHarnessDefinition, 'command'>, model: string | null): string => `${harness.command}:${model ?? ''}`;

/** A turn's result said its route keeps no history (catalog
 * `turn.statelessRoute`). OpenClaw answers `anthropic/claude-opus-5` through
 * the `claude` program, and nothing in that name says so: the second turn of
 * such a chat resumed a thread the provider had never seen and answered "this
 * session has no prior messages". */
export function rememberStatelessRoute(
  session: { statelessRoutes?: string[] }, harness: Pick<AiLocalHarnessDefinition, 'command'>, model: string | null,
): void {
  const key = statelessRouteKey(harness, model);
  if (!session.statelessRoutes?.includes(key)) session.statelessRoutes = [...session.statelessRoutes ?? [], key];
}

type ThreadStart =
  /** Resume `written.nativeId`; send `prompt` (the request itself). */
  | { kind: 'native'; written: NativeThreadWritten; prompt: string; omitted: number }
  /** A fresh thread; send `prompt` (the transfer, ending in the request). */
  | { kind: 'transfer'; prompt: string; budget: number; omitted: number };

export interface ThreadStartInput {
  record: CanonicalRecord;
  /** What to answer now: the user's request as the turn would send it, or
   * the interrupted turn's own request, sent again. */
  request: string;
  /** The record's newest turn was cut off; `request` is that turn's request again. */
  interrupted: boolean;
  harness: AiLocalHarnessDefinition;
  workspace: string;
  /** The taking-over account's environment for this harness. */
  environment: NativeSessionEnvironment;
  model: string | null;
  /** The receiving model's context window in tokens, where known. */
  contextWindow?: number;
  /** The most it may carry, in tokens (historyBudget). */
  capTokens?: number;
  /** Text appended after thread take-up that is part of the same model input. */
  promptHeadroomBytes?: number;
  /** A transport's hard serialized input ceiling, independent of the model window. */
  promptLimitBytes?: number;
  /** Bytes a prompt may take when it travels in argv; absent when the turn's
   * transport passes it another way (stdin, ACP, app-server). */
  argvLimit?: number;
  /** The chat, for what its earlier turns learnt about this model's route. */
  session?: { statelessRoutes?: readonly string[] };
  /** The writer for this harness, if any (registry: nativeSessionStore). */
  writer?: NativeThreadWriter;
  acceptsTransport?: (transport: NativeThreadWritten['transport']) => boolean;
  /** The installed vendor build (first line of `--version`). */
  version?: () => Promise<string | undefined>;
  /** Told why a writer was not used, for the lifecycle log. */
  onFallback?: (reason: string) => void;
}

/** What a writer serializes of a turn: the request and the ordered parts.
 * `assistant` and `tools` repeat what the parts hold, so counting the whole
 * object measured every turn about twice over. */
function writtenBytes(turn: CanonicalTurn): number {
  return Buffer.byteLength(turn.user, 'utf8') + Buffer.byteLength(JSON.stringify(turn.parts), 'utf8');
}

export function writtenRecordBytes(turns: readonly CanonicalTurn[]): number {
  return turns.reduce((sum, turn) => sum + writtenBytes(turn), 0);
}

/** The newest whole turns that fit `maxBytes`: what a thread of this size holds, as it
 * would have if the chat had begun in the receiving provider. Nothing marks the turns
 * left out: the thread is the conversation as that provider would hold it.
 *
 * Written whole regardless, a long chat outran the model before it began: 1,496 turns went
 * into a 1M-token Claude thread as 15.6M tokens, and Claude Code compacted it on every turn,
 * shedding a few hundred thousand tokens each time. */
export function newestTurnsThatFit(record: CanonicalRecord, maxBytes: number): { record: CanonicalRecord; omitted: number } {
  if (writtenRecordBytes(record.turns) <= maxBytes) return { record, omitted: 0 };
  let first = record.turns.length;
  let used = 0;
  while (first > 0 && used + writtenBytes(record.turns[first - 1]!) <= maxBytes) {
    first -= 1;
    used += writtenBytes(record.turns[first]!);
  }
  return { record: { ...record, turns: record.turns.slice(first) }, omitted: first };
}

async function written(input: ThreadStartInput, record: CanonicalRecord): Promise<{ written: NativeThreadWritten } | undefined> {
  const writer = input.writer;
  if (!writer || !record.turns.length) return undefined;
  if (writer.transport && input.acceptsTransport && !input.acceptsTransport(writer.transport)) {
    input.onFallback?.(`${input.harness.command} thread writer uses a different session store`);
    return undefined;
  }
  if (keepsNoHistory(input.harness, input.model, input.session)) {
    input.onFallback?.(`${input.model} keeps no history: a written ${input.harness.command} thread would not reach it`);
    return undefined;
  }
  try {
    const context = {
      harness: input.harness, workspace: input.workspace, environment: input.environment, model: input.model,
      version: await input.version?.().catch(quiet('turn/thread-start')),
    };
    if (!await writer.versionOk(context)) {
      input.onFallback?.(`${input.harness.command} ${context.version ?? '(version unknown)'} is not a build its thread writer was verified against (${writer.testedVersions.join(', ') || 'none'})`);
      return undefined;
    }
    const result = await writer.write(record, context);
    if (result?.nativeId && input.acceptsTransport && !input.acceptsTransport(result.transport)) {
      input.onFallback?.(`${input.harness.command} thread writer uses a different session store`);
      return undefined;
    }
    if (!result?.nativeId) input.onFallback?.(`${input.harness.command} thread writer declined`);
    return result?.nativeId ? { written: result } : undefined;
  } catch (error) {
    // fail-open-ok: a transfer always works; a writer is an improvement on it.
    input.onFallback?.(`${input.harness.command} thread writer failed: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
}

export async function startConversationThread(input: ThreadStartInput): Promise<ThreadStart> {
  const headroom = input.promptHeadroomBytes ?? 0;
  const promptLimit = input.promptLimitBytes === undefined ? undefined : input.promptLimitBytes - headroom;
  const requestBytes = Buffer.byteLength(input.request, 'utf8');
  if (promptLimit !== undefined && (promptLimit <= 0 || requestBytes > promptLimit)) {
    throw new Error('This request and its carried context exceed Codex’s input limit. Shorten the request or start a new chat.');
  }
  // The request is sent beside the thread, so it comes out of the same room.
  const native = newestTurnsThatFit(input.record, historyBudget(input) - requestBytes);
  const wrote = await written(input, native.record);
  if (wrote) return { kind: 'native', ...wrote, prompt: input.request, omitted: native.omitted };
  const totalBudget = transferBudget({
    ...(input.contextWindow ? { contextWindow: input.contextWindow } : {}),
    ...(input.argvLimit ? { argvLimit: input.argvLimit } : {}),
    ...(input.capTokens ? { capTokens: input.capTokens } : {}),
  });
  const budget = Math.min(totalBudget - headroom, promptLimit ?? totalBudget);
  if (budget <= 0 || requestBytes > budget) {
    throw new Error('This request and its carried context exceed Codex’s input limit. Shorten the request or start a new chat.');
  }
  // The transfer's framing and escaping add to the turns' own bytes, so the fit
  // is repeated on what is left until the whole prompt is within the budget.
  let room = budget - requestBytes;
  for (;;) {
    const fitted = newestTurnsThatFit(input.record, room);
    const prompt = transferPrompt(fitted.record, input.request, { interrupted: input.interrupted });
    const excess = Buffer.byteLength(prompt, 'utf8') - budget;
    if (excess <= 0) return { kind: 'transfer', budget, omitted: fitted.omitted, prompt };
    room = Math.min(room - excess, writtenRecordBytes(fitted.record.turns) - 1);
  }
}

/** A thread whose size nothing has measured and that a fitting take-up did not write: an earlier
 * build wrote the whole conversation into it whatever the model could hold (1,332 turns into a
 * 1M window as 11M tokens), and the first call would only compact it again. True when the record
 * is more than the model's window takes at a start, so the thread is let go and taken up fitted
 * before the turn rather than after one that fails. A measured thread is judged by its reading
 * (turn/vendor-turn.ts), a fitted one is already within the window. One parked while the conversation
 * was on another provider comes back with neither a reading nor a window. */
export function unfittedThread(
  session: Pick<HarnessSession, 'nativeSessionId' | 'nativeSessionPreallocated' | 'nativeThreadFitted' | 'lastUsage'>, record: () => CanonicalRecord,
): boolean {
  if (!session.nativeSessionId || session.nativeSessionPreallocated || session.nativeThreadFitted) return false;
  const usage = session.lastUsage;
  if (contextTokens(usage) !== undefined) return false;
  // A thread coming back from another provider has no reading and no window yet: it is judged
  // against the budget for a window nobody knows.
  return writtenRecordBytes(record().turns) > historyBudget({ contextWindow: usage?.contextWindow });
}
