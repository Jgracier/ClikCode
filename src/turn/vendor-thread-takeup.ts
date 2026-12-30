/** Taking a conversation up on a harness's fresh thread, and the edits a retry
 * makes to the answer written so far. */
import { sessionTranscriptMessages } from './checkpoint.js';
import type { HarnessSession } from '../session/model.js';
import { writeFullRecord } from '../session/full-record.js';
import { stateDirectory } from '../session/store/paths.js';
import { startConversationThread } from './thread-start.js';
import { workingSize } from './context-tune.js';
import { targetContextWindow } from './transfer.js';
import { canonicalRecord } from '../session/canonical.js';
import { nativeSessionStore } from '../session/discovery/registry.js';
import { modelsDevFiles } from '../harness/accounts/goose-discovery.js';
import { inspectNativeHarness } from '../harness/transport/native/inspect.js';
import { maxPromptArgvBytes } from '../runtime/lazy-bridge.js';
import { lifecycle, quiet } from '../runtime/lifecycle-log.js';
import { sessionTurnTransport, transportCanLoadThread } from '../harness/transport/select.js';
import { turnEnvironment } from './turn-environment.js';
import { CODEX_APP_SERVER_INPUT_LIMIT_BYTES, CODEX_PROMPT_HEADROOM_BYTES } from '../harness/transport/codex-input-budget.js';
import type { VendorTurnContext } from './vendor-turn-context.js';

const RETRY_EDITS = { clear: ['', 'replace'], 'new-paragraph': ['\n\n', 'append'] } as const;
type RetryEdit = keyof typeof RETRY_EDITS;

/** The two edits a retry makes to the answer, in the saved turn and on
 * screen alike: clear it, or start a new paragraph after it. Only these --
 * the model's own words reach the screen through emitResponseDelta alone. */
export function editAnswer(ctx: VendorTurnContext, edit: RetryEdit): void {
  ctx.checkpoint.response(RETRY_EDITS[edit][0], RETRY_EDITS[edit][1]);
  ctx.prompter?.response(RETRY_EDITS[edit][0], RETRY_EDITS[edit][1]);
}

/** A retry's answer: cleared, or continued in a new paragraph unless it
 * already ends in one. */
export function continueAnswer(ctx: VendorTurnContext, edit: RetryEdit): void {
  if (edit === 'clear' || !/\n\s*\n\s*$/.test(ctx.session.pendingTurn?.response ?? '')) editAnswer(ctx, edit);
}

/** The conversation, taken up by this harness without a live thread of its
 * own (thread-start.ts): written as its native thread where a writer for it
 * exists, else retold as a transfer. Returns what to send. `interrupted`:
 * the request continues the newest turn, whose journal (`withJournal`) or
 * copy holds the answer so far; `requestContext` is what that turn's
 * request carried besides its words (attached files), which the journal
 * does not keep. */
export async function takeUp(
  ctx: VendorTurnContext, request: string, options: { interrupted: boolean; withJournal: boolean; requestContext?: string },
): Promise<string> {
  const { session, harness, state, checkpoint } = ctx;
  const view = options.withJournal ? session : { ...session, pendingTurn: undefined };
  const record = canonicalRecord(view);
  const last = record.turns.at(-1);
  if (options.interrupted && options.requestContext && last) last.user = `${last.user}${options.requestContext}`;
  const transport = sessionTurnTransport(harness, session);
  const argvBound = transport === 'acp-cli' && harness.turn?.promptInput !== 'stdin';
  const contextWindow = await targetContextWindow(state.sessions, harness.command, ctx.model, modelsDevFiles()).catch(quiet('turn/vendor-thread-takeup'));
  const writer = nativeSessionStore(harness)?.writer;
  // The whole conversation is always kept in a file of ClikCode's own (the agent's
  // read-context tool and hindsight search it). The receiving provider is told nothing of
  // it: its thread is the conversation as it would hold it had the chat begun there.
  const recordPath = record.turns.length ? await writeFullRecord(view, stateDirectory()) : undefined;
  // What the model works with (context-tune.ts workingSize), as if the conversation had begun
  // there; a compaction ClikCode does itself (no native one, compaction-run.ts compactByRewrite)
  // fits it to half of that, so it is not due again at once.
  const threshold = workingSize(state.globalSettings, harness.command, ctx.model, contextWindow);
  const rewrite = Boolean(session.compaction?.rewrite);
  const capTokens = rewrite ? Math.floor(threshold / 2) : threshold;
  const start = await startConversationThread({
    record, request, interrupted: options.interrupted, harness, model: ctx.model,
    session,
    workspace: session.workspace ?? process.cwd(), environment: turnEnvironment(harness, ctx.account),
    ...(contextWindow ? { contextWindow } : {}), ...(argvBound ? { argvLimit: maxPromptArgvBytes() } : {}), capTokens,
    ...(transport === 'codex-app-server' ? { promptHeadroomBytes: CODEX_PROMPT_HEADROOM_BYTES } : {}),
    ...(transport === 'codex-app-server' ? { promptLimitBytes: CODEX_APP_SERVER_INPUT_LIMIT_BYTES } : {}),
    ...(writer ? {
      writer,
      acceptsTransport: (source) => transportCanLoadThread(harness, source, transport),
    } : {}),
    version: async () => (await inspectNativeHarness(harness)).version,
    onFallback: (reason) => lifecycle('thread.writer-fallback', { harness: harness.command, reason }),
  });
  lifecycle('thread.take-up', {
    harness: harness.command, how: start.kind, turns: record.turns.length, omitted: start.omitted, interrupted: options.interrupted,
    ...(recordPath ? { record: recordPath } : {}),
    ...(start.kind === 'transfer' ? { budget: start.budget, bytes: Buffer.byteLength(start.prompt, 'utf8'), contextWindow } : { contextWindow }),
  });
  // What the fresh thread holds only fitted, or not at all, is what recall searches (search/recall.ts).
  // A fitted thread holds the newest turns: recall starts where they do. A transfer that
  // carries them all is one retelling, not the vendor's own history: all of it is searched.
  if (start.omitted > 0) session.recallFrom = firstKeptMessage(session, start.omitted);
  else if (start.kind === 'transfer') session.recallFrom = session.messages?.length ?? 0;
  else delete session.recallFrom;
  if (rewrite) delete session.compaction!.rewrite;
  if (start.kind === 'native') {
    session.nativeSessionId = start.written.nativeId;
    session.nativeThreadAccountId = ctx.account.id;
    delete session.nativeSessionPreallocated;
    session.nativeThreadFitted = true;
    if (start.written.transport) session.nativeTransport = start.written.transport;
    else delete session.nativeTransport;
    await checkpoint.persistNow();
  }
  return start.prompt;
}

/** The index of the first message of the first turn a fitted thread kept: a turn opens at each
 * request, or at an answer with none before it (session/canonical.ts canonicalRecord). */
export function firstKeptMessage(session: HarnessSession, omittedTurns: number): number {
  const messages = sessionTranscriptMessages(session);
  let turns = 0;
  for (const [index, message] of messages.entries()) {
    if (message.role === 'user' || turns === 0) {
      if (turns === omittedTurns) return Math.min(index, session.messages?.length ?? 0);
      turns += 1;
    }
  }
  return session.messages?.length ?? 0;
}

/** A retry on a fresh thread (the old one already forgotten). The request is
 * always the user's own. A turn that already wrote (`wrote`) is taken up with
 * the answer so far in the carried conversation, marked cut off; one that
 * produced nothing is taken up as the request alone. The answer is cleared,
 * or continued in a new paragraph. Returns what to send. */
export async function retell(ctx: VendorTurnContext, request: string, edit: RetryEdit, wrote: boolean): Promise<string> {
  const prompt = await takeUp(ctx, request, { interrupted: wrote, withJournal: wrote, requestContext: ctx.requestContext });
  continueAnswer(ctx, edit);
  return prompt;
}
