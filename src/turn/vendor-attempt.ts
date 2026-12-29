/** One attempt of a vendor turn: run it on its transport. */
import { NotSignedInError } from './not-signed-in.js';
import { harnessCommand } from '../session/state/paths.js';
import { adoptListedNativeId } from '../session/discovery/cli-listing.js';
import { sessionTurnTransport } from '../harness/transport/select.js';
import type { NativeTurnResult } from '../harness/protocol/turn-result.js';
import { isTurnCancelled, turnCancelledError } from '../agent/cancellation.js';
import { lifecycle } from '../runtime/lifecycle-log.js';
import { turnEnvironment } from './turn-environment.js';
import { withWorkspaceNote } from './workspace-note.js';
import { gooseDrivenEnvironment } from './goose-driven-account.js';
import { localHarnessForCommand } from '../runtime/lazy-bridge.js';
import { requestAcpPrompt } from '../acp/prompt.js';
import { createCliAcpPrompt } from '../acp/cli-prompt.js';
import { runVendorSessionAttempt } from './vendor-session-attempt.js';
import { signInForTurn } from './vendor-sign-in.js';
import { openFailoverStandby } from './vendor-standby.js';
import type { VendorObserver, VendorTransport } from './vendor-observer.js';
import { turnEffort, type VendorTurnContext } from './vendor-turn-context.js';
import { compactThresholdLaunch } from './compaction-run.js';

/** What an attempt did, for the recovery or the completion that follows it. */
export interface AttemptRecord {
  /** The error the transport threw, when it threw. */
  caughtTurnFailure: Error | undefined;
  result: NativeTurnResult;
  streamError: { message: string; statusCode?: number; kind?: string } | undefined;
  cliOutputStarted: boolean;
  /** Where this attempt's text begins, and whether an earlier attempt had
   * already written: a refusal the vendor streams as text is no answer. */
  responseBefore: number;
  wroteBefore: boolean;
  environment: Readonly<Record<string, string>>;
  transport: VendorTransport;
}

/** Before an attempt spawns the vendor. The vendor's own configuration, MCP
 * servers, skills and hooks are the vendor's: nothing is written into them. */
async function prepareAttempt(ctx: VendorTurnContext) {
  const { harness, session } = ctx;
  // A vendor with an auto-compaction threshold of its own compacts at ClikCode's, mid-turn.
  const threshold = await compactThresholdLaunch(harness, ctx.state, ctx.model ?? session.reported?.model ?? null, session);
  const launchEnvironment = (): Record<string, string> => ({
    ...turnEnvironment(harness, ctx.account, ctx.permissionMode),
    // Goose on another agent's CLI runs it as one of the user's own accounts.
    ...gooseDrivenEnvironment(harness, ctx.model, ctx.state.accounts, localHarnessForCommand),
    ...threshold.environment,
  });
  let environment = launchEnvironment();
  // A provider with no signed-in account is signed in to when it is used
  // -- here, as its turn starts -- never when it is merely chosen (opening
  // ClikCode picks one without asking anything).
  if (ctx.account.status === 'needs_login' && !ctx.attempt.authRetried) {
    if (!await signInForTurn(ctx, environment)) {
      throw new NotSignedInError(`${harness.displayName} is not signed in. Run \`${harnessCommand()} accounts login ${harness.command}\`.`, harness.command, harness.provider, harness.displayName);
    }
    // Login can replace the selected account or write a key into its profile.
    environment = launchEnvironment();
  }
  // Goose resumes by its own id what was created under ClikCode's name.
  if (await adoptListedNativeId(harness, session, environment)) await ctx.checkpoint.persistNow();
  const transport = sessionTurnTransport(harness, session);
  return { environment, compactConfig: threshold.config, transport };
}

/** Runs one attempt; a stopped or oversized one throws, any other failure is
 * recorded for the recovery to decide on. */
export async function runAttempt(ctx: VendorTurnContext, observer: VendorObserver): Promise<AttemptRecord> {
  const started = Date.now();
  const { harness, session, checkpoint } = ctx;
  const { environment, compactConfig, transport } = await prepareAttempt(ctx);
  observer.beginAttempt(transport);
  // A fresh native thread with prior ClikCode messages: see above. Also
  // covers an id ClikCode minted that the vendor never confirmed.
  let caughtTurnFailure: Error | undefined;
  let result: NativeTurnResult | undefined;
  let streamError: AttemptRecord['streamError'];
  let cliOutputStarted = false;
  const responseBefore = session.pendingTurn?.response?.length ?? 0;
  const wroteBefore = Boolean(session.pendingTurn?.outputStarted);
  observer.resetAttempt();
  const runAdaptedTurn = async (): Promise<NativeTurnResult> => {
    await ctx.textReady;
    if (ctx.images.length && !ctx.cliCarriesImages) {
      throw new Error(`Image attachments are not available for ${harness.displayName} over its CLI. Clear them with /attachments clear.`);
    }
    const turnText = withWorkspaceNote(harness, ctx.turnText, session.workspace);
    const adapter = createCliAcpPrompt({
      harness, session, permissionMode: ctx.permissionMode, model: ctx.model, environment,
      images: ctx.images, run: ctx.run, checkpoint,
      effort: turnEffort(ctx), sharedObserver: observer.sharedObserver,
      onOutputStart: () => { cliOutputStarted = true; },
      onStreamError: (error) => { streamError = error; },
    }, ctx.signal);
    const reply = await requestAcpPrompt(adapter.request, session.id, [{ type: 'text', text: turnText }]);
    if (reply.stopReason === 'cancelled') throw turnCancelledError();
    return reply.result;
  };
  openFailoverStandby(ctx, transport);
  try {
    if (transport === 'acp-cli') {
      result = await runAdaptedTurn();
    } else {
      result = await runVendorSessionAttempt({
        harness, account: ctx.account, session, transport, permissionMode: ctx.permissionMode, turnText: withWorkspaceNote(harness, ctx.turnText, session.workspace), textReady: ctx.textReady, finalText: () => withWorkspaceNote(harness, ctx.turnText, session.workspace), model: ctx.model, environment, compactConfig,
        images: ctx.images, signal: ctx.signal, run: ctx.run, checkpoint,
        sharedObserver: observer.sharedObserver, effort: turnEffort(ctx), onSessionId: observer.onSessionId,
      });
    }
  } catch (error) {
    if (isTurnCancelled(error)) {
      lifecycle('vendor.attempt', { harness: harness.command, transport, ms: Date.now() - started, outcome: 'cancelled' });
      observer.recordUnfinishedAttempt('stopped');
      throw error;
    }
    if ((error as NodeJS.ErrnoException).code === 'ERR_PROMPT_TOO_LARGE') { observer.recordUnfinishedAttempt('error'); throw error; }
    caughtTurnFailure = error instanceof Error ? error : new Error(String(error));
  }
  lifecycle('vendor.attempt', {
    harness: harness.command, transport, ...(ctx.model ? { model: ctx.model } : {}),
    ms: Date.now() - started, outcome: caughtTurnFailure || result?.isError ? 'error' : 'ok',
  });
  return {
    caughtTurnFailure,
    result: caughtTurnFailure ? { isError: true, text: caughtTurnFailure.message } : result!,
    streamError, cliOutputStarted, responseBefore, wroteBefore, environment, transport,
  };
}
