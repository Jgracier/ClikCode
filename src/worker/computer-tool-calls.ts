/** A computer tool call runs once per call id, however many times it is asked for. A caller that heard nothing within its few seconds
 * (a worker stalled on disk, say) asks again the old way with the same id (commands/computer-tool-client.ts); a second run would
 * repeat what the first did at a site (two keys created). A repeat joins the run in flight, or is answered with its result. */
import { turnCancelledError } from '../agent/cancellation.js';
import type { Socket } from 'node:net';
import { quiet } from '../runtime/lifecycle-log.js';

export interface ToolCallResult { ok: boolean; output: string }

/** How long a finished call's result is kept for a late repeat. */
const KEEP_MS = 10 * 60_000;

/** `ended`: the run finished, or every caller gave it up (its result can reach nobody, so nothing waits on it). */
interface Entry { waiters: Set<Socket>; result?: ToolCallResult; controller: AbortController; ended: Promise<void>; abandon: () => void }

export class ToolCalls {
  /** Calls whose run has not finished. */
  private readonly running = new Set<Entry>();
  private readonly entries = new Map<string, Entry>();
  constructor(private readonly send: (socket: Socket, event: { type: 'computer-tool-started'; id: string } | { type: 'computer-tool-progress'; id: string; note: string } | ({ type: 'computer-tool-result'; id: string } & ToolCallResult)) => void, private readonly keepMs = KEEP_MS) {}

  /** Runs `run` for `id` unless it already runs or ran; `socket` hears that it started and, when it ends, its result. The run is
   * stopped only when every socket waiting on it has closed. */
  take(socket: Socket, id: string, run: (signal: AbortSignal, progress: (note: string) => void) => Promise<ToolCallResult>): void {
    this.send(socket, { type: 'computer-tool-started', id });
    const known = this.entries.get(id);
    if (known) {
      if (known.result) this.send(socket, { type: 'computer-tool-result', id, ...known.result });
      else this.wait(known, socket);
      return;
    }
    let abandon!: () => void;
    const abandoned = new Promise<void>((resolve) => { abandon = resolve; });
    const entry: Entry = { waiters: new Set(), controller: new AbortController(), ended: abandoned, abandon };
    this.entries.set(id, entry);
    this.wait(entry, socket);
    const running = run(entry.controller.signal, (note) => this.progress(id, note)).catch((error: unknown) => ({ ok: false, output: error instanceof Error ? error.message : String(error) })).then((result) => {
      entry.result = result;
      for (const waiter of entry.waiters) if (!waiter.destroyed) this.send(waiter, { type: 'computer-tool-result', id, ...result });
      entry.waiters.clear();
      const timer = setTimeout(() => { if (this.entries.get(id) === entry) this.entries.delete(id); }, this.keepMs);
      timer.unref?.();
    }).catch(quiet('worker/computer-tool-calls'));
    entry.ended = Promise.race([running, abandoned]);
    this.running.add(entry);
    void running.then(() => this.running.delete(entry));
  }

  /** Still running: every socket waiting on `id` is told why, so none of them treats the wait as a silent call. */
  progress(id: string, note: string): void {
    const entry = this.entries.get(id);
    if (!entry || entry.result) return;
    for (const waiter of entry.waiters) if (!waiter.destroyed) this.send(waiter, { type: 'computer-tool-progress', id, note });
  }

  /** `socket` no longer waits for call `id` (`computer-tool-cancel`): its own time limit passed, or its agent withdrew the
   * call. The caller's connection stays open for its other calls, so this, not its closing, is what lets the run go. */
  release(socket: Socket, id: string): void {
    const entry = this.entries.get(id);
    if (!entry || entry.result || !entry.waiters.delete(socket)) return;
    this.giveUpIfUnwanted(entry);
  }

  /** A run nobody waits on any more is stopped (a private prompt it holds closes with it) and is no longer waited on. */
  private giveUpIfUnwanted(entry: Entry): void {
    if (entry.result || entry.waiters.size) return;
    entry.controller.abort();
    entry.abandon();
  }

  /** A model's final answer is not completion of tools it left awaiting human input.
   * Wait through the result (including saving it), unless the user stops the turn.
   * Only calls someone still waits on: one every caller gave up (timed out, withdrawn) can deliver its result to
   * nobody, and waiting on it held the finished turn open for ever (2026-12-09: 'login.amd.com details', 1 h 6 min). */
  async settled(signal?: AbortSignal): Promise<void> {
    const awaited = (): Entry[] => [...this.running].filter((entry) => !entry.controller.signal.aborted);
    if (!awaited().length) return;
    let abort!: () => void;
    const cancelled = new Promise<never>((_, reject) => {
      abort = () => reject(turnCancelledError());
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) abort();
    });
    try {
      for (let open = awaited(); open.length; open = awaited()) await Promise.race([Promise.all(open.map((entry) => entry.ended)), cancelled]);
    } finally {
      signal?.removeEventListener('abort', abort);
    }
  }

  private wait(entry: Entry, socket: Socket): void {
    entry.waiters.add(socket);
    socket.once('close', () => {
      if (entry.waiters.delete(socket)) this.giveUpIfUnwanted(entry);
    });
  }
}
