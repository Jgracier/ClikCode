/** One ACP or app-server attempt, with a CLI fallback where the vendor permits it. */
import { refreshAcpAgent } from '../harness/transport/native/install.js';
import { clearNativeHarnessInspectionCache } from '../harness/transport/native/inspect.js';
import { diagnostic, lifecycle, quiet } from '../runtime/lifecycle-log.js';
import type { AiHarnessAccount, AiHarnessPermissionMode, AiLocalHarnessDefinition } from '../harness/definition.js';
import type { LiveSettings } from './live-settings.js';
import type { HarnessSession } from '../session/model.js';
import type { HarnessTurnObserver } from '../harness/events/turn-observer.js';
import { cliThreadTransport, type HarnessTurnTransport } from '../harness/transport/select.js';
import type { NativeTurnResult } from '../harness/protocol/turn-result.js';
import type { DurableTurnCheckpoint } from './turn-journal.js';
import { setPlanMode } from './turn-steps.js';
import type { TurnRunOptions } from './session-turn.js';
import { runCodexAppServerTurn, type CodexAppServerTurnInput, type CodexSession } from '../harness/transport/codex-app-server.js';
import { runAcpTurn, type AcpSession, type AcpTurnInput } from '../harness/transport/acp-client.js';
import { optionIdsForControl } from '../harness/options.js';
import { appServerThreadOverrides, declaredOptionArgv } from '../harness/transport/options.js';
import { recordDerivedUsage } from '../harness/accounts/stream-usage.js';
import { readAcpUsageFile } from '../harness/transport/acp-usage-file.js';
import { turnShareOf } from '../harness/protocol/turn-usage.js';
import type { TurnUsage } from '../harness/protocol/turn-usage.js';
import { codexRateLimitsReading } from '../harness/accounts/usage-probes.js';
import { harnessAcpLaunch, localHarnessCapabilityManifest, promptExceedsArgvLimit } from '../runtime/lazy-bridge.js';
import { closePersistentTransport, openStandby, persistentTransportFor, transportWorkRunning, vendorChildKey } from './vendor-process.js';
import { isTurnCancelled } from '../agent/cancellation.js';
import { recordLiveModelCatalog } from '../harness/accounts/model-catalog.js';
import { turnPermissionMode } from './turn-permission.js';

const ignoredOptionsSaid = new Map<string, string>();

export async function runVendorSessionAttempt(input: {
  harness: AiLocalHarnessDefinition;
  account: AiHarnessAccount;
  session: HarnessSession;
  transport: Extract<HarnessTurnTransport, 'acp' | 'codex-app-server'>;
  /** The turn's mode (VendorTurnContext.permissionMode): the chat's setting as this harness takes it here. */
  permissionMode: AiHarnessPermissionMode;
  turnText: string;
  /** Recall is still adding to the request: the vendor is started up to its prompt meanwhile, then `finalText()` is sent (vendor-turn.ts). */
  textReady?: Promise<void>;
  finalText?: () => string;
  model: string | null;
  environment: Record<string, string>;
  /** The thread config that sets the vendor's own compaction threshold (compaction-run.ts). */
  compactConfig?: Record<string, unknown>;
  images: string[];
  signal?: AbortSignal;
  run: TurnRunOptions;
  checkpoint: DurableTurnCheckpoint;
  sharedObserver: HarnessTurnObserver;
  effort?: string;
  onSessionId: (id: string) => Promise<void>;
  runCli: () => Promise<NativeTurnResult>;
}): Promise<NativeTurnResult> {
  const { harness, account, session, transport, permissionMode, model, environment, compactConfig, images, signal, run, checkpoint, sharedObserver, effort, onSessionId, runCli } = input;
  const prompter = run.prompter;
  let turnText = input.turnText;
  let result: NativeTurnResult;
  // ACP and the app-server own session identity: never hand them an id
  // ClikCode minted for a CLI attempt that the vendor never confirmed.
  if (session.nativeSessionPreallocated) {
    session.nativeSessionId = undefined;
    delete session.nativeSessionPreallocated;
  }
  // The vendor's way of taking a message into its running turn, handed to the broker as it is: Codex takes one
  // at any moment, ACP when no tool call is open (acp-client.ts). The broker records it under the id the
  // composer shows it by, so the saved steer matches its row by identity.
  const onSteerReady: HarnessTurnObserver['onSteerReady'] = (port) => run.liveInput?.setSteerPort(port);
  const persistent = run.persistentTransports
    ? persistentTransportFor(session.id, transport, vendorChildKey(harness, account, environment, session.workspace))
    : undefined;
  // Started up to the prompt (the way a warm-up does, prepareVendorAhead) while the request is still being added to, then the
  // request as it stands. A failed start is left for the turn itself to meet and report.
  const settleText = async (prepare: () => Promise<unknown>): Promise<void> => {
    if (!input.textReady) return;
    if (persistent) await prepare().catch(quiet('turn/vendor-prepare'));
    await input.textReady;
    if (input.finalText) turnText = input.finalText();
  };
  try {
    if (transport === 'codex-app-server') {
      const launch = codexLaunchInput({ harness, account, session, model, effort, environment, compactConfig, live: run.liveSettings });
      await settleText(() => (persistent!.session as CodexSession).runTurn({ ...launch.input, prompt: '', prepareOnly: true, signal, onSessionId }));
      // The user's own option going unapplied is theirs to know -- once per
      // chat and set of options, not as a note on every turn.
      const ignored = launch.unmapped.join(', ');
      if (ignored && ignoredOptionsSaid.get(session.id) !== ignored) {
        ignoredOptionsSaid.set(session.id, ignored);
        diagnostic('vendor.app-server-ignores', `${harness.displayName}: ${ignored}`);
      }
      const codexInput: CodexAppServerTurnInput = {
        ...launch.input, prompt: turnText, images, signal, onSessionId,
        ...(run.compaction ? { compact: true } : {}),
        ...sharedObserver,
        onSteerReady,
      };
      result = persistent ? await (persistent.session as CodexSession).runTurn(codexInput) : await runCodexAppServerTurn(codexInput);
    } else {
      const acpLaunch = acpLaunchInput({ harness, account, session, permissionMode, model, effort, environment, checkpoint, prompter, live: run.liveSettings });
      await settleText(() => (persistent!.session as AcpSession).runTurn({ ...acpLaunch, prompt: '', prepareOnly: true, signal, onSessionId }));
      const acpInput: AcpTurnInput = {
        ...acpLaunch,
        prompt: turnText, signal, images, onSessionId,
        ...sharedObserver,
        onSteerReady,
      };
      // An agent that keeps its usage only in its session file (Cline): the
      // turn's share is what the file's total grew by.
      const usageFile = harness.acp?.usageFile;
      const usageBefore = usageFile && session.nativeSessionId
        ? await readAcpUsageFile(usageFile, session.nativeSessionId, environment) ?? {}
        : {};
      // An effort the agent's ACP does not offer is worth a CLI fallback only when the CLI can take the prompt: one past
      // its argv limit (a carried-over conversation) it refuses before starting, so the turn stays on ACP at the agent's
      // own effort instead.
      const runAcp = async (): Promise<NativeTurnResult> => {
        try {
          return persistent ? await (persistent.session as AcpSession).runTurn(acpInput) : await runAcpTurn(acpInput);
        } catch (error) {
          if (!(error as { acpUnsupportedEffort?: boolean }).acpUnsupportedEffort || !promptExceedsArgvLimit(harness, turnText)) throw error;
          lifecycle('vendor.acp-effort-default', { harness: harness.command, effort: effort ?? null, reason: 'prompt past the CLI argv limit' });
          const atDefault = { ...acpInput, effort: undefined };
          return persistent ? await (persistent.session as AcpSession).runTurn(atDefault) : await runAcpTurn(atDefault);
        }
      };
      try {
        try {
          result = await runAcp();
        } finally {
          // A message offered to the turn as it ended is in it or still queued by now:
          // settled before the journal is completed, so it is one or the other, never both.
          await run.liveInput?.settled();
        }
        const usageAfter = usageFile && result.nativeSessionId ? await readAcpUsageFile(usageFile, result.nativeSessionId, environment) : undefined;
        if (usageAfter) sharedObserver.onUsage?.(turnShareOf(usageAfter, usageBefore));
      } catch (error) {
        const unsupported = error as Error & { acpUnsupportedImages?: boolean; acpUnsupportedModel?: boolean; acpUnsupportedEffort?: boolean };
        if (!(unsupported.acpUnsupportedImages || unsupported.acpUnsupportedModel || unsupported.acpUnsupportedEffort) || !harness.turn) throw error;

        // A model the plan's own list leaves out is the plan's refusal; the
        // CLI would only be refused it too (Kiro). It is this account's, so
        // failover moves the turn to one whose plan has it (Grok 4.7 is not
        // on Grok's free plan) instead of ending it.
        if (unsupported.acpUnsupportedModel && harness.freePlan?.listed && harness.command !== 'antigravity') throw Object.assign(unsupported, { errorKind: 'model_not_on_plan' });
        // An ACP session id is not guaranteed to identify the same vendor
        // thread in the one-shot CLI. Only a new chat can safely switch
        // transports for this turn -- unless the two share one store.
        const shared = Boolean(harness.acp?.sharedSessions);
        if (session.nativeSessionId && !shared) throw error;
        // Plan mode is a mode of the ACP session: the CLI would run the turn
        // with every tool, which is what the user turned plan mode on against.
        if (session.planMode && harness.acp?.planModeId) throw error;
        // A thread the CLI starts belongs to the CLI from now on -- unless
        // both share one store, when this turn alone takes the CLI. A catalog
        // may opt into pinning a shared-store fallback when ACP's model list
        // is known to be incomplete; repeated negotiation cannot add support.
        const pinned = cliThreadTransport(harness);
        const fallbackTransport = pinned ?? (harness.acp?.pinCliFallback && harness.turn
          ? harness.turn.output === 'text' ? 'text-cli' : 'structured-cli'
          : undefined);
        if (fallbackTransport) {
          session.nativeTransport = fallbackTransport;
          // The fallback has now claimed this shared thread; it is no longer
          // just a reserved id awaiting its first transport.
          delete session.nativeSessionPreallocated;
          await checkpoint.persistNow();
        }
        lifecycle('vendor.acp-fallback', { harness: harness.command, reason: unsupported.message.slice(0, 300) });
        // An agent that refuses a model its own CLI takes is behind that CLI. It is brought up to date beside this turn,
        // so the turns after it run on the agent again instead of each being refused and sent through the CLI.
        if (unsupported.acpUnsupportedModel) void refreshAcpAgent(harness).then((fresh) => { if (fresh) clearNativeHarnessInspectionCache(harness.command); });
        prompter?.phase('using structured CLI fallback');
        try { result = await runCli(); }
        catch (cliError) {
          if (!session.nativeSessionId && !shared) delete session.nativeTransport;
          throw cliError;
        }
      }
    }
  } catch (error) {
    // The parent request can fail while an Agent call or shell it started is
    // still running. Keep that child alive so the work and its transcript can
    // finish before the turn retries or moves to another account. A cancel
    // already has its own settle path in PersistentSession.
    if (persistent && !isTurnCancelled(error) && !await transportWorkRunning(session.id, persistent)) await closePersistentTransport(session.id);
    throw error;
  }
  return result;
}

/** Everything an ACP turn is launched and opened with -- what decides
 * whether a live child can be reused (binary, argv, cwd, environment) and
 * what the session is set to. One builder for a turn and for a failover's
 * standby (prepareAcpStandby), so the standby is the child the turn wants. */
function acpLaunchInput(input: {
  harness: AiLocalHarnessDefinition; account: AiHarnessAccount; session: HarnessSession; permissionMode: AiHarnessPermissionMode; model: string | null; effort?: string;
  environment: Record<string, string>;
  checkpoint?: DurableTurnCheckpoint; prompter?: TurnRunOptions['prompter']; live?: LiveSettings;
}): Omit<AcpTurnInput, 'prompt'> {
  const { harness, account, session, permissionMode, model, effort, environment, checkpoint, prompter, live } = input;
  const declaredOptions = localHarnessCapabilityManifest(harness).options;
  const launch = harnessAcpLaunch(harness, { model, effort, permissionMode });
  if (!launch) throw new Error(`${harness.displayName} does not declare an ACP launch`);
  // A harness whose plan mode is an ACP session mode (acp.planModeId) no longer takes it as a launch
  // option: a chat that stored the old option (Droid `spec-mode`, Cline/Command Code `plan`) keeps its
  // plan mode through the session mode instead of failing on a CLI flag its ACP command refuses.
  const planOption = harness.acp?.planModeId ? harness.planMode : undefined;
  const storedPlan = planOption ? session.harnessOptions?.[planOption.option] : undefined;
  const planStored = storedPlan !== undefined && storedPlan !== false && storedPlan !== '' && (planOption!.value === true || storedPlan === planOption!.value);
  const launchOptions = planOption && session.harnessOptions
    ? Object.fromEntries(Object.entries(session.harnessOptions).filter(([id]) => id !== planOption.option))
    : session.harnessOptions;
  // An agent that takes no CLI options (inheritCliOptions: false) gets the /add-dir directories over
  // the protocol (`additionalDirectories` of session/new|load|resume) instead of as argv.
  const protocolDirectories = harness.acp?.inheritCliOptions === false ? optionIdsForControl('/add-dir') : [];
  const additionalDirectories = protocolDirectories.flatMap((id) => {
    const value = launchOptions?.[id];
    return (Array.isArray(value) ? value : typeof value === 'string' && value ? [value] : []).map(String);
  });
  const argvOptions = additionalDirectories.length && launchOptions
    ? Object.fromEntries(Object.entries(launchOptions).filter(([id]) => !protocolDirectories.includes(id)))
    : launchOptions;
  const optionArgv = declaredOptionArgv(declaredOptions, argvOptions, Boolean(session.nativeSessionId));
  if (harness.acp?.inheritCliOptions === false && optionArgv.length) {
    throw new Error(`${harness.displayName} ACP does not accept the selected CLI-only options. Clear them before sending.`);
  }
  return {
    binary: launch.binary, command: harness.command, displayName: harness.displayName,
    argv: launch.modeArgv, optionPlacement: launch.optionPlacement,
    extraArgv: [...launch.optionArgv, ...optionArgv],
    ...(session.nativeSessionId ? { nativeSessionId: session.nativeSessionId } : {}),
    cwd: session.workspace!, model, effort, permissionMode,
    ...(live ? { liveSettings: live } : {}),
    ...(live ? { currentPermissionMode: async () => live.permissionMode && turnPermissionMode(harness, live.permissionMode) } : {}),
    ...(additionalDirectories.length ? { additionalDirectories } : {}),
    acp: harness.acp,
    ...(harness.keyringAuth ? { keyringAuth: true } : {}),
    // Plan mode as an ACP session mode (catalog acp.planModeId); the
    // agent leaving it -- its plan approved -- turns the chat's off.
    ...((session.planMode || planStored) && harness.acp?.planModeId ? {
      planMode: true,
      onPlanModeExit: () => setPlanMode(session, checkpoint, prompter, false, () => {
        if (planOption && session.harnessOptions) delete session.harnessOptions[planOption.option];
      }),
    } : {}),
    modelProviderSeparator: harness.modelProviderSeparator,
    // Antigravity's ACP list omits native Claude/GPT models; it is not a plan inventory.
    plansListModels: Boolean(harness.freePlan?.listed && harness.command !== 'antigravity'),
    // Claude Code's quota, carried by the turn itself: published like a
    // stream reading, so the composer and the account picker see it.
    onQuotaReading: (reading) => { void recordDerivedUsage(session, reading).catch(quiet('turn/vendor-session-attempt')); },
    // The models this session offers are the catalog model discovery
    // would otherwise start a second copy of the agent to read.
    onSessionModels: (answer, fresh) => { void recordLiveModelCatalog(harness, account, answer, fresh).catch(quiet('turn/vendor-session-attempt')); },
    environment: launch.env && Object.keys(launch.env).length ? { ...environment, ...launch.env } : environment,
    // The account's own config is what the agent reads: global servers it already has there are not sent again.
    ...(account.nativeProfile ? { mcpProfile: { env: account.nativeProfile.env, path: account.nativeProfile.path } } : {}),
  };
}

/** A standby child for `account`, opened by `prepare`: true once it is ready. */
function standbyOf(
  input: { harness: AiLocalHarnessDefinition; account: AiHarnessAccount; session: HarnessSession; environment: Record<string, string> },
  kind: Parameters<typeof openStandby>[2], prepare: Parameters<typeof openStandby>[4],
): Promise<boolean> {
  return openStandby(input.session.id, input.account.id, kind, vendorChildKey(input.harness, input.account, input.environment, input.session.workspace), prepare).ready;
}

/** Open `account`'s ACP session for this conversation up to the prompt, on a
 * standby child, while the current account's turn runs: a failover to it
 * then starts at the prompt. The thread must already be in its profile. */
export function prepareAcpStandby(input: {
  harness: AiLocalHarnessDefinition; account: AiHarnessAccount; session: HarnessSession; model: string | null; effort?: string;
  environment: Record<string, string>; permissionMode: AiHarnessPermissionMode;
}): Promise<boolean> {
  const launch = acpLaunchInput(input);
  return standbyOf(input, 'acp', async (child) => { await (child as AcpSession).runTurn({ ...launch, prompt: '', initializeOnly: true }); });
}

/** One small request on a copy of this conversation's thread (`copyId`, already beside it in the
 * account's profile): the provider reads the history from its cache, which keeps that cache alive
 * (worker/cache-keepwarm.ts). Returns the cache figures the provider reported. */
export async function pingPromptCache(input: {
  harness: AiLocalHarnessDefinition; account: AiHarnessAccount; session: HarnessSession; copyId: string;
  permissionMode: AiHarnessPermissionMode;
  model: string | null; effort?: string; environment: Record<string, string>; signal?: AbortSignal;
  onUsage?: (usage: TurnUsage) => void;
}): Promise<TurnUsage> {
  const { nativeSessionPreallocated: _fresh, ...rest } = input.session;
  const session: HarnessSession = { ...rest, nativeSessionId: input.copyId };
  let usage: TurnUsage = {};
  await runAcpTurn({
    ...acpLaunchInput({ ...input, session, permissionMode: input.permissionMode }),
    prompt: 'ClikCode keeping this conversation\'s cache warm, not a request: reply with only the word ok.',
    signal: input.signal,
    onUsage: (reported) => { usage = { ...usage, ...reported }; input.onUsage?.(usage); },
  });
  return usage;
}

/** What a Codex app-server turn is launched and opened with, for a turn and
 * for a failover's standby alike (see acpLaunchInput). `unmapped`: the
 * chat's own options the app-server has no place for. */
function codexLaunchInput(input: {
  harness: AiLocalHarnessDefinition; account: AiHarnessAccount; session: HarnessSession; model: string | null; effort?: string; environment: Record<string, string>;
  compactConfig?: Record<string, unknown>; live?: LiveSettings;
}): { input: Omit<CodexAppServerTurnInput, 'prompt'>; unmapped: readonly string[] } {
  const { harness, account, session, model, effort, environment, live } = input;
  const overrides = appServerThreadOverrides(localHarnessCapabilityManifest(harness).options, session.harnessOptions);
  // The compaction threshold is part of the thread's config: a changed one is a changed launch
  // key, so the app-server restarts and resumes the thread with it (codex-app-server ensureLive).
  const configOverrides = { ...(overrides.configOverrides ? overrides.configOverrides : {}), ...input.compactConfig };
  return {
    unmapped: overrides.unmapped,
    input: {
      binary: harness.binary, nativeSessionId: session.nativeSessionId,
      cwd: session.workspace!, model, effort, permissionMode: turnPermissionMode(harness, session.permissionMode), environment,
      ...(live ? { currentPermissionMode: async () => live.permissionMode && turnPermissionMode(harness, live.permissionMode) } : {}),
      ...(Object.keys(configOverrides).length ? { configOverrides } : {}),
      ...(overrides.extraThreadParams ? { extraThreadParams: overrides.extraThreadParams } : {}),
      // The account's own config is what Codex reads: global servers it already has there are not sent again.
      ...(account.nativeProfile ? { mcpProfile: { env: account.nativeProfile.env, path: account.nativeProfile.path } } : {}),
      // Codex reports its own quota on this connection during the turn,
      // which is the same figure codexUsageProbe otherwise spawns a whole
      // second app-server to ask for.
      onRateLimits: (rateLimits) => {
        // The structured reading (not just its label) so the windows'
        // resetsAt survives into account.usage for the reset-time line.
        void recordDerivedUsage(session, codexRateLimitsReading(rateLimits)).catch(quiet('turn/vendor-session-attempt'));
      },
    },
  };
}

/** The Codex counterpart of prepareAcpStandby: the account's thread resumed
 * on a standby app-server, up to turn/start. */
export function prepareCodexStandby(input: {
  harness: AiLocalHarnessDefinition; account: AiHarnessAccount; session: HarnessSession; model: string | null; effort?: string;
  environment: Record<string, string>; compactConfig?: Record<string, unknown>;
}): Promise<boolean> {
  const launch = codexLaunchInput(input).input;
  return standbyOf(input, 'codex-app-server', async (child) => { await (child as CodexSession).runTurn({ ...launch, prompt: '', initializeOnly: true }); });
}

/** This conversation's own vendor child, opened up to the prompt before its
 * first turn is sent (a chat that just moved here, vendor-warm.ts): the turn
 * then takes it as its live child (persistentTransportFor, same key) and
 * starts at the prompt. A child that could not be opened is closed: the turn
 * opens its own, as it would have. */
export async function prepareVendorAhead(input: {
  harness: AiLocalHarnessDefinition; account: AiHarnessAccount; session: HarnessSession; transport: 'acp' | 'codex-app-server';
  permissionMode: AiHarnessPermissionMode;
  model: string | null; effort?: string; environment: Record<string, string>; compactConfig?: Record<string, unknown>;
}): Promise<void> {
  const { harness, account, session, transport, environment } = input;
  const live = persistentTransportFor(session.id, transport, vendorChildKey(harness, account, environment, session.workspace));
  try {
    if (transport === 'codex-app-server') await (live.session as CodexSession).runTurn({ ...codexLaunchInput(input).input, prompt: '', prepareOnly: true });
    else await (live.session as AcpSession).runTurn({ ...acpLaunchInput(input), prompt: '', prepareOnly: true });
  } catch (error) {
    await closePersistentTransport(session.id);
    throw error;
  }
}
