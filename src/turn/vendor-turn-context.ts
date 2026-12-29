/** The state one vendor turn's attempts share, held in one object. */
import { accountSignedOutOnDisk } from '../commands/account.js';
import { diagnostic } from '../runtime/lifecycle-log.js';
import type { HarnessSession, HarnessState } from '../session/model.js';
import type { AiHarnessAccount, AiHarnessPermissionMode, AiLocalHarnessDefinition } from '../harness/definition.js';
import { resolveNativeModel } from '../harness/accounts/model-catalog.js';
import { accountRefusesModel } from '../harness/accounts/model-refusals.js';
import { ensureNativeHarness } from '../harness/transport/native/inspect.js';
import { harnessCanRunTurns, harnessSupportsImages, localHarnessForCommand, localHarnessForProvider } from '../runtime/lazy-bridge.js';
import { sessionTranscriptMessages } from './checkpoint.js';
import { turnAccounts, turnBackendForAccount } from './account-routing.js';
import { leavePersistentTransport } from './vendor-process.js';
import { startTurnCheckpoint, type DurableTurnCheckpoint } from './turn-journal.js';
import type { TurnObserver } from './observer.js';
import type { AccountTurnInput, TurnRunOptions } from './session-turn.js';
import { withResourceNotes } from './resource-notes.js';
import { turnPermissionOf } from './turn-permission.js';

/** What this turn has already tried: each recovery runs once per turn (or,
 * for a fresh native thread, once per account). */
interface AttemptState {
  /** Bounded to one attempt: signing in again is a reactive fallback, and
   * retrying more than once would risk a loop if login does not fix it. */
  authRetried: boolean;
  /** Whether this turn opened a standby for its failover account. */
  standbyOpened: boolean;
  /** A fresh native thread gets one recovery attempt per account. */
  nativeThreadRetried: boolean;
  contextRetried?: boolean;
  /** Models this turn moved off on its account because the vendor refused them (vendor-recovery.ts). */
  modelsRefused?: number;
}

export interface VendorTurnContext {
  readonly state: HarnessState;
  readonly session: HarnessSession;
  readonly harness: AiLocalHarnessDefinition;
  /** The mode this turn runs with, as turn-permission.ts resolves it (a mode the harness refuses on
   *  this machine is downgraded here, once): every launch path reads this, not the chat's raw setting. */
  readonly permissionMode: AiHarnessPermissionMode;
  readonly text: string;
  readonly startedAt: number;
  readonly signal: AbortSignal | undefined;
  readonly run: TurnRunOptions;
  readonly prompter: TurnObserver | undefined;
  readonly checkpoint: DurableTurnCheckpoint;
  readonly accounts: ReturnType<typeof turnAccounts>;
  /** What the request carried besides its words. A retry on a fresh thread
   * retells the conversation from ClikCode's copy, which holds only what was
   * typed -- without this the attached files were silently gone from it. (`!`
   * output needs nothing: it is its own message in that copy.) */
  readonly requestContext: string;
  readonly images: string[];
  readonly cliCarriesImages: boolean;
  readonly baseMessages: ReturnType<typeof sessionTranscriptMessages>;
  account: AiHarnessAccount;
  model: string | null;
  turnText: string;
  /** Recall's addition to `turnText` is still being found (vendor-turn.ts): the attempt starts its vendor meanwhile and waits for this just before the prompt goes. Never rejects. */
  textReady?: Promise<void>;
  /** The original request with attachments, before any handoff framing.
   * Fresh-thread recovery must never retell a prepared transfer as a request. */
  readonly askedText: string;
  readonly attempt: AttemptState;
}

export async function createVendorTurnContext(input: AccountTurnInput): Promise<VendorTurnContext> {
  const { state, session, text, prepared, startedAt, signal, run } = input;
  let { model, turnText } = input;
  const prompter = run.prompter;
  const harness = session.nativeHarness
    ? localHarnessForCommand(session.nativeHarness)
    : localHarnessForProvider(input.account.provider);
  if (!harness) throw new Error(`no native harness is registered for provider ${input.account.provider}`);
  if (!harnessCanRunTurns(harness)) throw new Error(`${harness.displayName} cannot execute centralized non-interactive turns`);
  if (harness.provider !== input.account.provider) throw new Error(`session provider ${harness.displayName} does not match account "${input.account.label}"`);
  // Installed before anything spawns it: model discovery below, then
  // whichever transport runs the turn -- the app-server and ACP ones too,
  // which spawn the binary themselves. A chat whose harness this machine
  // does not have (chosen elsewhere, or uninstalled since) installs it here
  // instead of failing "not found".
  await ensureNativeHarness(harness, prompter ? {
    reporter: {
      start: (label) => prompter.phase(label),
      done: (message) => diagnostic('vendor.installed', message),
      failed: () => undefined,
    },
  } : {});
  // Resolve a real model here too, not only when a session is OPENED.
  // A headless send -- `sessions send`, and every member of a fan-out --
  // never goes through the interactive open path, so it recorded no model
  // at all: the invocation landed with the field absent and usage could
  // not be attributed to anything. Cheap to call (the catalog is cached,
  // and an ACP session keeps it current) and persisted, so the next turn
  // on this session finds it already there.
  // A model the vendor refused on this account (model-refusals.ts) would be
  // refused again: the chat's model was usually a default resolved earlier and
  // saved, which then looks like a choice. Failover already preferred an
  // account that runs it; this is the account that turn got.
  const refused = model && accountRefusesModel(input.account, model) ? model : undefined;
  if (!model || refused) {
    model = await resolveNativeModel(harness, input.account) ?? null;
    if (model) session.model = model;
    if (refused && model) diagnostic('vendor.model-refused', `${harness.displayName} does not run ${refused} on ${input.account.label}; using ${model}`);
  }
  // A vendor that takes no images is sent none, and nothing about them in
  // words: the user is told, and the files stay attached.
  if (prepared.images.length && !harnessSupportsImages(harness)) {
    throw new Error(`Image attachments are not available for ${harness.displayName}. Clear them with /attachments clear.`);
  }
  const images = prepared.images;
  const cliCarriesImages = Boolean(harness.imageArgvPrefix);
  session.nativeHarness = harness.command;
  session.provider = harness.provider;
  session.workspace ??= process.cwd();
  // Persistent vendor threads already own their history. Materialize ClikCode's
  // transcript only when a handoff or fresh thread actually needs replay.
  let baseMessages: ReturnType<typeof sessionTranscriptMessages> | undefined;
  const checkpoint = await startTurnCheckpoint(state, session, text, run);
  const accounts = turnAccounts({
    state, session, prompter, matchesBackend: (item) => turnBackendForAccount(item) === 'vendor',
    model: model ?? undefined, ...(run.pinnedAccount ? { pinned: true } : {}),
    persist: () => checkpoint.persistNow(), current: () => context.account, adopt: (to) => { context.account = to; },
    beforeSwitch: () => leavePersistentTransport(session.id),
    signedOutOnDisk: accountSignedOutOnDisk,
  });
  const context: VendorTurnContext = {
    state, session, harness, permissionMode: turnPermissionOf(session, harness), text, startedAt, signal, run, prompter, checkpoint, accounts,
    requestContext: prepared.textContext, images, cliCarriesImages,
    get baseMessages() { return (baseMessages ??= sessionTranscriptMessages(session)); },
    account: input.account, model, turnText: withResourceNotes(session.id, turnText), askedText: turnText,
    attempt: { authRetried: false, standbyOpened: false, nativeThreadRetried: false },
  };
  return context;
}

/** The reasoning level to ask for: the conversation's, passed to the vendor as set. */
export const turnEffort = (ctx: VendorTurnContext): string | undefined => ctx.session.effort || undefined;
