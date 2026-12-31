/** `clikcode ide-bridge`: an editor's ClikCode client.
 *
 * The interactive terminal (commands/ai/interactive.ts) is two things at
 * once: a screen, and the client that runs a conversation -- attaching to its
 * worker, loading what a turn needs before submitting it, sending queued
 * messages when a turn ends, handing a sign-in a terminal. This is the second
 * half, for a client whose screen is an editor: the same decisions, in the
 * same order, with the editor's widgets answering the pickers (see
 * prompter.ts) and the protocol in protocol.ts in place of painting.
 *
 * One conversation at a time, like a terminal: `open` switches, and a slash
 * command that moves the conversation (/new, /fork, /resume) switches too.
 */
import { activityDetails } from './activity-details.js';
import { IdeUploads, ideUploadLimits } from './upload.js';
import { stripVTControlCharacters } from 'node:util';
import { panelParts, renderPanelText } from '../harness/output.js';
import { lifecycle, setLifecycleSession, quiet, fallback } from '../runtime/lifecycle-log.js';
import { randomUUID } from 'node:crypto';
import type Conf from 'conf';
import { CLIKCODE_VERSION } from '../version.js';
import { readState } from '../session/state/read.js';
import { writeState } from '../session/state/write.js';
import type { HarnessSession } from '../session/model.js';
import { isClikCodeAgent, isGatewayService } from '../session/route.js';
import { claimConversation, leaveConversation, openConversation, resolveSessionModel } from '../session/attach.js';
import { pinDraft, unpinDraft } from '../session/ephemeral.js';
import { synchronizeNativeTranscript } from '../turn/handoff.js';
import { nativeUsageReading, recheckRecoveredAccounts } from '../harness/accounts/account-usage.js';
import { gatewayCreditLabel } from '../platform/gateway.js';
import type { TurnUsage } from '../harness/protocol/turn-usage.js';
import { usageInfo, type IdeUsageInfo } from './usage-info.js';
import { usageNextReset, usageResetLabel, usageWindowsDetail } from '../harness/accounts/usage-reading.js';
import { resumeWaitLabel } from '../turn/usage-exhausted.js';
import { signInCancelledLine } from '../commands/account.js';
import type { HarnessInstallReporter } from '../harness/transport/native/install.js';
import { followModelDownloadsInEditor, reconcileLocalModelLeases } from '../commands/ai/local-model.js';
import { conversationCost } from '../tui/slash/usage-report.js';
import { autoSelectSessionHarness } from '../tui/pickers/engine.js';
import { readWorkerRecord, runningBuild, workerIsReachable } from '../worker/registry.js';
import { shownSettingsKey } from '../worker/protocol.js';
import { liveSettingsOf } from '../turn/live-settings.js';
import { IdePrompter, type IdeChannel } from './prompter.js';
import { watchConversationList, type ListWatch } from '../session/list-watch.js';
import { encodeTerminalSpec, type IdeFeature, type IdeRequest, type IdeTerminalSpec } from './protocol.js';
import { IDE_PROTOCOL } from './protocol-version.js';
import { sessionEvent } from './session-event.js';
import { SessionDeltaSender } from './session-delta.js';
import { messagesPage } from './messages-page.js';
import { wireCalls, wireMessage, wireTurn } from './session-wire.js';
import { loadChatLog } from '../session/store/chat-log.js';
import { searchScreen } from './bridge-slash-host.js';
import type { MentionScreen } from '../tui/slash/search-browse.js';
import { BridgeTurns } from './bridge-turns.js';
import { choose } from './bridge-choose.js';
import { answerQuery } from './bridge-query.js';
import { messageOf, TurnFailed } from './bridge-support.js';
import { WorkerLink } from './bridge-worker.js';
import { warmSessionWorker } from '../worker/client.js';
import { shouldWarmVendorChat } from '../worker/warm-policy.js';
import { handChatLease } from '../platform/leases.js';
import type { BridgeHost } from './bridge-host.js';
import type { InteractiveSlashOutcome } from '../tui/slash/interactive-keys.js';

const USAGE_REFRESH_MS = 15_000;

/** Requests that only read: an editor polls them (the composer's usage line
 * re-reads the account every refresh), so they never count as something
 * happening when the bridge waits to be quiet (bridge-retire.ts). One still
 * being answered holds it all the same. */
const READ_ONLY_REQUESTS: ReadonlySet<IdeRequest['type']> = new Set(['query', 'visible', 'watch-conversations', 'activity-details', 'messages-page']);

/** The other chats a shared bridge process serves (bridge-mux.ts): what they
 * show is theirs. Leaving a conversation one of them still shows would drop
 * its presence -- held once per process -- and could discard it as blank;
 * reconciling local-model leases would release theirs. */
export interface BridgeSiblings {
  showingElsewhere(self: IdeBridge): ReadonlySet<string>;
}

export class IdeBridge {
  readonly prompter: IdePrompter;
  private sessionId: string | undefined;
  private shownLiveSettings: string | undefined;
  /** shownSettingsKey of the chat as last sent to the editor. */
  private shownSettings: string | undefined;
  private preparedRoute: string | undefined;
  private drainScheduled = false;
  private work: Promise<void> = Promise.resolve();
  private readonly signIns = new Map<string, { resolve: () => void; reject: (error: Error) => void }>();
  private readonly uploads = new IdeUploads();

  private readonly timers: NodeJS.Timeout[] = [];
  private closed = false;
  /** Open conversations lists in the editor, and the watch behind them. */
  private listWatchers = 0;
  private listWatch: ListWatch | undefined;
  /** A choice made in the editor's own widgets is on screen there already:
   * its confirmation ("Model set to …", "Renamed to …", an account removed)
   * is not said again in the chat. Errors still are. */
  quietOutput = 0;
  /** What the editor said it handles, with its last `open`. */
  private features: ReadonlySet<IdeFeature> = new Set();
  /** What the editor holds of the conversation (the `session-delta` feature). */
  private readonly delta = new SessionDeltaSender(wireMessage, { pendingTurn: wireTurn, liveActivities: wireCalls }, (fields) => lifecycle('bridge.session.shrank', fields));
  /** The editor shows this chat (its `visible`): only then is usage polled. */
  private shown = true;
  /** /search waiting on the editor's next key. */
  private searchKey: ((key: Extract<IdeRequest, { type: 'search-key' }>['key']) => void) | undefined;
  /** What the parts of the bridge (bridge-*.ts) see of it. */
  private readonly host: BridgeHost;
  private readonly link: WorkerLink;
  private readonly turns: BridgeTurns;
  private readonly channel: IdeChannel;
  /** Requests still being answered, and jobs queued or running (enqueue). */
  private inFlight = 0;
  /** When the editor last asked for something, or the last thing this bridge did for it ended: a newer build replaces
   * this bridge only once this is old (bridge-retire.ts). What it relays of a turn the worker runs is not counted: the
   * worker runs that turn, not this bridge, and an editor reconnecting mid-turn is shown where it got to by the new
   * bridge's snapshot. Counting it kept a bridge that showed a chat whose agent streamed for hours on its old build
   * through four installs (2026-12-22: pids 2431286, 2749142, 2758087). */
  lastActivityAt = Date.now();

  constructor(private readonly config: Conf, editor: IdeChannel, private readonly siblings?: BridgeSiblings) {
    this.channel = {
      send: (event) => {
        // An editor that holds the conversation is sent only what it lacks (session-delta.ts).
        editor.send(this.features.has('session-delta') ? this.delta.slim(event) : event);
      },
    };
    const channel = this.channel;
    this.prompter = new IdePrompter(channel);
    const bridge = this;
    this.host = {
      config, channel, prompter: this.prompter,
      get sessionId() { return bridge.sessionId; },
      get closed() { return bridge.closed; },
      get shown() { return bridge.shown; },
      get features() { return bridge.features; },
      get link() { return bridge.link; },
      quietly: async (job) => {
        bridge.quietOutput += 1;
        try { return await job(); } finally { bridge.quietOutput -= 1; }
      },
      requireSession: () => bridge.requireSession(),
      current: (id) => bridge.current(id),
      emitSession: async () => { await bridge.emitSession(); },
      enqueue: (job) => bridge.enqueue(job),
      report: (error) => bridge.report(error),
      switchTo: (id) => bridge.switchTo(id),
      prepareRoute: () => bridge.prepareRoute(),
      refreshUsage: () => bridge.refreshUsage(),
      emitContext: (live) => bridge.emitContext(live),
      scheduleDrain: () => bridge.scheduleDrain(),
      closeConversation: () => { bridge.link.detach(); bridge.sessionId = undefined; },
      setSearchKey: (answer) => { bridge.searchKey = answer; },
      runInTerminal: (spec, request) => bridge.runInTerminal(spec, request),
      drainQueue: () => bridge.drainQueue(),
      execute: (line, options) => bridge.execute(line, options),
      runTurn: (targetId, prompt, turn) => bridge.runTurn(targetId, prompt, turn),
      dispatch: (line, fromQueuedCommand) => bridge.dispatch(line, fromQueuedCommand),
    };
    this.link = new WorkerLink(this.host);
    this.turns = new BridgeTurns(this.host, this.uploads);
    // A model download is not this chat's wait: it shows on the busy line, and the chat that asked is told how it ended.
    this.stopDownloadFeed = followModelDownloadsInEditor((event) => channel.send(event), {
      sessionId: () => this.sessionId, refresh: async () => { await this.emitSession(); },
    });
  }
  private readonly stopDownloadFeed: () => void;

  start(): void {
    const usage = setInterval(() => { if (this.shown) void this.refreshUsage(true).catch(quiet('ide/bridge')); }, USAGE_REFRESH_MS);
    usage.unref();
    this.timers.push(usage);
    const build = runningBuild();
    this.channel.send({ type: 'ready', version: CLIKCODE_VERSION, protocol: IDE_PROTOCOL.version, revision: IDE_PROTOCOL.revision, ...(build ? { build } : {}), pid: process.pid });
  }

  /** What keeps a newer build from replacing this bridge now (bridge-retire.ts):
   * anything it is doing for the editor. Undefined when nothing does.
   * A turn it only follows is not one: the worker runs it, a bridge leaving only
   * detaches from it, and the bridge the editor reconnects to follows it on and
   * drains the queue at its end. A turn this bridge sent is a request still
   * being answered until it ends. */
  retireBlocker(): string | undefined {
    if (this.inFlight > 0) return 'a request is being answered';
    if (this.prompter.openCount > 0 || this.signIns.size > 0) return 'a picker or sign-in is open';
    if (this.searchKey) return '/search is open';
    return undefined;
  }

  /** A request answered later: counted in flight until it settles. */
  private track(work: Promise<unknown>, activity = true): void {
    this.inFlight += 1;
    void work.finally(() => {
      this.inFlight -= 1;
      if (activity) this.lastActivityAt = Date.now();
    }).catch(quiet('ide/bridge'));
  }

  handle(request: IdeRequest): void {
    // What the editor asked for, minus its frequent read-only queries.
    if (request.type !== 'query') lifecycle('bridge.request', { type: request.type, ...(request.type === 'choose' ? { kind: request.choice.kind } : {}) });
    if (!READ_ONLY_REQUESTS.has(request.type)) this.lastActivityAt = Date.now();
    switch (request.type) {
      case 'upload-start':
        this.answerUpload(request.requestId, request.uploadId, async () => {
          await this.uploads.start(request.uploadId, request.name, request.size);
          return { maxChunkBytes: ideUploadLimits.maxChunkBytes };
        });
        return;
      case 'upload-chunk':
        this.answerUpload(request.requestId, request.uploadId, async () => { await this.uploads.append(request.uploadId, request.offset, request.data); return {}; });
        return;
      case 'upload-finish':
        this.answerUpload(request.requestId, request.uploadId, async () => ({ path: await this.uploads.finish(request.uploadId) }));
        return;
      case 'upload-abort':
        this.answerUpload(request.requestId, request.uploadId, async () => { await this.uploads.abort(request.uploadId); return {}; });
        return;
      case 'messages-page':
        this.track((async () => {
          try {
            const { session } = await this.current(this.requireSession());
            this.channel.send({ type: 'result', requestId: request.requestId, ok: true, data: messagesPage(session.messages ?? [], request.before, request.limit) });
          } catch (error) { this.channel.send({ type: 'result', requestId: request.requestId, ok: false, error: messageOf(error) }); }
        })(), false);
        return;
      case 'activity-details':
        this.track((async () => {
          try {
            const { session } = await this.current(this.requireSession());
            const data = activityDetails(session, request.ids, request);
            this.channel.send({ type: 'result', requestId: request.requestId, ok: true, data });
          } catch (error) { this.channel.send({ type: 'result', requestId: request.requestId, ok: false, error: messageOf(error) }); }
        })(), false);
        return;
      case 'subagent':
        this.track((async () => {
          try {
            if (!this.sessionId) throw new Error('No conversation is open.');
            const client = await this.link.workerFor(this.sessionId);
            const id = randomUUID();
            const data = await new Promise<unknown>((resolve, reject) => {
              const cleanup = (): void => { clearTimeout(timer); client.off('event', onEvent); client.off('close', onClose); };
              const onClose = (): void => { cleanup(); reject(new Error('The conversation worker disconnected.')); };
              const onEvent = (event: import('../worker/protocol.js').WorkerEvent): void => {
                if (request.action === 'read' && event.type === 'subagent' && event.id === id) { cleanup(); resolve({ rows: event.rows, steer: event.steer }); }
                if (request.action === 'steer' && event.type === 'submission' && event.id === id) {
                  cleanup();
                  if (event.disposition === 'error') reject(new Error(event.message ?? 'Not sent.'));
                  else resolve(event.message);
                }
              };
              const timer = setTimeout(() => { cleanup(); reject(new Error('The sub-agent did not answer.')); }, 10_000);
              client.on('event', onEvent); client.once('close', onClose);
              try {
                client.send(request.action === 'read' ? { type: 'read-subagent', id, parentId: request.parentId }
                  : { type: 'steer-subagent', id, parentId: request.parentId, text: request.text ?? '', ...(request.agentId ? { agentId: request.agentId } : {}) });
              } catch (error) { cleanup(); reject(error); }
            });
            this.channel.send({ type: 'result', requestId: request.requestId, ok: true, data });
          } catch (error) { this.channel.send({ type: 'result', requestId: request.requestId, ok: false, error: messageOf(error) }); }
        })(), false);
        return;
      case 'open':
        this.features = new Set(request.features ?? []);
        // Told what a running sub-agent says as it says it, or no longer (a worker attached by an earlier open).
        this.link.worker?.client.send({ type: 'watch-subagents', on: this.features.has('subagent-rows') });
        // Opened (again): the conversation is sent whole -- or only what follows what the client kept of it.
        this.delta.reset();
        if (request.tail !== undefined && this.features.has('session-delta')) this.delta.tail(request.tail);
        this.enqueue(async () => {
          try {
            // The client's copy is the start of the chat only if its log was not rewritten since (a new generation).
            if (request.held && request.sessionId && request.held.sessionId === request.sessionId && this.features.has('session-delta')
              && request.held.gen && (await loadChatLog(request.sessionId).catch(quiet('ide/bridge')))?.gen === request.held.gen) this.delta.adopt(request.held);
            await this.open(request.workspace ?? '', request.mode, request.sessionId, request.clikdeploy);
            // `gen`: what a viewer keeps with its copy to say next time which log it is the start of.
            const gen = this.sessionId ? (await loadChatLog(this.sessionId).catch(quiet('ide/bridge')))?.gen : undefined;
            this.channel.send({ type: 'result', requestId: request.requestId, ok: true, data: { sessionId: this.sessionId, ...(gen ? { gen } : {}) } });
          } catch (error) {
            this.channel.send({ type: 'result', requestId: request.requestId, ok: false, error: messageOf(error) });
            return;
          }
          await this.drainQueue();
        });
        return;
      case 'send':
        this.track(this.turns.send(request.text, request.id, request.mode, request.attachments));
        return;
      case 'cancel':
        this.turns.noteCancel();
        this.track(this.link.cancelTurn(request.restoreDraft, request.trigger, request.sendId));
        return;
      case 'stop-agents':
        if (this.sessionId) this.track(this.link.workerFor(this.sessionId).then((client) => client.send({ type: 'agents', action: 'stop', ...(request.ids ? { ids: request.ids } : {}), ...(request.all ? { all: true } : {}), ...(request.confirm ? { confirm: true } : {}) }), (error: unknown) => this.report(error)));
        return;
      case 'send-queued':
        this.link.worker?.client.send({ type: 'send-queued' });
        return;
      case 'unqueue':
        if (this.sessionId) this.track(this.link.workerFor(this.sessionId).then((client) => client.send({ type: 'unqueue', id: request.id }), (error: unknown) => this.report(error)));
        return;
      case 'approval-response':
        this.link.worker?.client.send({ type: 'approval-response', id: request.id, approved: request.approved });
        return;
      case 'question-response':
        this.link.worker?.client.send({ type: 'question-response', id: request.id, result: request.result });
        return;
      case 'ui-response':
        if (this.prompter.answer(request.id, request.result)) this.channel.send({ type: 'ui-closed', id: request.id });
        return;
      case 'ui-search':
        this.prompter.search(request.id, request.query);
        return;
      case 'sign-in-cancel':
        this.prompter.cancelSignIn(request.id);
        return;
      case 'sign-in-answer':
        this.prompter.answerSignIn(request.id, request.text, request.inputId);
        return;
      case 'sign-in-result': {
        const pending = this.signIns.get(request.id);
        if (!pending) return;
        this.signIns.delete(request.id);
        if (request.error) pending.reject(new Error(request.error));
        else pending.resolve();
        return;
      }
      case 'query':
        this.track(answerQuery(this.host, request.requestId, request.query ?? 'slash-commands', request), false);
        return;
      case 'browser-pages':
      case 'browser-open':
      case 'browser-login':
        this.track((async () => {
          try {
            const { stateDirectory } = await import('../session/store/paths.js');
            const { listChatBrowserPages, openChatBrowserPage, saveChatBrowserLogin } = await import('../agent/computer/browser-pages.js');
            const dir = stateDirectory();
            const data = request.type === 'browser-pages'
              ? { pages: await listChatBrowserPages(dir) }
              : request.type === 'browser-open'
                ? await openChatBrowserPage(dir, request.tab)
                : await saveChatBrowserLogin(dir, request.url, request.username, request.password);
            this.channel.send({ type: 'result', requestId: request.requestId, ok: true, data });
          } catch (error) {
            this.channel.send({ type: 'result', requestId: request.requestId, ok: false, error: messageOf(error) });
          }
        })(), false);
        return;
      case 'choose':
        this.track(choose(this.host, request.requestId, request.choice));
        return;
      case 'watch-conversations':
        this.watchConversations(request.on);
        return;
      case 'export-chat':
      case 'chat-have':
      case 'import-chat':
      case 'mark-moved':
      case 'reclaim-moved':
        this.track(this.answerMove(request));
        return;
      case 'search-key': {
        const answer = this.searchKey;
        this.searchKey = undefined;
        answer?.(request.key);
        return;
      }
      case 'visible': {
        const appeared = request.visible && !this.shown;
        this.shown = request.visible;
        if (appeared) void this.refreshUsage().catch(quiet('ide/bridge'));
        return;
      }
      case 'close':
        void this.shutdown();
        return;
      default:
        // An editor newer than this ClikCode: a request it does not know.
        return;
    }
  }

  /** A move to or from this machine (session/move.ts): the chat this bridge
   * shows is exported when none is named, and shown again once marked moved. */
  private async answerMove(request: Extract<IdeRequest, { type: 'export-chat' | 'chat-have' | 'import-chat' | 'mark-moved' | 'reclaim-moved' }>): Promise<void> {
    const { requestId, ...move } = request;
    try {
      const { answerMoveRequest } = await import('../session/move.js');
      // This bridge follows the chat's worker: it knows whether a turn runs,
      // without a second connection to ask (and one left attached after).
      const followed = this.link.worker?.sessionId;
      const following = Boolean(followed) && move.type === 'export-chat' && (move.sessionId ?? this.sessionId) === followed;
      // Read-only once moved: its worker goes (session/move.ts markMoved), and is not followed here any more.
      if (move.type === 'mark-moved' && move.sessionId === this.link.worker?.sessionId) this.link.detach();
      const data = await answerMoveRequest(this.config, move, this.sessionId, following ? { turnRunning: async () => this.link.busy } : {});
      this.channel.send({ type: 'result', requestId, ok: true, ...(data === undefined ? {} : { data }) });
      if ((move.type === 'mark-moved' || move.type === 'reclaim-moved') && move.sessionId === this.sessionId) await this.emitSession().catch(quiet('ide/bridge'));
    } catch (error) {
      this.channel.send({ type: 'result', requestId, ok: false, error: messageOf(error) });
    }
  }

  /** While the editor shows a conversations list, tell it when the state or
   * worker directories change, so it re-queries then instead of on a timer. */
  private watchConversations(on: boolean): void {
    this.listWatchers = Math.max(0, this.listWatchers + (on ? 1 : -1));
    if (this.listWatchers && !this.listWatch && !this.closed) {
      this.listWatch = watchConversationList(() => this.channel.send({ type: 'conversations-changed' }));
    } else if (!this.listWatchers && this.listWatch) {
      this.listWatch.stop();
      this.listWatch = undefined;
    }
  }

  private stopping: Promise<void> | undefined;

  /** One shutdown, however many ask: the editor sends `close` and then
   * disconnects at once, and the disconnect's exit used to land while the
   * close was still writing the state -- a lock file left empty, which every
   * other ClikCode then waited 30 s to judge stale (an open stood that long). */
  shutdown(): Promise<void> {
    this.stopping ??= this.stop();
    return this.stopping;
  }

  /** One upload step, answered by `result`. A step that fails ends the upload: its staged bytes are removed. */
  private answerUpload(requestId: string, uploadId: string, step: () => Promise<Record<string, unknown>>): void {
    this.track((async () => {
      try {
        this.channel.send({ type: 'result', requestId, ok: true, data: await step() });
      } catch (error) {
        await this.uploads.abort(uploadId);
        this.channel.send({ type: 'result', requestId, ok: false, error: messageOf(error) });
      }
    })(), false);
  }

  private async stop(): Promise<void> {
    this.closed = true;
    await this.uploads.close();
    this.stopDownloadFeed();
    this.listWatch?.stop();
    this.listWatch = undefined;
    for (const timer of this.timers) clearInterval(timer);
    this.prompter.cancelAll();
    this.searchKey?.('done');
    for (const pending of this.signIns.values()) pending.reject(new Error('the editor closed'));
    this.signIns.clear();
    this.link.detach();
    await reconcileLocalModelLeases(undefined, this.elsewhere()).catch(quiet('ide/bridge'));
    if (this.sessionId) await this.leave(this.sessionId);
  }

  /** The conversation this chat shows, if any. */
  get conversation(): string | undefined {
    return this.sessionId;
  }

  private elsewhere(): ReadonlySet<string> {
    return this.siblings?.showingElsewhere(this) ?? new Set();
  }

  /** Leaves `id` unless another chat of this process still shows it. */
  private async leave(id: string): Promise<void> {
    if (this.elsewhere().has(id)) return;
    unpinDraft(id);
    await leaveConversation(id);
  }

  /** One job at a time, in order -- until a job opens a vendor sign-in. That
   * waits on a browser for as long as the user likes, and every open, send
   * and choice behind it waited too; the job carries on by itself from there,
   * and the queue moves on. */
  private enqueue(job: () => Promise<void>): void {
    // In flight from now until the job itself ends, past a sign-in that let the queue go.
    let ended!: () => void;
    this.track(new Promise<void>((resolve) => { ended = resolve; }));
    this.work = this.work.then(() => new Promise<void>((release) => {
      void this.prompter.holding(release, job).catch((error: unknown) => this.report(error)).finally(() => { release(); ended(); });
    }));
  }

  private report(error: unknown): void {
    if (error instanceof TurnFailed) return;
    // The user's own Cancel is their choice: nothing is said.
    if (signInCancelledLine(error)) return;
    this.channel.send({ type: 'notice', message: messageOf(error), level: 'error' });
  }

  private requireSession(): string {
    if (!this.sessionId) throw new Error('No conversation is open.');
    return this.sessionId;
  }

  private async current(id = this.requireSession(), transcript = true): Promise<{ session: HarnessSession; account?: string }> {
    const state = await readState({ transcripts: transcript ? [id] : [] });
    const session = state.sessions.find((item) => item.id === id);
    if (!session) throw new Error(`AI session "${id}" was not found`);
    const account = session.accountId ? state.accounts.find((item) => item.id === session.accountId)?.label : undefined;
    return { session, ...(account ? { account } : {}) };
  }

  private async emitSession(): Promise<HarnessSession | undefined> {
    if (!this.sessionId) return;
    const { session, account } = await this.current();
    // The usage the editor was last sent rides on the snapshot, so a window that reads only it has the label too.
    this.channel.send({ ...sessionEvent(session, account), ...(this.lastUsageInfo ? { usage: this.lastUsageInfo } : {}) });
    // A command here changed what the chat runs on: every other window
    // attached to its worker (a terminal, another editor) re-renders.
    const key = shownSettingsKey(session);
    if (this.shownSettings?.startsWith(`${session.id}|`) && this.shownSettings !== key && this.link.worker?.sessionId === session.id) this.link.worker.client.send({ type: 'refresh' });
    this.shownSettings = key;
    // What a running turn reads (permission mode, speed too): the worker holds it for the turn.
    const liveKey = `${session.id}|${JSON.stringify(liveSettingsOf(session))}`;
    if (this.shownLiveSettings?.startsWith(`${session.id}|`) && this.shownLiveSettings !== liveKey && this.link.worker?.sessionId === session.id) {
      this.link.worker.client.send({ type: 'settings-changed', settings: liveSettingsOf(session) });
    }
    this.shownLiveSettings = liveKey;
    return session;
  }

  // ---- conversations -------------------------------------------------------

  private async open(workspace: string, mode: 'new' | 'continue' | 'resume', ref?: string, clikdeploy?: unknown): Promise<void> {
    // A folder this machine does not have is its home instead, said as a notice (session/attach.ts).
    const notices: string[] = [];
    // Where the time of an open goes, one event: a chat with work running is slower to open, and this says which step.
    const began = Date.now();
    const steps: Record<string, number> = {};
    const timed = async <T>(name: string, work: () => Promise<T>): Promise<T> => {
      const at = Date.now();
      try { return await work(); } finally { steps[name] = Date.now() - at; }
    };
    const id = await timed('openMs', () => openConversation(workspace, mode, ref, { sameWorkspace: true, pin: true, notice: (message) => notices.push(message) }));
    // Before the chat's worker starts: its ClikDeploy tools are set up with the key it was handed.
    if (clikdeploy !== undefined) {
      handChatLease(id, 'clikdeploy', clikdeploy);
    }
    const { session } = await timed('currentMs', () => this.current(id, false));
    // As a terminal does on open: a conversation with no provider gets the one
    // the user is signed in to, without asking; with none, the first message
    // or /provider asks.
    if (!session.nativeHarness && !isClikCodeAgent(session)) await autoSelectSessionHarness(id).catch(fallback('ide/bridge', false));
    await timed('modelMs', () => resolveSessionModel(id));
    await timed('switchMs', () => this.switchTo(id, steps));
    lifecycle('bridge.open', { ms: Date.now() - began, ...steps, messages: session.listMessageCount ?? 0, running: this.link.worker !== undefined });
    for (const message of notices) this.channel.send({ type: 'notice', message, level: 'warning' });
    void this.synchronizeOpened(id);
  }

  /** Vendor transcripts are folded in after the editor is already showing the
   * chat. The open itself only reads that one conversation. */
  private async synchronizeOpened(id: string): Promise<void> {
    const synced = await readState({ transcripts: [id] });
    const syncing = synced.sessions.find((item) => item.id === id);
    if (!syncing || !await synchronizeNativeTranscript(synced, syncing)) return;
    await writeState(synced);
    if (this.sessionId === id) await this.emitSession();
  }

  private async switchTo(id: string, steps: Record<string, number> = {}): Promise<void> {
    const timed = async <T>(name: string, work: () => Promise<T>): Promise<T> => {
      const at = Date.now();
      try { return await work(); } finally { steps[name] = Date.now() - at; }
    };
    const previous = this.sessionId;
    if (previous && previous !== id) {
      if (this.link.worker?.sessionId === previous) this.link.worker.client.send({ type: 'release' });
      this.link.detach();
      await this.leave(previous);
    }
    this.sessionId = id;
    // The previous chat's usage (perhaps another account's) must not ride on this chat's snapshot; refreshUsage below reads this one's.
    if (previous !== id) this.lastUsageInfo = undefined;
    pinDraft(id);
    setLifecycleSession(id);
    lifecycle('bridge.conversation');
    this.preparedRoute = undefined;
    await timed('claimMs', () => claimConversation(id));
    const shown = await timed('emitMs', () => this.emitSession());
    // Follow a turn another client has running here, and have a worker that
    // is already up paint what it has streamed; nothing is started for a
    // conversation that has none yet.
    await timed('workerMs', async () => {
      const record = await readWorkerRecord(id).catch(quiet('ide/bridge'));
      if (record && await workerIsReachable(record.socketPath)) await this.link.workerFor(id).catch(quiet('ide/bridge'));
    });
    await timed('routeMs', () => this.prepareRoute(shown));
    void this.refreshUsage().catch(quiet('ide/bridge'));
  }

  /** `poll`: the periodic redraw (a vendor's reset countdown moves with time). Anything else is an
   * event that can change the Gateway's credit -- a turn ended, the account or conversation
   * changed, the window appeared -- and reads it fresh; a poll shows the last reading. */
  async refreshUsage(poll = false): Promise<void> {
    const sessionId = this.sessionId;
    if (!sessionId) return;
    const state = await readState({ transcripts: [] });
    const session = state.sessions.find((item) => item.id === sessionId);
    if (!session) return;
    // The other accounts too, as the terminal does: one whose quota may have
    // come back is re-read, so failover and the picker see it.
    void recheckRecoveredAccounts(state).catch(quiet('ide/bridge'));
    // A Gateway chat's allowance is its credit, worded as the terminal's composer rule words it.
    const reading = isGatewayService(session)
      ? await gatewayCreditLabel(this.config, poll ? { cachedOnly: true } : { fresh: true }).then((label) => (label ? { label, windows: undefined } : undefined)).catch(quiet('ide/bridge'))
      : await nativeUsageReading(session, state);
    // A turn parked for the reset says so instead of when it comes back.
    const reset = session.resumeAt ? resumeWaitLabel(session.resumeAt) : usageResetLabel(reading?.windows);
    const chatCost = conversationCost(state, session.id);
    const next = usageNextReset(reading?.windows);
    const detail = usageWindowsDetail(reading?.windows);
    const info = usageInfo(reading?.label, reading?.windows);
    // The chat changed while this read: its figures are the other chat's (or account's), so they are not shown.
    if (this.sessionId !== sessionId) return this.dropStale('usage');
    this.lastUsageInfo = info;
    const context = sessionEvent(session).context;
    this.channel.send({
      type: 'usage', sessionId, ...(reading?.label ? { label: reading.label } : {}), ...(reset ? { reset } : {}),
      ...(next ? { next } : {}), ...(detail ? { detail } : {}), ...(chatCost !== undefined ? { chatCost } : {}),
      ...(info ? { usage: info } : {}), ...(context ? { context } : {}),
    });
  }

  /** The usage the editor was last sent (refreshUsage). */
  private lastUsageInfo: IdeUsageInfo | undefined;

  /** The context gauge, sent alone: a turn ended on a window that is not polling usage (the canvas's), so nothing else would tell it. */
  async emitContext(live?: TurnUsage): Promise<void> {
    const sessionId = this.sessionId;
    if (!sessionId) return;
    const { session } = await this.current(sessionId);
    if (this.sessionId !== sessionId) return this.dropStale('context');
    // Mid-turn, the vendor's own reading on top of the saved one, as the terminal's gauge takes it (TuiPrompter.setTurnUsage).
    const context = sessionEvent(live ? { ...session, lastUsage: { ...session.lastUsage, ...live, at: new Date().toISOString() } } : session).context;
    if (context) this.channel.send({ type: 'context', sessionId, context });
  }

  /** Readings dropped because the chat changed while they were read, by kind. */
  readonly staleReadings = { usage: 0, context: 0 };

  private dropStale(kind: 'usage' | 'context'): void {
    this.staleReadings[kind] += 1;
    lifecycle('bridge.stale-reading', { kind, dropped: this.staleReadings[kind] });
  }

  /** The conversation's route is ready before the first message: MCP servers
   * and the Gateway connection for an agent route, and nothing left running
   * for one that moved off it. Mirrors the interactive loop's preparedRoute. */
  private async prepareRoute(shown?: HarnessSession): Promise<void> {
    const session = shown ?? (await this.current()).session;
    await reconcileLocalModelLeases(session, this.elsewhere()).catch(quiet('ide/bridge'));
    const key = `${session.id} ${session.route} ${session.nativeHarness ?? ''} ${session.accountId ?? ''}`;
    if (key === this.preparedRoute) return;
    this.preparedRoute = key;
    if (shouldWarmVendorChat(session)) {
      void warmSessionWorker(session.id).catch(quiet('ide/bridge'));
    }
    if (!isClikCodeAgent(session) && this.link.worker?.sessionId !== session.id) return;
    const client = await this.link.workerFor(session.id).catch(quiet('ide/bridge'));
    client?.send({ type: 'prepare' });
  }

  /** Send the queue's head once no turn runs. Coalesced: however many
   * queue-changed arrive, one drain is pending at a time, and none while a
   * turn runs or this client is sending one (its caller drains after). */
  private scheduleDrain(): void {
    if (this.drainScheduled || this.closed || !this.sessionId) return;
    if (this.link.running) return;
    this.drainScheduled = true;
    this.enqueue(async () => {
      this.drainScheduled = false;
      if (this.link.running) return;
      await this.drainQueue();
    });
  }

  runInTerminal(spec: IdeTerminalSpec, request: { environment: Readonly<Record<string, string>>; name: string }): Promise<void> {
    if (this.closed) return Promise.reject(new Error('the editor closed'));
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      this.signIns.set(id, { resolve, reject });
      this.channel.send({ type: 'sign-in', id, name: request.name, spec: encodeTerminalSpec(spec), environment: { ...request.environment } });
    });
  }

  // The turn and worker steps live in bridge-turns.ts and bridge-worker.ts; these
  // are the seams the parts call through (and the ones a test replaces).
  get worker(): WorkerLink['worker'] { return this.link.worker; }
  set worker(value: WorkerLink['worker']) { this.link.worker = value; }
  get workerTurnRunning(): boolean { return this.link.workerTurnRunning; }
  set workerTurnRunning(value: boolean) { this.link.workerTurnRunning = value; }
  get turnWaiter(): WorkerLink['turnWaiter'] { return this.link.turnWaiter; }
  set turnWaiter(value: WorkerLink['turnWaiter']) { this.link.turnWaiter = value; }
  onWorkerEvent(sessionId: string, client: Parameters<WorkerLink['onWorkerEvent']>[1], event: Parameters<WorkerLink['onWorkerEvent']>[2]): void { this.link.onWorkerEvent(sessionId, client, event); }
  private drainQueue(): Promise<void> { return this.turns.drainQueue(); }
  private execute(line: string, options: { queuedTurnId?: string; fromQueuedCommand?: boolean }): Promise<void> { return this.turns.execute(line, options); }
  private runTurn(targetId: string, prompt: string, turn: { echo: boolean; queuedTurnId?: string }): Promise<void> { return this.turns.runTurn(targetId, prompt, turn); }
  /** /search's screen in the editor (bridge-slash-host.ts). */
  searchScreen(): MentionScreen { return searchScreen(this.host); }
  private dispatch(line: string, fromQueuedCommand: boolean): Promise<InteractiveSlashOutcome> { return this.turns.dispatch(line, fromQueuedCommand); }
}

/** Everything this process prints to stdout is either a command's JSON result
 * -- which the editor shows -- or noise from something that did not expect to
 * run without a terminal, which goes to the log. */
export function captureStdout(channel: IdeChannel, stream: NodeJS.WriteStream = process.stdout, log: (line: string) => void = (line) => process.stderr.write(`${line}\n`)): void {
  let buffer = '';
  stream.write = ((chunk: string | Uint8Array, encoding?: BufferEncoding | ((error?: Error | null) => void), callback?: (error?: Error | null) => void): boolean => {
    buffer += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    for (let newline = buffer.indexOf('\n'); newline >= 0; newline = buffer.indexOf('\n')) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      let payload: unknown;
      try { payload = JSON.parse(line); } catch { payload = undefined; }
      if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
        const record = payload as Record<string, unknown>;
        const text = renderPanelText(record);
        channel.send({ type: 'output', payload: record, ...(text === undefined ? {} : { formatted: panelParts(stripVTControlCharacters(text)) }) });
      }
      else if (line.trim()) log(line);
    }
    const done = typeof encoding === 'function' ? encoding : callback;
    done?.();
    return true;
  }) as NodeJS.WriteStream['write'];
}

export function ideInstallReporter(channel: IdeChannel): HarnessInstallReporter {
  return {
    start: (label) => channel.send({ type: 'busy', label }),
    done: () => channel.send({ type: 'busy' }),
    // The error itself reaches the editor as the failed request's notice.
    failed: () => channel.send({ type: 'busy' }),
  };
}

export async function runIdeBridge(config: Conf): Promise<void> {
  const send = process.send?.bind(process);
  if (!send) throw new Error('ide-bridge is started by an editor extension, over an IPC channel');
  // Command results as records, which the editor renders -- never as text
  // drawn for a terminal that is not there.
  process.env.CLIKCODE_OUTPUT_MODE = 'json';
  // One process serves every chat of the window (bridge-mux.ts), even a window of one chat.
  const { runMultiplexedBridge } = await import('./bridge-mux.js');
  return runMultiplexedBridge(config, send);
}
