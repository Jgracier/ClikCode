/** What a running sub-agent has said and done, pushed to the windows that ask (`watch-subagents`) as it grows.
 *
 * A sub-agent's calls are in the turn's own stream (`activity` with its `parentId`); its words are not -- a harness keeps them in its
 * own transcript or thread, which `readConversationSubagent` reads for the terminal's sub-agent view and for `read-subagent`. A
 * window that must show them as they are said (an editor, the ClikDeploy canvas, the phone) cannot ask again and again, so this does
 * the asking, here on the machine where the transcript is a local file: once when the sub-agent starts, then every `POLL_MS` while it
 * runs (nothing is sent when nothing changed), and a last time when it ends. What is sent is only the rows from the first one that
 * differs from what was sent before. */
import type { SubAgentRow } from '../harness/subagent-read.js';
import type { WorkerEvent } from './protocol.js';
import { quiet } from '../runtime/lifecycle-log.js';

/** How often a running sub-agent's transcript is looked at. A local file; a look that finds it unchanged sends nothing. */
export const SUBAGENT_POLL_MS = 250;

interface Running {
  /** The rows last sent, so only what differs is. */
  sent: string[];
  reading: boolean;
  /** A read was wanted while one was under way. */
  again: boolean;
  closing: boolean;
}

export class SubagentFeed {
  private readonly running = new Map<string, Running>();
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(private readonly deps: {
    /** The rows of the sub-agent that call `parentId` started, as they are now. */
    read: (parentId: string) => Promise<SubAgentRow[]>;
    /** To the windows that asked; none: nothing is read. */
    send: (event: Extract<WorkerEvent, { type: 'subagent-rows' }>) => void;
    watching: () => boolean;
  }) {}

  /** A sub-agent started: read at once, then as it runs. */
  open(parentId: string): void {
    if (this.running.has(parentId)) return;
    this.running.set(parentId, { sent: [], reading: false, again: false, closing: false });
    if (!this.timer) {
      this.timer = setInterval(() => { for (const id of this.running.keys()) void this.look(id); }, SUBAGENT_POLL_MS);
      this.timer.unref?.();
    }
    void this.look(parentId);
  }

  /** It ended: read once more and say it is over. */
  async close(parentId: string): Promise<void> {
    const entry = this.running.get(parentId);
    if (!entry) return;
    entry.closing = true;
    await this.look(parentId);
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.running.keys()].map((id) => this.close(id)));
  }

  /** A window asked to be told: the rows now, whole, for each sub-agent running. */
  catchUp(): void {
    for (const entry of this.running.values()) entry.sent = [];
    for (const id of this.running.keys()) void this.look(id);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.running.clear();
  }

  private async look(parentId: string): Promise<void> {
    const entry = this.running.get(parentId);
    if (!entry) return;
    if (entry.reading) { entry.again = true; return; }
    entry.reading = true;
    // Whether this look is the last is decided as it starts: an end that comes while it reads is looked at again, after.
    const last = entry.closing;
    try {
      const rows = this.deps.watching() ? await this.deps.read(parentId).catch(quiet('worker/subagent-feed')) : undefined;
      if (rows) {
        const json = rows.map((row) => JSON.stringify(row));
        let from = 0;
        while (from < json.length && from < entry.sent.length && json[from] === entry.sent[from]) from++;
        const changed = from < json.length || from < entry.sent.length;
        if (changed || last) {
          entry.sent = json;
          this.deps.send({ type: 'subagent-rows', parentId, from, rows: rows.slice(from), running: !last });
        }
      } else if (last) {
        // Could not be read at the end: still said to be over.
        this.deps.send({ type: 'subagent-rows', parentId, from: entry.sent.length, rows: [], running: false });
      }
    } finally {
      entry.reading = false;
      if (entry.again) {
        entry.again = false;
        void this.look(parentId);
      } else if (last) {
        this.running.delete(parentId);
        if (this.running.size === 0 && this.timer) { clearInterval(this.timer); this.timer = undefined; }
      }
    }
  }
}
