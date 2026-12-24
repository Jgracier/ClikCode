/** Why a chat's queue is not running, saved on the conversation so every place that shows the chat says it: the window
 * under its queue, and active_conversations (the Orchestrator, the canvas). A queue that waited said nothing, and a chat
 * whose model was out of credit looked idle for hours (2026-12-23). Set by the worker that holds the queue
 * (worker-queue.ts), cleared where a turn begins (turn/checkpoint.ts beginPendingTurn). */
import { quotaResetPhrase } from '../harness/protocol/format.js';

export interface QueueWait {
  /** usage: every account of the chat's provider is spent. model: its model refused the last turn for capacity. */
  reason: 'usage' | 'model';
  /** When it is expected to run again; absent when nothing named a time (it waits for the person's next turn). */
  until?: string;
  /** What said so, in one line: the refusal's own words. */
  detail?: string;
}

/** The one line that says it: what holds the queue, until when, and what the person can do. */
export function queueWaitLine(wait: QueueWait, now: number = Date.now()): string {
  const why = wait.reason === 'usage' ? 'every account of this provider is out of usage' : (wait.detail ?? 'its model refused the last turn');
  const until = wait.until ? `until ${quotaResetPhrase(new Date(wait.until), now)}` : 'until your next message';
  const act = wait.reason === 'usage' ? '/provider to move it' : '/model to change it';
  return `Queue waiting ${until}: ${why} · ${act}`;
}

/** Same wait, so it is not written again. */
export function sameQueueWait(a: QueueWait | undefined, b: QueueWait | undefined): boolean {
  return a?.reason === b?.reason && a?.until === b?.until && a?.detail === b?.detail;
}
