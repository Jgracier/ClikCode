/** The one way a provider takes up a conversation it has no live thread for.
 *
 * Every route there -- a provider switch, switching back to one used before,
 * a fork, "Resume in", an account failover whose thread could not be carried,
 * a thread the vendor no longer knows -- ends here, and one rule decides:
 *
 *   (a) the target harness has a native-thread writer (NativeSessionStore
 *       `writer`) that accepts the installed vendor build: the whole canonical
 *       record is written as the vendor's own thread, in the taking-over
 *       account's profile, and the turn resumes it by id. The vendor then
 *       holds the conversation exactly as if it had been there all along.
 *   (b) otherwise: the transfer prompt (turn/transfer.ts), sized to the model
 *       that receives it.
 *
 * A writer that declines, fails or throws is (b) for that turn: the transfer
 * always works, so nothing here can fail the turn. So is a model route that
 * keeps no history (keepsNoHistory): a written thread would be resumed into
 * a provider that never sees it. */

import { quiet } from '../runtime/lifecycle-log.js';
import type { AiLocalHarnessDefinition } from '../harness/definition.js';
import { type CanonicalRecord, type CanonicalTurn } from '../session/canonical.js';
import { fullRecordNote, type RecordReach } from '../session/full-record.js';
import type { NativeSessionEnvironment, NativeThreadWriter, NativeThreadWritten } from '../session/discovery/stores.js';
import { modelProvider } from '../runtime/lazy-bridge.js';
import { transferBudget, transferPrompt } from './transfer.js';
import { wrapResourceNote } from './resource-note-text.js';
import { BYTES_PER_TOKEN } from '../agent/token-measure.js';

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
  /** The most it may carry, in tokens (nativeThreadBudget). */
  capTokens?: number;
  /** Explicit compaction or recovery from a thread the provider cannot compact. */
  rewrite?: boolean;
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
  /** Where the whole conversation is (session/full-record.ts), named in one line
   * when older turns do not fit the receiving model. */
  recordReach?: RecordReach;
  /** The installed vendor build (first line of `--version`). */
  version?: () => Promise<string | undefined>;
  /** Told why a writer was not used, for the lifecycle log. */
  onFallback?: (reason: string) => void;
}

/** Share of the receiving model's context window a written thread may take:
 * the conversation itself, so more than a transfer's retelling, and the rest
 * for the vendor's system prompt, tools and the work. A whole conversation
 * written regardless overflowed the model (365K tokens into a 262K one) or a
 * free plan's whole day (Grok: 603K of 500K tokens) before the turn began. */
const NATIVE_WINDOW_SHARE = 0.5;
/** The budget when nothing has reported the model's window. */
const NATIVE_DEFAULT_BYTES = 400 * 1024;

/** `capTokens`: the most a handoff may carry (turn/vendor-thread-takeup.ts: the compaction
 * threshold), so a conversation never arrives past the size it would be compacted at. */
export function nativeThreadBudget(contextWindow?: number, capTokens?: number): number {
  const byWindow = contextWindow && contextWindow > 0 ? Math.floor(contextWindow * NATIVE_WINDOW_SHARE * BYTES_PER_TOKEN) : NATIVE_DEFAULT_BYTES;
  return capTokens && capTokens > 0 ? Math.min(byWindow, Math.floor(capTokens * BYTES_PER_TOKEN)) : byWindow;
}

/** What a writer serializes of a turn: the request and the ordered parts.
 * `assistant` and `tools` repeat what the parts hold, so counting the whole
 * object measured every turn about twice over. */
function writtenBytes(turn: CanonicalTurn): number {
  return Buffer.byteLength(turn.user, 'utf8') + Buffer.byteLength(JSON.stringify(turn.parts), 'utf8');
}

function writtenRecordBytes(turns: readonly CanonicalTurn[]): number {
  return turns.reduce((sum, turn) => sum + writtenBytes(turn), 0);
}

/** The newest turns that fit `maxBytes`, each exactly as it happened -- never shortened,
 * summarised or outlined. What does not fit stays in ClikCode's record, and
 * one line on the first kept turn says where (`recordReach`).
 *
 * Written whole regardless, a long chat outran the model before it began: 1,496 turns went
 * into a 1M-token Claude thread as 15.6M tokens, and Claude Code compacted it on every turn,
 * shedding a few hundred thousand tokens each time. */
export function newestTurnsThatFit(record: CanonicalRecord, maxBytes: number, recordReach?: RecordReach): { record: CanonicalRecord; omitted: number; note?: string } {
  if (writtenRecordBytes(record.turns) <= maxBytes) return { record, omitted: 0 };
  const note = (omitted: number): string =>
    `[ClikCode: the ${omitted} earlier turn${omitted === 1 ? ' is' : 's are'} not in this thread.${recordReach ? ` ${fullRecordNote(recordReach)}` : ''}]\n\n`;
  const room = maxBytes - Buffer.byteLength(note(record.turns.length), 'utf8');
  let first = record.turns.length;
  let used = 0;
  while (first > 0 && used + writtenBytes(record.turns[first - 1]!) <= room) {
    first -= 1;
    used += writtenBytes(record.turns[first]!);
  }
  if (first === 0) return { record, omitted: 0 };
  if (first === record.turns.length) return { record: { ...record, turns: [] }, omitted: first, note: note(first) };
  const kept = record.turns.slice(first);
  return { record: { ...record, turns: [{ ...kept[0]!, user: `${note(first)}${kept[0]!.user}` }, ...kept.slice(1)] }, omitted: first };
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
  if (promptLimit !== undefined && (promptLimit <= 0 || Buffer.byteLength(input.request, 'utf8') > promptLimit)) {
    throw new Error('This request and its carried context exceed Codex’s input limit. Shorten the request or start a new chat.');
  }
  const fit = (bytes: number) => newestTurnsThatFit(input.record, bytes, input.recordReach);
  const withNote = (note?: string) => note ? `${wrapResourceNote(note)}\n\n${input.request}` : input.request;
  // A provider-native thread is the conversation, not a context-sized excerpt
  // of it. Import the complete canonical record and let that provider apply
  // its own normal context management after the user's next turn.
  const native = input.rewrite ? fit(nativeThreadBudget(input.contextWindow, input.capTokens) - Buffer.byteLength(input.request, 'utf8')) : { record: input.record, omitted: 0 };
  const wrote = await written(input, native.record);
  if (wrote) return { kind: 'native', ...wrote, prompt: input.request, omitted: native.omitted };
  const totalBudget = transferBudget({
    ...(input.contextWindow ? { contextWindow: input.contextWindow } : {}),
    ...(input.argvLimit ? { argvLimit: input.argvLimit } : {}),
    ...(input.capTokens ? { capTokens: input.capTokens } : {}),
  });
  const budget = Math.min(totalBudget - headroom, promptLimit ?? totalBudget);
  const requestBytes = Buffer.byteLength(input.request, 'utf8');
  if (budget <= 0 || requestBytes > budget) {
    throw new Error('This request and its carried context exceed Codex’s input limit. Shorten the request or start a new chat.');
  }
  // If the target cannot import native history, never silently remove old
  // turns to make a transfer appear successful. The user can explicitly
  // compact the conversation or select a provider that accepts a native thread.
  if (input.rewrite) {
    const rewriteBudget = Math.min(budget, nativeThreadBudget(input.contextWindow, input.capTokens));
    let room = rewriteBudget - requestBytes;
    for (;;) {
      const fitted = fit(room);
      const prompt = fitted.note ? withNote(fitted.note) : transferPrompt(fitted.record, input.request, { interrupted: input.interrupted });
      const excess = Buffer.byteLength(prompt, 'utf8') - (fitted.record.turns.length ? rewriteBudget : budget);
      if (excess <= 0) return { kind: 'transfer', budget, omitted: fitted.omitted, prompt };
      if (!fitted.record.turns.length) throw new Error('This request leaves no room for the conversation record note. Shorten the request and try again.');
      room = Math.min(room - excess, writtenRecordBytes(fitted.record.turns) - 1);
    }
  }
  const prompt = transferPrompt(input.record, input.request, { interrupted: input.interrupted });
  if (Buffer.byteLength(prompt, 'utf8') > budget) {
    throw new Error('This provider cannot accept the full conversation in one turn. Compact the conversation explicitly or choose a provider that can resume its full history.');
  }
  return {
    kind: 'transfer', budget, omitted: 0,
    prompt,
  };
}
