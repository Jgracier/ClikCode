/** A conversation's messages as the conversation tools number them, read from its chats' message indexes
 * (message-index.ts: each message as searchable text -- what it says, then a line per tool call -- with its
 * fingerprint). Offsets into that text are the anchors search hands out.
 *
 * Search looks through every conversation, more than memory holds (on 2026-12-23 one day's conversations were
 * 983 MB of logs; held as parsed logs and as text they filled the MCP server's 3 GB heap and it died mid-call). So it
 * scans (scanConversation): each chat's messages are numbered by their fingerprints alone, and the text of those that
 * are the conversation's own is read in large reads, each message handed on and let go. Reading one conversation
 * (read_conversation, hindsight, recall, its vectors) opens its view (openConversationView): every message's place
 * and size, and no text until a message is asked for -- the largest conversation's text was 373 MB held whole. */

import type { ConversationGroup } from './conversations.js';
import { ConversationLogMissingError } from '../session/store/transcripts.js';
import { newIndexStats, openChatIndex, type ChatIndex, type IndexedMessage, type IndexStats, type MessageDoc, type MessageExtra } from './message-index.js';

export type { IndexedMessage, MessageDoc, MessageExtra } from './message-index.js';

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const wordPatterns = new Map<string, RegExp>();

/** Where `word` (lower-cased) next appears in `text`, ignoring case; -1 when it does not. */
export function indexOfWord(text: string, word: string, from = 0): number {
  let pattern = wordPatterns.get(word);
  if (!pattern) {
    if (wordPatterns.size >= 256) wordPatterns.clear();
    pattern = new RegExp(escapeRegExp(word), 'gi');
    wordPatterns.set(word, pattern);
  }
  pattern.lastIndex = from;
  return pattern.exec(text)?.index ?? -1;
}

/** A conversation whose log is gone has nothing to read; the listing and the audit say so. */
function absentWhenLost(error: unknown): undefined {
  if (error instanceof ConversationLogMissingError) return undefined;
  throw error;
}

const openBranch = (id: string, stats: IndexStats): Promise<ChatIndex | undefined> => openChatIndex(id, stats).catch(absentWhenLost);

/** One message of a conversation as the user numbers it: which chat it is
 * stored in, and where. */
export interface ViewEntry {
  sessionId: string;
  /** Its index in that chat's transcript. */
  index: number;
  /** The message without its text (ConversationView.docs reads that). */
  message: IndexedMessage;
  /** Set on the first message of a branch's own part (a fork that diverged
   * from the main line): the position of the message it follows, -1 when
   * it shares nothing. */
  forkAfter?: number;
}

/** Where a chat's messages go in its conversation's numbering (ConversationView), one message at a time, by
 * fingerprint alone: what a chat shares with one placed before it (the longest common start, the first such
 * chat on a tie) takes that chat's numbers, and the rest is numbered on. Chats are placed newest first. */
class Numbering {
  readonly positions = new Map<string, number[]>();
  /** Messages numbered, and how many of them are the first (newest) chat's. */
  length = 0;
  mainLength = 0;
  private readonly placed: Array<{ fingerprints: readonly string[]; at: readonly number[] }> = [];

  /** The next chat: `place` each of its messages in order -- a new number with, on the first one of a later
   * chat, the number it follows (-1: none), or undefined for one an earlier chat has -- then `done`. */
  chat(sessionId: string): { place(fingerprint: string): { position: number; forkAfter?: number } | undefined; done(): void } {
    const first = this.placed.length === 0;
    const fingerprints: string[] = [];
    const at: number[] = [];
    // The chats placed before whose start this one still is. Any of them numbers what they share alike.
    let sharing = this.placed;
    return {
      place: (fingerprint) => {
        const index = fingerprints.length;
        fingerprints.push(fingerprint);
        if (sharing.length) {
          sharing = sharing.filter((other) => other.fingerprints[index] === fingerprint);
          if (sharing.length) { at.push(sharing[0]!.at[index]!); return undefined; }
          const position = this.length++;
          at.push(position);
          return { position, forkAfter: index ? at[index - 1]! : -1 };
        }
        // Only the first chat starts here (a later one starts with every chat before it sharing), or a chat
        // past where it parted from them: neither is a fork's first message.
        const position = this.length++;
        at.push(position);
        return { position };
      },
      done: () => {
        this.placed.push({ fingerprints, at });
        this.positions.set(sessionId, at);
        if (first) this.mainLength = this.length;
      },
    };
  }
}

/** Each of `chat`'s messages placed in `numbering`: the entries of those that are new to it, by index. */
function place(numbering: Numbering, chat: ChatIndex): Array<{ index: number; position: number; forkAfter?: number }> {
  const numbered = numbering.chat(chat.id);
  const placed: Array<{ index: number; position: number; forkAfter?: number }> = [];
  chat.messages.forEach((message, index) => {
    const at = numbered.place(message.fingerprint);
    if (at) placed.push({ index, ...at });
  });
  numbered.done();
  return placed;
}

/** A conversation's messages merged into one numbering: the newest chat's transcript first (what opening the
 * conversation shows, so its positions are the ones the user sees), then each older branch's messages that the
 * ones before do not share, newest branch first. A branch shares the longest common prefix it has with any branch
 * placed before it. Holds each chat's index open, and no text: `docs` and `details` read it. Close it. */
export class ConversationView {
  constructor(
    readonly entries: readonly ViewEntry[],
    /** How many entries are the newest chat's own transcript. */
    readonly mainLength: number,
    /** Per chat id: the position of each of its messages. */
    readonly positions: ReadonlyMap<string, readonly number[]>,
    private readonly chats: ReadonlyMap<string, ChatIndex>,
  ) {}

  /** A chat of the conversation, open. */
  chat(sessionId: string): ChatIndex | undefined {
    return this.chats.get(sessionId);
  }

  /** The text of the messages at `positions`, each in ascending order of position. */
  async docs(positions: Iterable<number>, visit: (position: number, doc: MessageDoc) => void): Promise<void> {
    await this.runs(positions, (chat, indices, back) => chat.docs(indices, (index, doc) => visit(back.get(index)!, doc)));
  }

  /** What the messages at `positions` said (no tool calls) and their extra (message-index.ts), in ascending order. */
  async details(positions: Iterable<number>, visit: (position: number, content: string, extra: MessageExtra) => void): Promise<void> {
    await this.runs(positions, (chat, indices, back) => chat.details(indices, (index, content, extra) => visit(back.get(index)!, content, extra)));
  }

  /** The text of the message at `position`. */
  async doc(position: number): Promise<MessageDoc> {
    let found: MessageDoc | undefined;
    await this.docs([position], (_, doc) => { found = doc; });
    if (!found) throw new Error(`There is no message ${position} in this conversation.`);
    return found;
  }

  async close(): Promise<void> {
    await Promise.all([...this.chats.values()].map((chat) => chat.close()));
  }

  /** `positions` sorted, in runs of one chat each, read as that chat's indices. */
  private async runs(positions: Iterable<number>, read: (chat: ChatIndex, indices: number[], back: Map<number, number>) => Promise<void>): Promise<void> {
    const sorted = [...new Set(positions)].filter((position) => this.entries[position]).sort((left, right) => left - right);
    for (let start = 0; start < sorted.length;) {
      const sessionId = this.entries[sorted[start]!]!.sessionId;
      const back = new Map<number, number>();
      let end = start;
      for (; end < sorted.length && this.entries[sorted[end]!]!.sessionId === sessionId; end += 1) back.set(this.entries[sorted[end]!]!.index, sorted[end]!);
      await read(this.chats.get(sessionId)!, [...back.keys()], back);
      start = end;
    }
  }
}

/** A conversation's view (ConversationView), each of its chats' indexes brought up to its files. Close it. */
export async function openConversationView(group: Pick<ConversationGroup, 'branches'>, stats: IndexStats = newIndexStats()): Promise<ConversationView> {
  const chats = new Map<string, ChatIndex>();
  try {
    const numbering = new Numbering();
    const entries: ViewEntry[] = [];
    for (const branch of group.branches) {
      // No stored transcript (or its log is gone): placed nowhere.
      const chat = await openBranch(branch.id, stats);
      if (!chat) continue;
      chats.set(branch.id, chat);
      for (const at of place(numbering, chat)) entries[at.position] = { sessionId: branch.id, index: at.index, message: chat.messages[at.index]!, ...(at.forkAfter !== undefined ? { forkAfter: at.forkAfter } : {}) };
    }
    return new ConversationView(entries, numbering.mainLength, numbering.positions, chats);
  } catch (error) {
    await Promise.all([...chats.values()].map((chat) => chat.close()));
    throw error;
  }
}

/** `run` with the conversation's view open, closed after. */
export async function withConversationView<T>(group: Pick<ConversationGroup, 'branches'>, run: (view: ConversationView) => Promise<T>): Promise<T> {
  const view = await openConversationView(group);
  try { return await run(view); } finally { await view.close(); }
}

/** One message of one chat, as searchable text: undefined when the chat or the message is not there. */
export async function chatMessageDoc(sessionId: string, index: number): Promise<MessageDoc | undefined> {
  const chat = await openBranch(sessionId, newIndexStats());
  if (!chat) return undefined;
  try {
    let found: MessageDoc | undefined;
    if (index >= 0 && index < chat.messages.length) await chat.docs([index], (_, doc) => { found = doc; });
    return found;
  } finally { await chat.close(); }
}

/** One message of a conversation as scanConversation hands it out: its place, and its text. */
export interface ScannedMessage extends Omit<ViewEntry, 'message'> { position: number; message: MessageDoc }

/** A conversation's messages in their merged numbering (ConversationView), each chat's read from its index, handed
 * to `visit` and let go: a chat is open at a time, never its text whole, and nothing is kept. For a reader of many
 * conversations (search). Returns how many records of its chats' logs could not be read (damaged, or a line too long
 * to hold: lines.ts), which no visit saw. */
export async function scanConversation(group: Pick<ConversationGroup, 'branches'>, visit: (entry: ScannedMessage) => void, stats: IndexStats = newIndexStats()): Promise<{ skipped: number }> {
  const numbering = new Numbering();
  let skipped = 0;
  for (const branch of group.branches) {
    const chat = await openBranch(branch.id, stats);
    if (!chat) continue;
    try {
      const placed = place(numbering, chat);
      const at = new Map(placed.map((entry) => [entry.index, entry]));
      await chat.docs(placed.map((entry) => entry.index), (index, doc) => {
        const entry = at.get(index)!;
        visit({ sessionId: branch.id, index, position: entry.position, message: doc, ...(entry.forkAfter !== undefined ? { forkAfter: entry.forkAfter } : {}) });
      });
      skipped += chat.skipped;
    } finally { await chat.close(); }
  }
  return { skipped };
}
