/** Completion updates (session/roles.ts): when a chat on this machine finishes a turn, every other chat here holding the
 * Orchestrator role is told in one line. The line is a ClikCode notice (session/clikcode-notice.ts): the orchestrator's
 * model reads it as a turn of its own, and no window draws it as the person's message. A turn started by such a notice
 * (or a compaction) tells no one, so two orchestrators never answer each other for ever. */
import { quiet } from '../runtime/lifecycle-log.js';
import { isClikCodeNotice } from '../session/clikcode-notice.js';
import type { HarnessSession } from '../session/model.js';
import { finishedNotice, receivesCompletionUpdates, turnResult, type FinishedTurn } from '../session/roles.js';
import { readState } from '../session/state/read.js';
import { conversationTitle } from '../search/conversations.js';
import { stripResourceNotes } from '../turn/resource-note-text.js';

/** What finished, as the orchestrators are told it; undefined when no one is told (a stop, a notice's own turn).
 * `answer` is this turn's own answer (the worker has it live); without it, the transcript's last one, which the turn just wrote.
 * `asked` is what the turn was asked, so the Orchestrator can steer the chat without having its context. */
export function finishedTurn(session: HarnessSession, prompt: string, outcome: string, isCompaction: boolean, answer?: string): FinishedTurn | undefined {
  if (outcome === 'cancelled' || isCompaction || isClikCodeNotice(prompt) || isCanvasNote(prompt)) return undefined;
  const asked = plainRequest(prompt);
  const base = { chat: session.id, title: conversationTitle(session), ...(asked ? { asked } : {}) };
  if (outcome.startsWith('error: ')) return { ...base, outcome: 'blocked', what: outcome.slice('error: '.length) };
  const said = answer?.trim() ? answer : session.messages?.findLast((message) => message.role === 'assistant')?.content;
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

/** Each Orchestrator chat on this machine but the one that finished, by id. */
export async function orchestratorChats(except: string): Promise<string[]> {
  const { sessions } = await readState({ transcripts: [] });
  return sessions.filter((item) => item.id !== except && item.status === 'active' && !item.movedTo && receivesCompletionUpdates(item.roles)).map((item) => item.id);
}

/** Tells every Orchestrator chat here: its worker records the notice and runs it, started for it when none runs. */
export async function tellOrchestrators(turn: FinishedTurn): Promise<void> {
  const notice = finishedNotice(turn);
  const { tellChatFinished } = await import('./client.js');
  await Promise.all((await orchestratorChats(turn.chat)).map((id) => tellChatFinished(id, notice).catch(quiet('worker/chat-finished'))));
}
