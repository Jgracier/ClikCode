/** Completion updates (session/roles.ts): when a chat on this machine finishes a turn, every other chat here holding the
 * Orchestrator role is told in one line. The line is a ClikCode notice (session/clikcode-notice.ts): the orchestrator's
 * model reads it as a turn of its own, and no window draws it as the person's message. A turn started by such a notice
 * (or a compaction) tells no one, so two orchestrators never answer each other for ever.
 *
 * Delivery is one write: the line is queued on each Orchestrator chat (durable, `about` the chat that finished, so only that
 * chat's latest waits), then each one's running worker is told to look at its queue. With none running, one is started only
 * when nothing holds the queue: a chat the person stopped, or one waiting on usage, runs it when it next runs anything. */
import { randomUUID } from 'node:crypto';
import { quiet } from '../runtime/lifecycle-log.js';
import { CLIKCODE_NOTICE_TAG, isClikCodeNotice } from '../session/clikcode-notice.js';
import type { HarnessSession } from '../session/model.js';
import { finishedNotice, receivesCompletionUpdates, turnResult, type FinishedTurn } from '../session/roles.js';
import { readState } from '../session/state/read.js';
import { writeState } from '../session/state/write.js';
import { conversationTitle } from '../search/conversations.js';
import { enqueueSessionTurn } from '../turn/checkpoint.js';
import { stripResourceNotes } from '../turn/resource-note-text.js';
import { wakeWorker } from './client.js';

/** What finished, as the orchestrators are told it; undefined when no one is told (a stop, a notice's own turn).
 * `answer` is this turn's own answer (the worker has it live); without it, the transcript's last one, which the turn just wrote.
 * `asked` is what the turn was asked, so the Orchestrator can steer the chat without having its context. */
export function finishedTurn(session: HarnessSession, prompt: string, outcome: string, isCompaction: boolean, answer?: string): FinishedTurn | undefined {
  if (outcome === 'cancelled' || isCompaction || isClikCodeNotice(prompt) || isCanvasNote(prompt)) return undefined;
  const asked = plainRequest(prompt);
  const base = { chat: session.id, title: conversationTitle(session), ...(asked ? { asked } : {}) };
  if (outcome.startsWith('error: ')) return { ...base, outcome: 'blocked', what: outcome.slice('error: '.length) };
  // Without a live answer, the transcript's last message, only when it is this turn's answer: a turn that said nothing ends on its
  // request, and an older answer would be told as this turn's.
  const last = session.messages?.at(-1);
  const said = answer?.trim() ? answer : last?.role === 'assistant' ? last.content : undefined;
  return { ...base, ...turnResult(said, undefined) };
}

/** The canvas's own note in front of a turn it woke the chat for ("[Canvas now: ...]", lib/assistant/orchestrator.ts barNote): that turn
 * answers a chat that finished, so telling the Orchestrators of ITS finish would set two of them answering each other. It is read here
 * as ClikCode's own notices are, by the text it always begins with: the note arrives as the person's message, with nothing else marking it. */
const isCanvasNote = (prompt: string): boolean => /^\[Canvas now:/.test(prompt.trimStart());

/** The request as one short line: whitespace collapsed, any note in front of it (a canvas note, a move note) left out. */
const REQUEST_CHARS = 200;
function plainRequest(prompt: string): string | undefined {
  const text = stripResourceNotes(prompt).replace(/\s+/g, ' ').trim();
  if (!text) return undefined;
  return text.length > REQUEST_CHARS ? `${text.slice(0, text.lastIndexOf(' ', REQUEST_CHARS - 1))}…` : text;
}

/** The chats told of `finished`: each active Orchestrator chat here, never a branch of the chat that finished. */
export function orchestratorsFor(sessions: readonly HarnessSession[], finished: string): HarnessSession[] {
  const conversation = (item: HarnessSession) => item.conversationId ?? item.id;
  const own = conversation(sessions.find((item) => item.id === finished) ?? { id: finished } as HarnessSession);
  return sessions.filter((item) => conversation(item) !== own && item.status === 'active' && !item.movedTo && receivesCompletionUpdates(item.roles));
}

/** Queues the update on every Orchestrator chat here, in one write, then wakes them (see the top of this file). */
export async function tellOrchestrators(turn: FinishedTurn): Promise<void> {
  const state = await readState({ transcripts: [] });
  const told = orchestratorsFor(state.sessions, turn.chat);
  if (!told.length) return;
  const text = `${CLIKCODE_NOTICE_TAG}${finishedNotice(turn)}`;
  const now = new Date().toISOString();
  for (const item of told) enqueueSessionTurn(item, { id: randomUUID(), text, submittedAt: now, kind: 'notification', durable: true, about: turn.chat }, now);
  await writeState(state);
  await Promise.all(told.map((item) => wakeWorker(item.id, !item.queueHeld && !item.queueWait).catch(quiet('worker/chat-finished'))));
}
