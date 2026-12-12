/** The bridge's attachment to the conversation's worker: attach, follow its
 * events, and stop a turn and see that it lands. */
import { quiet } from '../runtime/lifecycle-log.js';
import { noticeLevel } from './notice-level.js';
import { WorkerClient } from '../worker/client.js';
import { WindowSignIns } from '../worker/window-sign-in.js';
import { cancelOrigin, MOVED_REASON, type WorkerEvent } from '../worker/protocol.js';
import { CONVERSATION_HANDOFF_REASON } from '../worker/registry.js';
import { TurnFailed, WorkerRetiring } from './bridge-support.js';
import type { BridgeHost } from './bridge-host.js';

export class WorkerLink {
  worker: { sessionId: string; client: WorkerClient } | undefined;
  /** Seen waiting-start without its waiting-stop: a turn is running on this
   * conversation's worker, whichever client started it. */
  workerTurnRunning = false;
  /** The same for the vendor's own background work, which no message waits behind: one sent over it starts a turn. */
  vendorWorkRunning = false;
  /** The last turn ended stopped: nothing queued behind it runs until the user acts. */
  stopped = false;
  /** `taken`: the worker has said it has the submit (a turn started, queued, or failed). Until then it may only be in the socket. */
  turnWaiter: { resolve: () => void; reject: (error: Error) => void; error?: Error; taken?: boolean } | undefined;
  /** Sign-ins the panel runs for its worker: only for the conversation it
   * shows, and taken down when it stops showing it or the request closes. */
  readonly signIns = new WindowSignIns();

  constructor(private readonly host: Pick<BridgeHost, 'channel' | 'prompter' | 'sessionId' | 'closed' | 'shown' | 'enqueue' | 'report' | 'refreshUsage' | 'emitContext' | 'scheduleDrain' | 'features'>) {}

  async workerFor(sessionId: string): Promise<WorkerClient> {
    if (this.worker?.sessionId === sessionId) return this.worker.client;
    this.detach();
    // This process serves one call and is stopped: a sign-in it ran would die with it, so the worker runs it and this only draws it.
    const client = await WorkerClient.attach(sessionId, { signInStates: true });
    const initial = await client.initialSnapshot;
    this.worker = { sessionId, client };
    const live = initial.type === 'snapshot' ? initial.live : undefined;
    this.workerTurnRunning = Boolean(live) && !live?.vendorWork;
    this.vendorWorkRunning = Boolean(live?.vendorWork);
    this.host.channel.send({ type: 'worker', sessionId, event: initial });
    // An editor that shows what a running sub-agent says (the `subagent-rows` feature) is told as it is said; asked before the first event, so none is missed.
    if (this.host.features.has('subagent-rows')) client.send({ type: 'watch-subagents', on: true });
    /** Its chat moved to another machine, or its worker yielded the conversation to one: this panel must not
     * start a worker for it again and take the conversation back. */
    let movedAway = false;
    client.on('event', (event: WorkerEvent) => {
      if (event.type === 'shutdown' && (event.reason === MOVED_REASON || event.reason === CONVERSATION_HANDOFF_REASON)) movedAway = true;
      this.onWorkerEvent(sessionId, client, event);
    });
    client.on('close', () => {
      if (this.worker?.client !== client) return;
      // What it asked dies with it; the worker that replaces it asks again.
      this.signIns.withdrawAll();
      const midTurn = this.workerTurnRunning || Boolean(this.turnWaiter);
      const untaken = this.untakenSubmit();
      this.worker = undefined;
      this.workerTurnRunning = this.vendorWorkRunning = false;
      // A worker that left before saying it had the message never ran it: it goes to the worker that replaces this one (bridge-turns.ts).
      if (untaken) this.failTurn(new WorkerRetiring('The worker left before it took the message.'));
      else if (midTurn) this.failTurn(new Error('session worker connection closed unexpectedly'));
      // The worker left -- retired for a newer build, timed out, or dropped
      // this window for reading too slowly. Attach to it again (or to its
      // replacement): its snapshot says whether a turn still runs, and a
      // panel told nothing else would show one for ever.
      if (this.host.closed || this.host.sessionId !== sessionId || movedAway) return;
      this.host.enqueue(async () => {
        if (this.host.closed || this.host.sessionId !== sessionId || this.worker) return;
        await this.workerFor(sessionId).catch(quiet('ide/bridge-worker'));
      });
    });
    return client;
  }

  /** Stop: sent to the worker, attached on the way if need be. The worker
   * answers (`stopping`, then the turn's end, or `stop-done`); this keeps no
   * clock and sends nothing twice. */
  async cancelTurn(restoreDraft: boolean, trigger: 'editor-stop' | 'programmatic' = 'editor-stop'): Promise<void> {
    const id = this.host.sessionId;
    try {
      const client = this.worker?.client ?? (id ? await this.workerFor(id) : undefined);
      client?.send({ type: 'cancel', restoreDraft, origin: cancelOrigin('bridge', trigger) });
    } catch (error) { this.host.report(error); }
  }

  detach(): void {
    const worker = this.worker;
    if (!worker) return;
    this.worker = undefined;
    this.workerTurnRunning = this.vendorWorkRunning = false;
    // The panel no longer shows that conversation: its sign-ins come down,
    // and the worker gives them to a window that does (its detach).
    this.signIns.withdrawAll();
    try { worker.client.send({ type: 'detach' }); worker.client.close(); } catch { /* fail-open-ok: already gone */ }
  }

  onWorkerEvent(sessionId: string, client: WorkerClient, event: WorkerEvent): void {
    // The prompt was not started: the editor keeps showing it, and the turn is sent again to the worker that replaces this one (bridge-turns.ts).
    if (event.type === 'submit-rejected' && event.retry) { this.failTurn(new WorkerRetiring(event.message)); return; }
    if (this.turnWaiter && ((event.type === 'waiting-start' && !event.vendorWork) || event.type === 'submit-queued' || event.type === 'turn-error')) this.turnWaiter.taken = true;
    this.host.channel.send({ type: 'worker', sessionId, event, ...(event.type === 'note' ? { level: noticeLevel(event.message) } : {}) });
    // The worker's answer to a steer is what completes that send, after the answer itself (bridge-turns.ts send).
    if (event.type === 'submission' && event.id) this.host.channel.send({ type: 'send-complete', id: event.id });
    switch (event.type) {
      case 'waiting-start':
        this.vendorWorkRunning = event.vendorWork === true;
        this.workerTurnRunning = !this.vendorWorkRunning;
        if (this.vendorWorkRunning) return;
        this.stopped = false;
        return;
      case 'sign-in-pending':
        // The panel shows this conversation: it runs the sign-in unless a window already does.
        if (this.host.sessionId === sessionId) client.send({ type: 'sign-in-claim', id: event.id });
        return;
      case 'sign-in-request':
        // Not the conversation the panel shows: given back, for a window that shows it.
        if (this.host.sessionId !== sessionId) { client.send({ type: 'sign-in-release', id: event.id }); return; }
        // The worker has no terminal; the editor has one. The worker retries
        // the turn once this answers.
        // The sign-in runs here and shows in the panel, like every other. It
        // is the turn's, which holds the queue anyway: not the job that
        // happened to attach this worker.
        this.signIns.run(event, this.host.prompter, (response) => client.send(response), (work) => this.host.prompter.holding(undefined, work));
        return;
      case 'sign-in-input-accepted':
        this.host.channel.send(event);
        return;
      case 'sign-in-state':
        // A sign-in the worker runs: shown as the card; its Cancel and key row go back to the worker.
        this.host.prompter.workerSignIn(event, {
          answer: (text, inputId) => client.send({ type: 'sign-in-input', id: event.id, text, ...(inputId ? { inputId } : event.inputId ? { inputId: event.inputId } : {}) }),
          cancel: () => client.send({ type: 'sign-in-cancel', id: event.id }),
        });
        return;
      case 'usage':
        // The vendor's reading mid-turn: the gauge moves with it, as the terminal's does.
        void this.host.emitContext(event.usage).catch(quiet('ide/bridge-worker'));
        return;
      case 'request-closed':
        // Answered in another window, or the turn ended: taken down here.
        this.signIns.withdraw(event.id);
        this.host.prompter.closeWorkerSignIn(event.id);
        return;
      case 'turn-error':
        if (this.turnWaiter) this.turnWaiter.error = new TurnFailed(event.message);
        return;
      case 'waiting-stop': {
        // The vendor's own work ended: a message sent meanwhile is still on its way to its own turn.
        this.vendorWorkRunning = false;
        if (event.vendorWork) { this.refreshFigures(); return; }
        this.workerTurnRunning = false;
        this.stopped = event.stopped === true;
        const waiter = this.turnWaiter;
        this.turnWaiter = undefined;
        // The turn is settled first: its end must not hang on the gauge below.
        if (waiter) (waiter.error ? waiter.reject(waiter.error) : waiter.resolve());
        // A turn this editor only followed (a terminal's, or one the worker
        // started) ended: what was queued behind it is this client's to send.
        // Its own turn's caller drains once the turn returns.
        else this.host.scheduleDrain();
        this.refreshFigures();
        return;
      }
      case 'queue-changed':
        // Something was queued or consumed: nothing runs it but a client, and
        // the one that queued it may be this editor following another's turn.
        this.host.scheduleDrain();
        return;
      case 'submit-queued': {
        // The worker had a turn running and queued this submit behind it.
        // The waiter resolves at that turn's waiting-stop and the drain sends
        // the message then; if that stop came first, nothing is left to wait
        // for, and resending now cannot land in a running turn.
        if (this.workerTurnRunning) return;
        const waiter = this.turnWaiter;
        this.turnWaiter = undefined;
        waiter?.resolve();
        return;
      }
      case 'shutdown':
        // A worker retires idle, so a send in flight can meet it: until the worker said it took the message, it is sent again to the replacement.
        if (this.untakenSubmit()) this.failTurn(new WorkerRetiring(event.reason));
        else if (this.workerTurnRunning || this.turnWaiter) this.failTurn(new Error(`session worker exited mid-turn: ${event.reason}`));
        return;
      default:
        return;
    }
  }

  /** The turn's cost is on the conversation's figure now. Started on a later tick, so even a synchronous throw is a
   * logged rejection rather than an exception out of the socket's event handler. */
  private refreshFigures(): void {
    void Promise.resolve().then(() => (this.host.shown ? this.host.refreshUsage() : this.host.emitContext())).catch(quiet('ide/bridge-worker'));
  }

  /** A submit was sent and the worker has not said it has it: it may never have been read. */
  private untakenSubmit(): boolean {
    return Boolean(this.turnWaiter) && !this.turnWaiter?.taken && !this.workerTurnRunning;
  }

  failTurn(error: Error): void {
    const waiter = this.turnWaiter;
    this.turnWaiter = undefined;
    waiter?.reject(error);
  }

  /** A turn is running here, or this client is waiting on one it sent. */
  get running(): boolean {
    return this.workerTurnRunning || Boolean(this.turnWaiter);
  }

  /** Anything runs here, the vendor's background work included: what would be cut off if the chat moved or was deleted. */
  get busy(): boolean {
    return this.running || this.vendorWorkRunning;
  }
}
