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

/** What finished, as the orchestrators are told it; undefined when no one is told (a stop, a notice's own turn). */
export function finishedTurn(session: HarnessSession, prompt: string, outcome: string, isCompaction: boolean): FinishedTurn | undefined {
  if (outcome === 'cancelled' || isCompaction || isClikCodeNotice(prompt)) return undefined;
  const base = { chat: session.id, title: conversationTitle(session) };
  if (outcome.startsWith('error: ')) return { ...base, outcome: 'blocked', what: outcome.slice('error: '.length) };
  const answer = session.messages?.findLast((message) => message.role === 'assistant')?.content;
  return { ...base, ...turnResult(answer, undefined) };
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
