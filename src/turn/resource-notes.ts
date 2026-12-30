/** Private resource notices for the model. When steering is unavailable, a
 * notice waits on disk for this conversation's next turn, including after a
 * worker restart. It is never stored as the user's message. */
import { readFileSync, rmSync } from 'node:fs';
import { atomicWriteFile } from '../session/store/files.js';
import { join } from 'node:path';
import { safeRecordFileName, stateDirectory } from '../session/store/paths.js';

import { isCommandPrompt, wrapResourceNote } from './resource-note-text.js';
import { hasRole, roleInstructions } from '../session/roles.js';
import { ROLE_TOOLS_NOTE } from '../search/role-tools-note.js';
export { stripResourceNotes, wrapResourceNote } from './resource-note-text.js';

function pathFor(sessionId: string): string { return join(stateDirectory(), 'resource-notes', `${safeRecordFileName(sessionId)}.json`); }
function readNotes(sessionId: string): string[] {
  try {
    const value: unknown = JSON.parse(readFileSync(pathFor(sessionId), 'utf8'));
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
  } catch { /* fallback-ok: notes are a current measurement; a lost one is measured again */ return []; }
}
/** A warning is a current measurement, not a history of every crossing.
 * Keep the latest pending reading of each kind; actual stop notices remain
 * separate because each tells the agent which command ended. */
function warningKey(note: string): string | undefined {
  const completion = /\[ClikCode\] Chat finished: "[^"]*" \(([^)]+)\)/.exec(note);
  if (completion?.[1]) return `completion:${completion[1]}`;
  if (note.includes('Disk I/O is stalling the machine')) return 'io';
  if (note.includes('Memory is getting tight:')) return 'memory';
  if (note.includes('The CPU is overloaded:')) return 'cpu';
  if (note.includes('Left running after the command that started')) return 'leftover';
  if (note.includes('Disk is getting tight:') || note.includes('Disk is almost full:')) return 'disk-space';
  if (note.includes('[spoken]')) return 'voice';
  return undefined;
}
/** Written by the conversation's worker, or, while it has none, by the guardian (worker/guardian.ts). */
export async function holdResourceNote(sessionId: string, note: string): Promise<void> {
  const key = warningKey(note);
  const pending = readNotes(sessionId).filter((held) => !key || warningKey(held) !== key);
  const next = [...pending, wrapResourceNote(note)];
  // Completion context is useful while a chat is unattended, but it is not an event log. Bound it even
  // when many distinct chats finish before this conversation gets another user turn.
  const completionIndexes = next.flatMap((held, index) => warningKey(held)?.startsWith('completion:') ? [index] : []);
  const discard = new Set(completionIndexes.slice(0, Math.max(0, completionIndexes.length - 50)));
  await atomicWriteFile(pathFor(sessionId), JSON.stringify(next.filter((_, index) => !discard.has(index))), { durable: false });
}
/** Attach queued notices to the next outgoing turn, then consume them. A command prompt
 * (`/compact`) is sent as it is and the notices wait for the turn after it. */
export function withResourceNotes(sessionId: string, turnText: string): string {
  if (isCommandPrompt(turnText)) return turnText;
  const notes = readNotes(sessionId);
  if (!notes.length) return turnText;
  rmSync(pathFor(sessionId), { force: true });
  return `${notes.join('\n')}\n\n${turnText}`;
}

/** The note a chat moved from another machine carries to its first turn here
 * (session/move.ts), wrapped as a resource note -- so a vendor's copy of the
 * turn read back is stripped of it like one -- in front of the turn's text.
 * Kept on the session, not on disk beside it: it goes with the chat, and is
 * cleared when that turn completes (turn-journal.ts), not when it starts. */
export function withMoveNote(session: { moveNote?: string }, turnText: string): string {
  return session.moveNote && !isCommandPrompt(turnText) ? `${wrapResourceNote(session.moveNote)}\n\n${turnText}` : turnText;
}

/** What the chat's roles tell it (session/roles.ts), in front of every turn's text as a resource note, so it holds for any provider and
 * a vendor's copy of the turn read back is stripped of it. A regular chat (no roles) is sent its words as they are. */
export function withRoleNote(session: { roles?: string[] }, turnText: string): string {
  const said = [roleInstructions(session.roles), ...(hasRole(session.roles, 'orchestrator') ? [ROLE_TOOLS_NOTE] : [])].filter(Boolean).join(' ');
  return said && !isCommandPrompt(turnText) ? `${wrapResourceNote(said)}\n\n${turnText}` : turnText;
}
