/** What one conversation is doing, in a few words: the middle part of every
 * conversation row -- the terminal's board and /resume, and VS Code's history
 * menu -- so the surfaces cannot word it differently.
 *
 *   working 3m · 2 agents   a turn is generating (and sub-agents are out)
 *   needs you               an approval is waiting on the user
 *   working 3m · its progress cannot be read   running, its saved turn unreadable
 *   back 2:30PM             a turn parked until the quota resets
 *   5m ago                  otherwise, when it last changed
 *
 * Chalk free and dependency free, so the webview bundle can import it. */

import { quotaResetPhrase, relativeTime, formatElapsed } from '../harness/protocol/format.js';

/** Where a row is listed: generating, changed in the last 24 hours, older.
 * The keys are on the IDE protocol (IdeConversation.section); only the
 * titles are words. */
export type ConversationSection = 'working' | 'active' | 'past';

export const SECTION_TITLES: Readonly<Record<ConversationSection, string>> = { working: 'Working', active: 'Recent', past: 'Older' };

/** A generating turn, as much of it as a row needs. */
export interface TurnFacts {
  startedAt: string;
  /** When it last did anything, its sub-agents included (turnActiveAt). */
  activeAt: string;
  /** Sub-agents running inside it. */
  agents?: number;
  /** What it waits on by design, with no output meanwhile: a private model finding a server or loading. */
  waitingOn?: string;
  /** Its saved progress could not be read: the worker says it runs, nothing else is known. */
  unreadable?: true;
}

interface ConversationStateFacts {
  updatedAt: string;
  turn?: TurnFacts;
  needsYou?: boolean;
  /** A turn parked for the quota reset: when it sends again. */
  resumeAt?: string;
}

type ConversationStateKind = 'working' | 'needs-you' | 'back' | 'idle';

interface ConversationState {
  kind: ConversationStateKind;
  text: string;
}

type PendingTurnShape = {
  startedAt: string; updatedAt: string;
  subagents?: ReadonlyArray<{ startedAt: string; stepAt?: string }>;
  waitingOn?: string;
  unreadable?: true;
};

const parsed = (iso: string | undefined): number => {
  const at = iso ? Date.parse(iso) : Number.NaN;
  return Number.isNaN(at) ? -Infinity : at;
};

/** When a generating turn last did anything. A sub-agent's own steps are
 * not written to the turn's `updatedAt`, so a turn whose agents are busy
 * would otherwise appear to have no recent activity. */
export function turnActiveAt(pending: PendingTurnShape): string {
  let latest = pending.updatedAt;
  for (const agent of pending.subagents ?? []) {
    const at = agent.stepAt ?? agent.startedAt;
    if (parsed(at) > parsed(latest)) latest = at;
  }
  return latest;
}

/** A transcript's turn in flight as the facts a row needs. */
export function turnFacts(pending: PendingTurnShape): TurnFacts {
  const agents = pending.subagents?.length ?? 0;
  return {
    startedAt: pending.startedAt, activeAt: turnActiveAt(pending), ...(agents ? { agents } : {}),
    ...(pending.waitingOn ? { waitingOn: pending.waitingOn } : {}), ...(pending.unreadable ? { unreadable: true as const } : {}),
  };
}

/** The one state a row shows: needing the user outranks everything, then a
 * running turn, then a parked one, then how long ago.
 *
 * The caller (conversationOption) only passes turn facts when activity is
 * 'working' (verified by sessionActivity in conversationRows), so a turn
 * here is always backed by a live worker. */
export function conversationState(facts: ConversationStateFacts, now: number): ConversationState {
  if (facts.needsYou) return { kind: 'needs-you', text: 'needs you' };
  if (facts.turn) {
    // Running, by its worker's word, with progress nobody can read: said, never drawn as a fresh turn.
    if (facts.turn.unreadable) {
      const began = parsed(facts.turn.startedAt);
      return { kind: 'working', text: `working${Number.isFinite(began) ? ` ${formatElapsed(now - began)}` : ''} · its progress cannot be read` };
    }
    // A model finding a server or loading is the turn's work, minutes long by design: reported as progress.
    if (facts.turn.waitingOn) {
      const began = parsed(facts.turn.startedAt);
      return { kind: 'working', text: `${facts.turn.waitingOn}${Number.isFinite(began) ? ` ${formatElapsed(now - began)}` : ''}` };
    }
    const agents = facts.turn.agents ?? 0;
    const started = parsed(facts.turn.startedAt);
    return {
      kind: 'working',
      text: `working${Number.isFinite(started) ? ` ${formatElapsed(now - started)}` : ''}${agents ? ` · ${agents} agent${agents === 1 ? '' : 's'}` : ''}`,
    };
  }
  if (facts.resumeAt && Number.isFinite(parsed(facts.resumeAt))) {
    return { kind: 'back', text: `back ${quotaResetPhrase(new Date(facts.resumeAt), now)}` };
  }
  return { kind: 'idle', text: relativeTime(facts.updatedAt, now) };
}
