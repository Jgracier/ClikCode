/** Every conversation's saved messages as searchable text.
 *
 * A message's text is what it says and then, for an assistant message, a
 * compact line per tool call it made (its label and the output it kept), so
 * "the command that printed X" is findable too. Offsets into that text are
 * the anchors search hands out.
 *
 * Search looks through every conversation, more than memory holds (on
 * 2026-12-23 one day's conversations were 983 MB of logs; held as parsed
 * logs and as text they filled the MCP server's 3 GB heap and it died
 * mid-call). So it scans (scanConversation): each chat's log is read a line
 * at a time, each message's text is made, handed on and let go, and nothing
 * is kept. Reading one conversation (read_conversation, hindsight) builds its
 * whole view (conversationView), and that is cached, within a budget of
 * characters that covers the views as well as the chats' text.
 *
 * The cache is keyed on the files a transcript is made of (transcriptIdentity:
 * its log and `<id>.json`, or for a chat still in that older format, that
 * file and each parent a fork reference points into). Never a
 * clock: an unchanged file is never read again, and a changed one is never
 * served stale, however soon after it was written. */

import type { TranscriptMessage } from '../session/model.js';
import type { ConversationGroup } from './conversations.js';
import { sessionFilePath } from '../session/store/paths.js';
import { ConversationLogMissingError, eachTranscriptMessage, transcriptIdentity } from '../session/store/transcripts.js';
import { readTurnActivities } from '../turn/turn-activities.js';

export interface MessageDoc {
  role: 'user' | 'assistant';
  /** Content, then one block per tool call. Matched case-insensitively
   * (indexOfWord, the query's `i` pattern), so no lower-cased copy is kept. */
  text: string;
  /** Where the tool calls start in `text` (its length when there are none). */
  contentLength: number;
  /** Identifies this message's text across a conversation's branches, which
   * share history: one mention found in a fork and its parent is one. */
  fingerprint: string;
}

interface SessionDoc {
  id: string;
  messages: MessageDoc[];
}

/** One tool call as a line of text: its label, failed or not, and the
 * output it kept. */
function activityText(event: { kind: string; label: string; id?: string; agent?: boolean; output?: readonly string[] }, outputLines = Number.POSITIVE_INFINITY): string {
  const status = event.kind === 'tool-error' ? ' (failed)' : event.kind === 'tool-start' ? ' (not finished)' : '';
  // A subagent's call carries the handle hindsight(agent=...) opens its own record with.
  const handle = event.agent && event.id ? ` [agent ${event.id}]` : '';
  const output = (event.output ?? []).slice(0, outputLines).map((line) => `    ${line}`);
  return [`  ⏺ ${event.label}${handle}${status}`, ...output].join('\n');
}

function fingerprintOf(role: string, text: string): string {
  // FNV-1a over the text: identity, not security.
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return `${role}:${text.length}:${(hash >>> 0).toString(36)}`;
}

function messageDoc(message: TranscriptMessage): MessageDoc {
  const content = message.content ?? '';
  const calls = message.role === 'assistant' ? readTurnActivities(message.activities, content.length) : [];
  const text = calls.length ? `${content}\n${calls.map((activity) => activityText(activity.event)).join('\n')}` : content;
  return { role: message.role, text, contentLength: content.length, fingerprint: fingerprintOf(message.role, text) };
}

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

interface CacheEntry { key: string; doc: SessionDoc; chars: number }

/** By session file path, so two state directories (tests) never share. In
 * least-recently-used order (a Map keeps insertion order; a hit re-inserts),
 * bounded by the characters it holds: none of the transcripts needs to stay
 * in memory for good. */
const cache = new Map<string, CacheEntry>();
let cacheChars = 32 * 1024 * 1024;
let cachedChars = 0;

function uncache(path: string): void {
  const entry = cache.get(path);
  if (!entry) return;
  cache.delete(path);
  cachedChars -= entry.chars;
}

function remember(path: string, entry: CacheEntry): void {
  uncache(path);
  cache.set(path, entry);
  cachedChars += entry.chars;
  // The newest entry stays even alone over the budget: it is being searched now.
  for (const [oldest] of cache) {
    if (cachedChars <= cacheChars || oldest === path) break;
    uncache(oldest);
  }
}

const STATS = { builds: 0 };

/** How many transcripts were read and indexed since the process started. */
export function corpusBuilds(): number {
  return STATS.builds;
}

export function resetCorpusCache(): void {
  cache.clear();
  cachedChars = 0;
  views.clear();
  viewChars = 0;
}

/** For tests: how many transcripts and views are held, and the transcripts' characters; and the budget. */
export function corpusCacheSize(): { docs: number; chars: number; views: number } {
  return { docs: cache.size, chars: cachedChars, views: views.size };
}
export function setCorpusCacheCharsForTests(chars: number): void { cacheChars = chars; }

/** A conversation whose log is gone has nothing to search; the listing and the audit say so. */
function absentWhenLost(error: unknown): undefined {
  if (error instanceof ConversationLogMissingError) return undefined;
  throw error;
}

/** One session's searchable messages, read only when its files changed. */
export async function sessionDoc(id: string): Promise<SessionDoc | undefined> {
  const path = sessionFilePath(id);
  const cached = cache.get(path);
  // Taken before the read: a write landing during it changes the identity,
  // so the next query reads again rather than keeping a stale copy.
  const key = await transcriptIdentity(id);
  if (cached && key !== undefined && key === cached.key) {
    remember(path, cached);
    return cached.doc;
  }
  if (key === undefined) {
    uncache(path);
    return undefined;
  }
  // Each message's text is made as it is read: the parsed log is not kept beside it.
  const messages: MessageDoc[] = [];
  const read = await eachTranscriptMessage(id, (message) => { messages.push(messageDoc(message)); }).then(() => true, absentWhenLost);
  if (!read) {
    uncache(path);
    return undefined;
  }
  STATS.builds += 1;
  const doc: SessionDoc = { id, messages };
  remember(path, { key, doc, chars: docChars(doc) });
  return doc;
}

const docChars = (doc: SessionDoc): number => doc.messages.reduce((sum, message) => sum + message.text.length, 0);

/** One message of a conversation as the user numbers it: which chat it is
 * stored in, and where. */
interface ViewEntry {
  sessionId: string;
  /** Its index in that chat's transcript. */
  index: number;
  message: MessageDoc;
  /** Set on the first message of a branch's own part (a fork that diverged
   * from the main line): the position of the message it follows, -1 when
   * it shares nothing. */
  forkAfter?: number;
}

/** A conversation's messages merged into one numbering: the newest chat's
 * transcript first (what opening the conversation shows, so its positions
 * are the ones the user sees), then each older branch's messages that the
 * ones before do not share, newest branch first. A branch shares the
 * longest common prefix it has with any branch placed before it. */
export interface ConversationView {
  entries: ViewEntry[];
  /** How many entries are the newest chat's own transcript. */
  mainLength: number;
  /** Per chat id: the position of each of its messages. */
  positions: Map<string, number[]>;
}

/** Where a chat's messages go in its conversation's numbering (ConversationView), one message at a time, by
 * fingerprint alone: what a chat shares with one placed before it (the longest common start, the first such
 * chat on a tie) takes that chat's numbers, and the rest is numbered on. Chats are placed newest first.
 * Holding fingerprints only, it numbers a conversation that is read a message at a time (scanConversation)
 * exactly as one held whole (conversationView). */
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

function buildView(branches: ReadonlyArray<{ id: string; doc: SessionDoc | undefined }>): ConversationView {
  const entries: ViewEntry[] = [];
  const numbering = new Numbering();
  for (const { id, doc } of branches) {
    if (!doc) continue;
    const chat = numbering.chat(id);
    doc.messages.forEach((message, index) => {
      const placed = chat.place(message.fingerprint);
      if (placed) entries.push({ sessionId: id, index, message, ...(placed.forkAfter !== undefined ? { forkAfter: placed.forkAfter } : {}) });
    });
    chat.done();
  }
  return { entries, mainLength: numbering.mainLength, positions: numbering.positions };
}

interface ViewCacheEntry { ids: string; docs: Array<SessionDoc | undefined>; view: ConversationView; chars: number }

/** By the conversation's file path (so two state directories never share),
 * valid while its chats are the same and every one's doc is the very object
 * it was built from: sessionDoc returns the cached one while files are
 * unchanged. Least recently used first, and bounded by the characters its
 * views hold, like the transcripts: a view holds its chats' text, so views
 * kept by count alone held text far past that budget. */
const views = new Map<string, ViewCacheEntry>();
let viewChars = 0;

function forgetView(key: string): void {
  const entry = views.get(key);
  if (!entry) return;
  views.delete(key);
  viewChars -= entry.chars;
}

function rememberView(key: string, entry: ViewCacheEntry): void {
  forgetView(key);
  views.set(key, entry);
  viewChars += entry.chars;
  // The newest stays even alone over the budget: it is being read now.
  for (const [oldest] of views) {
    if (viewChars <= cacheChars || oldest === key) break;
    forgetView(oldest);
  }
}

/** A conversation's merged messages (see ConversationView), rebuilt only
 * when one of its chats changed. */
export async function conversationView(group: Pick<ConversationGroup, 'id' | 'branches'>): Promise<ConversationView> {
  const docs = await Promise.all(group.branches.map((branch) => sessionDoc(branch.id)));
  const key = sessionFilePath(group.id);
  const ids = group.branches.map((branch) => branch.id).join(',');
  const cached = views.get(key);
  if (cached?.ids === ids && cached.docs.every((doc, index) => doc === docs[index])) {
    rememberView(key, cached);
    return cached.view;
  }
  const view = buildView(group.branches.map((branch, index) => ({ id: branch.id, doc: docs[index] })));
  rememberView(key, { ids, docs, view, chars: docs.reduce((sum, doc) => sum + (doc ? docChars(doc) : 0), 0) });
  return view;
}

/** One message of a conversation as scanConversation hands it out: a ViewEntry with its number. */
export interface ScannedMessage extends ViewEntry { position: number }

/** A conversation's messages in their merged numbering (ConversationView), each read from its chat's file,
 * handed to `visit` and let go: one message's text is held at a time, never a chat's, and nothing is cached.
 * For a reader of many conversations (search). Returns how many records of its chats' logs could not be read
 * (damaged, or a line too long to hold: lines.ts), which no visit saw. */
export async function scanConversation(group: Pick<ConversationGroup, 'branches'>, visit: (entry: ScannedMessage) => void): Promise<{ skipped: number }> {
  const numbering = new Numbering();
  let skipped = 0;
  for (const branch of group.branches) {
    const chat = numbering.chat(branch.id);
    const read = await eachTranscriptMessage(branch.id, (message, index) => {
      const doc = messageDoc(message);
      const placed = chat.place(doc.fingerprint);
      if (placed) visit({ sessionId: branch.id, index, position: placed.position, message: doc, ...(placed.forkAfter !== undefined ? { forkAfter: placed.forkAfter } : {}) });
    }).catch(absentWhenLost);
    // No stored transcript (or its log is gone): placed nowhere, as conversationView leaves out a chat with no doc.
    if (!read) continue;
    skipped += read.skipped;
    chat.done();
  }
  return { skipped };
}
