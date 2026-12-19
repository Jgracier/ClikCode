import { retainUpload, retainUploadedImages } from '../session/retained-images.js';
import type { IdeUploads } from './upload.js';
/** Running lines and turns for the open conversation: what is sent at once or
 * queued, the queue's drain, one turn through the worker, and how a failed
 * turn is recovered (another account, another provider, a wait for the reset). */
import { lifecycle, quiet } from '../runtime/lifecycle-log.js';
import { holdLocalModelAfterTurn } from '../commands/ai/local-model.js';
import { queuedNext } from '../session/queue-next.js';
import { existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { expandHomePath, queueAttachment } from '../session/attachments.js';
import { afterTurnFailure, prepareTurn } from '../session/attach.js';
import { readState } from '../session/state/read.js';
import { writeState } from '../session/state/write.js';
import { consumeSessionTurn, holdQueuedTurns } from '../turn/checkpoint.js';
import { resumeWaitLabel } from '../turn/usage-exhausted.js';
import { isShellCommandLine } from '../commands/ai/shell-run.js';
import { aiSessionCommand } from '../tui/slash/handlers.js';
import { dispatchLine } from '../tui/slash/dispatch.js';
import { sessionHarness, slashRouteContextFor } from '../tui/slash/context.js';
import { commandDuringTurn, slashLineIsCommand } from '../tui/slash/queue.js';
import type { InteractiveSlashOutcome } from '../tui/slash/interactive-keys.js';
import type { ExhaustionRetryGuard } from '../session/exhaustion.js';
import { offerResumeIn } from '../tui/pickers/resume-in.js';
import { messageOf, TurnFailed, WorkerRetiring } from './bridge-support.js';
import { createSlashHost } from './bridge-slash-host.js';
import type { BridgeHost } from './bridge-host.js';
import { sleep } from '../runtime/sleep.js';
import { reattachWaitFor, REATTACH_WAITS_MS } from '../worker/reattach.js';

export class BridgeTurns {
  /** The same-provider retry after running out: once per interrupted turn. */
  private readonly exhaustionGuard: ExhaustionRetryGuard = {};
  /** What the last turn actually sent, when a slash command expanded the
   * line (/review): what an interrupted turn recorded is compared to. */
  private sentPrompt: string | undefined;

  /** Counted by every Stop: a submit prepared before one is dropped, not sent
   * (the Stop reached the worker while nothing was there to stop). */
  private cancelEpoch = 0;
  /** The epoch the queued send job was typed at. */
  private submitEpoch: number | undefined;
  /** Whether the line being executed reached its turn (turn-start was sent). */
  private turnStarted = false;
  /** The window's identity for the send currently entering a new turn. */
  private submissionId?: string;

  constructor(private readonly host: BridgeHost, private readonly uploads: Pick<IdeUploads, 'claim'>) {}

  noteCancel(): void { this.cancelEpoch++; }

  /** Takes the files a `send` names from this bridge's uploads into the
   * conversation. Images are queued for the turn, so the model is shown them;
   * every file is kept with the conversation and named in the message by its path,
   * so the person sees what went and the agent can open it with its own tools. Returns the message to send. */
  private async attach(paths: readonly string[], line: string): Promise<string> {
    if (paths.length > 10) throw new Error('A message can carry up to 10 attachments.');
    const staged = paths.map((path) => this.uploads.claim(path));
    try {
      if (staged.some((upload) => !upload)) throw new Error('An attachment expired before it was sent. Attach it again.');
      const sessionId = this.host.requireSession();
      const state = await readState({ transcripts: [sessionId] });
      const session = state.sessions.find((item) => item.id === sessionId);
      if (!session) throw new Error('The ClikCode conversation is no longer available.');
      // Every file is named in the message by the path it was kept at, as a path dragged into the terminal is: the
      // person sees what went, and the agent can open it. An image is also queued, so the model is shown it.
      const files: string[] = [];
      for (const upload of staged) {
        const kept = await retainUpload(upload!.path, upload!.name, sessionId);
        if (upload!.image) await queueAttachment(session, kept);
        files.push(upload!.image ? `Attached image: ${kept}` : `Attached file: ${kept}`);
      }
      session.updatedAt = new Date().toISOString();
      await writeState(state);
      const words = line || (staged.every((upload) => upload!.image) ? (staged.length === 1 ? 'Look at the attached image.' : 'Look at the attached images.') : '');
      return [words, ...files].filter(Boolean).join('\n');
    } finally {
      for (const upload of staged) if (upload) await rm(upload.directory, { recursive: true, force: true }).catch(quiet('ide/bridge'));
    }
  }

  async send(text: string, id?: string, mode?: 'steer' | 'queue', attachments: readonly string[] = []): Promise<void> {
    let line = text.trim();
    const complete = (): void => { if (id) this.host.channel.send({ type: 'send-complete', id }); };
    if (!line && !attachments.length) { complete(); return; }
    try {
      if (attachments.length) {
        line = await this.attach(attachments, line);
        // A message with files is a turn of its own: steered into a running turn, its text would arrive without them.
        mode = 'queue';
      }
      else if (this.host.sessionId) line = await retainUploadedImages(line, this.host.sessionId);
      if (this.host.link.workerTurnRunning && this.host.link.worker) {
        const sessionId = this.host.link.worker.sessionId;
        const { session } = await this.host.current(sessionId);
        const context = slashRouteContextFor(session, sessionHarness(session), (path) => existsSync(expandHomePath(path)));
        if (isShellCommandLine(line) || slashLineIsCommand(line, context)) {
          // ClikCode's own command: applied now if it is a pure setting,
          // otherwise run when the turn ends -- never sent to the model.
          const result = await commandDuringTurn(sessionId, line);
          if (id) this.host.channel.send({ type: 'worker', sessionId, event: { type: 'submission', id, disposition: result.disposition, ...(result.commandOutcome ? { commandOutcome: result.commandOutcome } : {}) } });
          await this.host.emitSession();
          lifecycle('ide.send', { ...(id ? { sendId: id } : {}), route: 'command', disposition: result.disposition });
          complete();
          return;
        }
        this.host.link.worker.client.send({ type: 'steer', text: line, ...(id ? { id } : {}), ...(mode ? { mode } : {}) });
        // After the send, so the line says it went (a throw above lands in the catch, not here).
        lifecycle('ide.send', { ...(id ? { sendId: id } : {}), route: mode === 'queue' ? 'queue' : 'steer' });
        // Not complete yet: the worker's `submission` says whether it was steered in, queued, or refused, and the send is complete when
        // that arrives (bridge-worker.ts onWorkerEvent). Said here, a queued or refused message was reported as taken.
        return;
      }
    } catch (error) {
      this.host.channel.send({ type: 'restore-draft', text: line });
      this.host.report(error);
      complete();
      return;
    }
    const typedAt = this.cancelEpoch;
    this.host.enqueue(async () => {
      try {
        this.submitEpoch = typedAt;
        this.submissionId = id;
        // Logged as the turn is handed to execute (the send itself), not when it was only queued behind earlier work.
        lifecycle('ide.send', { ...(id ? { sendId: id } : {}), route: 'turn' });
        await this.host.execute(line, {});
        this.submissionId = undefined;
        await this.host.drainQueue();
      } finally {
        this.submissionId = undefined;
        complete();
      }
    });
  }

  /** Messages typed during a turn that the harness could not take mid-turn,
   * and commands that waited for the turn to end: sent in order, as the
   * interactive loop does at the top of every pass. */
  async drainQueue(): Promise<void> {
    let previous: string | undefined;
    // A stopped turn's queue is held (queueHeld): what is queued behind it waits for the user.
    while (!this.host.closed && this.host.sessionId) {
      const state = await readState({ transcripts: [this.host.sessionId!] });
      const session = state.sessions.find((item) => item.id === this.host.sessionId);
      const next = session ? queuedNext(session, previous ? { justRan: previous } : {}) : undefined;
      if (!session || !next) return;
      const queued = next.entry;
      previous = queued.id;
      if (next.kind === 'command') {
        if (consumeSessionTurn(session, queued.id, 'command-run')) await writeState(state);
        await this.host.execute(queued.text, { fromQueuedCommand: true });
      } else {
        await this.host.execute(queued.text, { queuedTurnId: queued.id });
      }
    }
  }

  async execute(line: string, options: { queuedTurnId?: string; fromQueuedCommand?: boolean }): Promise<void> {
    const id = this.host.requireSession();
    this.sentPrompt = undefined;
    this.turnStarted = false;
    try {
      if (options.queuedTurnId) {
        await this.host.runTurn(id, line, { echo: true, queuedTurnId: options.queuedTurnId });
        return;
      }
      const outcome = await this.host.dispatch(line, Boolean(options.fromQueuedCommand));
      if (outcome.notice) this.host.channel.send({ type: 'notice', message: outcome.notice, level: 'info' });
      if (outcome.exit) {
        this.host.channel.send({ type: 'closed', sessionId: id });
        this.host.closeConversation();
        return;
      }
      if (outcome.id && outcome.id !== this.host.sessionId) await this.host.switchTo(outcome.id);
      else await this.host.emitSession();
      // /redo: the conversation went back; its prompt goes to the message box.
      if (outcome.draft !== undefined) this.host.channel.send({ type: 'restore-draft', text: outcome.draft });
      if (outcome.prompt) {
        this.sentPrompt = outcome.prompt;
        await this.host.runTurn(this.host.requireSession(), outcome.prompt, { echo: outcome.echo !== false });
      }
    } catch (error) {
      const next = await afterTurnFailure(this.host.prompter && offerResumeIn(this.host.prompter), id, error, {
        line, sent: this.sentPrompt ?? line, guard: this.exhaustionGuard, ...(options.queuedTurnId ? { queuedTurnId: options.queuedTurnId } : {}),
      });
      if ('retry' in next) {
        await this.host.execute(next.retry, {});
        return;
      }
      if ('moved' in next) {
        await this.host.switchTo(next.moved.id);
        // No prompt: another window already carried this turn on there.
        if (next.moved.prompt !== undefined) await this.host.execute(next.moved.prompt, {});
        return;
      }
      if (next.waiting) {
        // The worker sends it at the reset; it hears of the parked turn now.
        this.host.link.worker?.client.send({ type: 'refresh' });
        this.host.channel.send({ type: 'notice', message: `${resumeWaitLabel(next.waiting)} · a new message cancels`, level: 'info' });
        void this.host.refreshUsage().catch(quiet('ide/bridge-turns'));
        return;
      }
      // A typed message that failed before its turn began (no worker, a route
      // that could not be prepared) never reached anyone: it goes back to the
      // message box with the reason. Once the turn began it is the
      // conversation's, and stays there.
      const back = !this.turnStarted && !options.queuedTurnId && !next.cancelled && this.sentPrompt !== undefined && !next.back.includes(line)
        ? [...next.back, line] : next.back;
      if (back.length) this.host.channel.send({ type: 'restore-draft', text: back.join('\n\n') });
      this.host.report(error);
    } finally {
      await this.host.emitSession().catch(quiet('ide/bridge-turns'));
    }
  }

  /** One turn through the conversation's worker, after what the terminal
   * does before one (prepareTurn). */
  async runTurn(targetId: string, prompt: string, turn: { echo: boolean; queuedTurnId?: string }): Promise<void> {
    try { await this.sendTurn(targetId, prompt, turn); } finally {
      // A local model the turn brought up is held for this chat's panel from here, so it stays warm for the next message.
      await holdLocalModelAfterTurn(targetId).catch(quiet('ide/bridge-turns'));
    }
  }

  private async sendTurn(targetId: string, prompt: string, turn: { echo: boolean; queuedTurnId?: string }): Promise<void> {
    const epoch = this.submitEpoch ?? this.cancelEpoch;
    this.submitEpoch = undefined;
    await prepareTurn(targetId);
    await this.host.prepareRoute();
    const client = await this.host.link.workerFor(targetId);
    if (epoch !== this.cancelEpoch) {
      // Stopped before it was sent: it never runs. A typed message goes back
      // to the composer; a queued one stays queued for the user to decide.
      // Held on the conversation, as a stopped turn's queue is (the worker never saw this one, so it cannot).
      const held = await readState({ transcripts: [targetId] });
      const heldSession = held.sessions.find((item) => item.id === targetId);
      if (heldSession && holdQueuedTurns(heldSession)) await writeState(held);
      this.host.channel.send({ type: 'worker', sessionId: targetId, event: { type: 'submit-rejected', message: 'Stopped' } });
      if (turn.echo && !turn.queuedTurnId) this.host.channel.send({ type: 'worker', sessionId: targetId, event: { type: 'restore-draft', text: prompt, ...(this.submissionId ? { ids: [this.submissionId] } : {}) } });
      return;
    }
    this.turnStarted = true;
    this.host.channel.send({ type: 'turn-start', sessionId: targetId, ...(this.submissionId ? { submissionId: this.submissionId } : {}), ...(turn.echo ? { prompt } : {}), ...(turn.queuedTurnId ? { queuedTurnId: turn.queuedTurnId } : {}) });
    // A worker being replaced for a newer build refuses the prompt (nothing was started): it goes to the worker that replaces it. The old one is
    // let go first, and the delay lets it finish exiting so the next attach starts a new worker instead of finding it.
    let current = client;
    for (let attempt = 0; ; attempt++) {
      try {
        await new Promise<void>((resolve, reject) => {
          this.host.link.turnWaiter = { resolve, reject };
          current.send({ type: 'submit', text: prompt, echo: turn.echo, ...(turn.queuedTurnId ? { queuedTurnId: turn.queuedTurnId } : {}), ...(this.submissionId ? { sendId: this.submissionId } : {}) });
        });
        return;
      } catch (error) {
        // The same ladder the attach retries use (worker/reattach.ts), read one try at a time: the
        // wait after the last rung is not taken, so a worker that never comes back is reported, not waited on for ever.
        if (error instanceof WorkerRetiring && attempt < REATTACH_WAITS_MS.length) {
          this.host.link.detach();
          await sleep(reattachWaitFor(attempt));
          current = await this.host.link.workerFor(targetId);
          continue;
        }
        throw error instanceof TurnFailed || error instanceof WorkerRetiring ? error : new TurnFailed(messageOf(error));
      }
    }
  }

  /** A line typed between turns: the terminal's routing (dispatchLine), with
   * the editor's widgets where the terminal draws its own. */
  async dispatch(line: string, fromQueuedCommand: boolean): Promise<InteractiveSlashOutcome> {
    const id = this.host.requireSession();
    // `!<command>`: run here, its output a transcript message for next turn.
    if (isShellCommandLine(line)) {
      return this.withBusy(line, () => this.host.quietly(async () => {
        // Quiet: its result payload repeats the transcript message the chat
        // already shows, and would be drawn a second time as an output card.
        const resulting = await aiSessionCommand(id, line);
        return resulting !== id ? { id: resulting } : {};
      }));
    }
    return dispatchLine(createSlashHost(this.host, this), id, line, { fromQueuedCommand });
  }

  async withBusy<T>(label: string, work: () => Promise<T>): Promise<T> {
    this.host.channel.send({ type: 'busy', label });
    try { return await work(); } finally { this.host.channel.send({ type: 'busy' }); }
  }
}
