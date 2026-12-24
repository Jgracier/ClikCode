/** Conversation search: which conversations mention something, how often,
 * and exactly where.
 *
 * Ranking, in order of what decides:
 *   1. Its title is the query (case-insensitive), then a title holding every
 *      word: a conversation named for something outranks any that mention it.
 *   2. A conversation with the exact phrase (case-insensitive) is above one
 *      that only has every word somewhere in a message.
 *   3. Mentions, weighted by how recent the conversation is: the same count
 *      in this week's chat outranks last month's.
 *
 * A conversation's mentions are its exact occurrences of the phrase when it
 * has any; only when it has none, each message holding every word. So the
 * count, the snippets and the /search walk are all of one kind. A
 * conversation's branches share history; it is searched as one merged
 * numbering (corpus.ts ConversationView), so a shared message counts once.
 *
 * Given the query as a vector (hybrid.ts), a conversation with no exact
 * phrase also gets its messages nearest in meaning (vectors.ts) as related
 * mentions, after its word matches, best first. They rank with the word
 * matches, below every title and exact-phrase tier: an exact identifier,
 * path or error string always outranks a neighbour in meaning.
 *
 * Conversations are searched one after another, each chat's text read from
 * its message index (message-index.ts) in large reads (corpus.ts
 * scanConversation): what a search holds is a read's worth of text and what
 * it found, never the conversations it looked through. What a result shows of
 * a mention (its snippet) is taken as its message is read. Each search is
 * logged (`search`): its time, and what it read and wrote. */

import { conversationGroups, conversationTitle, type ConversationGroup } from './conversations.js';
import { indexOfWord, scanConversation, type MessageDoc, type ScannedMessage } from './corpus.js';
import { newIndexStats, type IndexStats } from './message-index.js';
import { snippet } from './format.js';
import { lifecycle } from '../runtime/lifecycle-log.js';
import { redactForLog } from '../runtime/redact.js';
import { chunkScores, MIN_SIMILARITY, relatedFloor, type ChunkScore } from './vectors.js';

export interface Mention {
  /** The chat (branch) the message is stored in, and where in it: what the
   * terminal opens. */
  sessionId: string;
  messageIndex: number;
  /** Where it is in the conversation's merged numbering: what agents see. */
  position: number;
  /** Into the message's searchable text (content, then its tool calls). */
  offset: number;
  length: number;
  exact: boolean;
  /** Found by meaning, not words: the cosine similarity (vectors.ts). */
  related?: number;
  /** What a result shows of it (format.ts snippet), masked: on the first mention in each of a conversation's
   * first MAX_SNIPPETS messages of each kind (phrase, all words, related). */
  snippet?: string;
}

/** Messages a result can show a snippet of, per conversation: 3 per hit in a list, 20 within one (tools.ts). */
export const MAX_SNIPPETS = 20;

/** Mentions a hit lists, per conversation: every one is counted (mentionTotal), the first this many are listed,
 * and the first of each of the first MAX_SNIPPETS messages. A query as common as "e" occurs hundreds of
 * millions of times in the conversations; listed whole, those alone filled the heap. */
export const MAX_MENTIONS = 1000;

export interface ConversationHit {
  conversationId: string;
  /** The newest branch: what opening the conversation opens. */
  sessionId: string;
  title: string;
  provider: string | null;
  model: string | null;
  harness?: string;
  updatedAt: string;
  updatedAtMs: number;
  /** In the conversation's merged order (related ones after, best first), as many as MAX_MENTIONS lists. All
   * exact when exactCount > 0. */
  mentions: Mention[];
  /** Every mention, listed or not: its phrase matches when it has any, else its messages with every word; then
   * its related messages. And the messages they are in. */
  mentionTotal: number;
  messageTotal: number;
  exactCount: number;
  /** The title is the query, or holds every word of it. */
  titleMatch?: 'exact' | 'words';
  score: number;
}

export interface ParsedQuery {
  text: string;
  words: string[];
  /** The phrase, as a case-insensitive pattern: the words in order with
   * any whitespace, hyphens or underscores between them ("self-improvement"
   * is the phrase "self improvement"). */
  phrase: RegExp;
}

interface SearchOptions {
  /** Only conversations active at or after this time (ms). */
  sinceMs?: number;
  /** Only this conversation (its id). */
  conversationId?: string;
  /** Left out entirely: the conversation an agent is asking from. */
  excludeConversationId?: string;
  excludeSessionId?: string;
  now?: number;
  /** The query as a vector: adds related mentions (see the top). */
  semantic?: { vector: Float32Array; embedderId: string };
}

export interface SearchResult {
  query: ParsedQuery;
  hits: ConversationHit[];
  /** Conversations looked through. */
  searched: number;
  /** Conversations that could not be read: left out of the hits and named, so one bad
   * history neither hides from the caller nor fails the search of every other. */
  unreadable: Array<{ conversationId: string; title: string; error: string }>;
  /** Conversations searched without some records of their logs, which could not be read (damaged, or a line
   * too long to hold: lines.ts): named, with how many, so a mention that may be in them is not silently missing. */
  partial: Array<{ conversationId: string; title: string; skipped: number }>;
}

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function parseQuery(text: string): ParsedQuery | undefined {
  const cleaned = text.trim().replace(/^["']|["']$/g, '').trim();
  const words = [...new Set(cleaned.toLowerCase().split(/\s+/).filter(Boolean))];
  if (!words.length) return undefined;
  const ordered = cleaned.toLowerCase().split(/\s+/).filter(Boolean);
  return { text: cleaned, words, phrase: new RegExp(ordered.map(escapeRegExp).join('[\\s_-]+'), 'gi') };
}

/** `7d`, `12h`, `30m`, `2w`, or a date. Undefined when it is neither. */
export function parseSince(value: string | undefined, now = Date.now()): number | undefined {
  if (!value?.trim()) return undefined;
  const relative = /^(\d+(?:\.\d+)?)\s*(m|min|h|hr|d|day|days|w|wk|weeks?)$/i.exec(value.trim());
  if (relative) {
    const unit = relative[2]!.toLowerCase()[0];
    const ms = unit === 'm' ? 60_000 : unit === 'h' ? 3_600_000 : unit === 'd' ? 86_400_000 : 7 * 86_400_000;
    return now - Number(relative[1]) * ms;
  }
  const at = Date.parse(value);
  return Number.isNaN(at) ? undefined : at;
}

/** Up to 2.5x for a conversation from today, halving weekly toward 1x. */
export function recencyBoost(updatedAtMs: number, now: number): number {
  if (!Number.isFinite(updatedAtMs)) return 1;
  const days = Math.max(0, now - updatedAtMs) / 86_400_000;
  return 1 + 1.5 * 0.5 ** (days / 7);
}

/** Where one message mentions the query: exact occurrences when it has
 * any; otherwise one mention at the first word, when it holds them all.
 * Every one is counted, and the first `keep` of its kind are returned. */
function messageMentions(message: MessageDoc, query: ParsedQuery, keep: { exact: number; worded: number }): { count: number; exact: boolean; kept: Array<{ offset: number; length: number; exact: boolean }> } {
  const kept: Array<{ offset: number; length: number; exact: boolean }> = [];
  let count = 0;
  const phrase = query.phrase;
  const text = message.text;
  phrase.lastIndex = 0;
  let match: RegExpExecArray | null = null;
  while (count < keep.exact && (match = phrase.exec(text))) {
    kept.push({ offset: match.index, length: match[0].length, exact: true });
    count += 1;
  }
  // The rest are counted, not placed: matched whole by the engine, with no match object each. A query as common as "e"
  // occurs some 25 million times in a search: placed one by one, counting them was most of its time.
  if (count === keep.exact) count += text.slice(match ? phrase.lastIndex : 0).match(phrase)?.length ?? 0;
  if (count || query.words.length < 2) return { count, exact: count > 0, kept };
  if (!query.words.every((word) => indexOfWord(message.text, word) >= 0)) return { count, exact: false, kept };
  const words = wordsIn(message.text, query);
  if (!words.count) return { count, exact: false, kept };
  return { count: 1, exact: false, kept: keep.worded > 0 ? [{ offset: words.offset, length: words.length, exact: false }] : [] };
}

/** Words in nearly every message: a partial match does not count them. */
const COMMON_WORDS = new Set(['the', 'and', 'for', 'are', 'was', 'were', 'with', 'that', 'this', 'from', 'have', 'has', 'had', 'not', 'but', 'you', 'our', 'can', 'how', 'why', 'what', 'when', 'where', 'which', 'who', 'does', 'did', 'any', 'all', 'into', 'its', 'they', 'them', 'then', 'there', 'been', 'will', 'would', 'should', 'could']);
/** The words a partial match counts: "is", "it", "the" are in every message, so a query with other words counts only those. */
const countedWords = (query: ParsedQuery): string[] => { const kept = query.words.filter((word) => word.length >= 3 && !COMMON_WORDS.has(word)); return kept.length ? kept : query.words; };

/** How many of the query's counted words `text` holds, and where the first of them sits. */
export function wordsIn(text: string, query: ParsedQuery): { count: number; offset: number; length: number } {
  let count = 0;
  let offset = -1;
  let length = 0;
  for (const word of countedWords(query)) {
    const at = indexOfWord(text, word);
    if (at < 0) continue;
    count += 1;
    if (offset < 0 || at < offset) { offset = at; length = word.length; }
  }
  return { count, offset, length };
}

/** Every counted word of a query. */
export const allWords = (query: ParsedQuery): number => countedWords(query).length;
export const partialWordFloor = (query: ParsedQuery): number => { const all = allWords(query); return all <= 2 ? all : Math.ceil(all / 2); };

/** How a title matches: it is the query, or it holds every word. */
export function titleMatch(title: string, query: ParsedQuery): ConversationHit['titleMatch'] {
  const lower = title.trim().replace(/\s+/g, ' ').toLowerCase();
  if (!lower) return undefined;
  if (new RegExp(`^${query.phrase.source}$`).test(lower)) return 'exact';
  return query.words.every((word) => lower.includes(word)) ? 'words' : undefined;
}

const TITLE_TIER = { exact: 3_000_000, words: 2_000_000 } as const;

/** What a related mention adds to a conversation's score: 1 at the threshold, up to 5 for the same meaning. */
const relatedWeight = (similarity: number): number => 1 + 4 * Math.max(0, (similarity - MIN_SIMILARITY) / (1 - MIN_SIMILARITY));
const RELATED_CAP = 5;

/** A conversation's messages nearest the query in meaning, kept as it is read: every message's best score
 * (what the floor is worked out from), and the RELATED_CAP best with their text, for a snippet of those shown
 * (mention). A message's text in several places (branches share history) counts at the first, as
 * semanticMatches does. */
class Nearest {
  readonly scores: number[] = [];
  /** Best first. */
  readonly best: Array<{ entry: ScannedMessage; chunk: ChunkScore }> = [];
  private readonly seen = new Set<string>();

  constructor(private readonly chunks: ReadonlyMap<string, ChunkScore>) {}

  consider(entry: ScannedMessage): void {
    const fingerprint = entry.message.fingerprint;
    if (this.seen.has(fingerprint)) return;
    this.seen.add(fingerprint);
    const chunk = this.chunks.get(fingerprint);
    if (!chunk) return;
    this.scores.push(chunk.score);
    if (this.best.length >= RELATED_CAP && chunk.score <= this.best.at(-1)!.chunk.score) return;
    const at = this.best.findIndex((other) => other.chunk.score < chunk.score);
    this.best.splice(at < 0 ? this.best.length : at, 0, { entry, chunk });
    if (this.best.length > RELATED_CAP) this.best.pop();
  }

  /** One of the best as a related mention, with its snippet. */
  static mention({ entry, chunk }: { entry: ScannedMessage; chunk: ChunkScore }): Mention & { related: number } {
    return {
      sessionId: entry.sessionId, messageIndex: entry.index, position: entry.position, offset: chunk.offset, length: chunk.length,
      exact: false, related: chunk.score, snippet: snippet(entry.message, chunk),
    };
  }
}

/** The conversation's hit (undefined: it does not mention the query), and how many records of its logs could not be read. */
async function conversationHit(group: ConversationGroup, query: ParsedQuery, now: number, stats: IndexStats, vectorBytes: { read: number }, semantic?: SearchOptions['semantic']): Promise<{ hit: ConversationHit | undefined; skipped: number }> {
  const chunks = semantic ? await chunkScores(group.id, semantic.vector, semantic.embedderId, vectorBytes) : undefined;
  const nearest = chunks ? new Nearest(chunks) : undefined;
  // Phrase matches and all-words matches, each counted and listed apart: a message holds one kind or the
  // other, and the hit is the phrase matches when there are any.
  const exact = { listed: [] as Mention[], count: 0, messages: 0 };
  const worded = { listed: [] as Mention[], count: 0, messages: 0 };
  // Every message with all the words, listed or not: a related mention is never one of them.
  const wordedAt = new Set<number>();
  // Each kind lists its first MAX_MENTIONS, and the first mention in each of its first MAX_SNIPPETS messages.
  const room = (kind: typeof exact): number => Math.max(MAX_MENTIONS - kind.listed.length, kind.messages < MAX_SNIPPETS ? 1 : 0);
  const { skipped } = await scanConversation(group, (entry) => {
    const found = messageMentions(entry.message, query, { exact: room(exact), worded: room(worded) });
    if (found.count) {
      const kind = found.exact ? exact : worded;
      for (const [index, mention] of found.kept.entries()) {
        kind.listed.push({
          sessionId: entry.sessionId, messageIndex: entry.index, position: entry.position, ...mention,
          ...(index === 0 && kind.messages < MAX_SNIPPETS ? { snippet: snippet(entry.message, mention) } : {}),
        });
      }
      kind.count += found.count;
      kind.messages += 1;
      if (!found.exact) wordedAt.add(entry.position);
    }
    nearest?.consider(entry);
  }, stats);
  const exactCount = exact.count;
  const counted = exactCount ? exact : worded;
  const mentions = counted.listed;
  let related = 0;
  let relatedCount = 0;
  if (!exactCount && nearest) {
    const floor = relatedFloor(nearest.scores);
    for (const best of nearest.best) {
      if (best.chunk.score < floor || wordedAt.has(best.entry.position)) continue;
      mentions.push(Nearest.mention(best));
      related += relatedWeight(best.chunk.score);
      relatedCount += 1;
    }
  }
  const newest = group.newest;
  const named = titleMatch(conversationTitle(newest, Number.POSITIVE_INFINITY), query);
  if (!mentions.length && !named) return { hit: undefined, skipped };
  // Title, then exact (whole tiers), then weighted mentions.
  const score = (named ? TITLE_TIER[named] : 0) + (exactCount ? 1_000_000 : 0) + (exactCount ? exactCount * 3 : worded.count + related) * recencyBoost(group.updatedAtMs, now);
  return {
    hit: {
      conversationId: group.id, sessionId: newest.id, title: conversationTitle(newest),
      provider: newest.provider ?? null, model: newest.model ?? null,
      ...(newest.nativeHarness ? { harness: newest.nativeHarness } : {}),
      updatedAt: newest.updatedAt, updatedAtMs: group.updatedAtMs,
      mentions, mentionTotal: counted.count + relatedCount, messageTotal: counted.messages + relatedCount, exactCount,
      ...(named ? { titleMatch: named } : {}), score,
    },
    skipped,
  };
}

const mb = (bytes: number): number => Math.round(bytes / 1e5) / 10;

export async function searchConversations(text: string, options: SearchOptions = {}): Promise<SearchResult | undefined> {
  const query = parseQuery(text);
  if (!query) return undefined;
  const started = Date.now();
  const stats = newIndexStats();
  const vectorBytes = { read: 0 };
  const now = options.now ?? Date.now();
  const groups = (await conversationGroups()).filter((group) => (options.conversationId === undefined || group.id === options.conversationId)
    && group.id !== options.excludeConversationId
    && !group.branches.some((branch) => branch.id === options.excludeSessionId)
    && (options.sinceMs === undefined || group.updatedAtMs >= options.sinceMs));
  const hits: ConversationHit[] = [];
  const unreadable: SearchResult['unreadable'] = [];
  const partial: SearchResult['partial'] = [];
  // One after another, not all at once: run together, every conversation was in memory at the same time.
  for (const group of groups) {
    const title = conversationTitle(group.newest);
    try {
      const { hit, skipped } = await conversationHit(group, query, now, stats, vectorBytes, options.semantic);
      if (hit) hits.push(hit);
      if (skipped) partial.push({ conversationId: group.id, title, skipped });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      const errno = error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
      unreadable.push({ conversationId: group.id, title, error: reason });
      // Named in the answer; logged too, or what made a conversation unsearchable is seen only by the agent that asked.
      lifecycle('search.unreadable', { conversation: group.id, ...(errno ? { errno } : {}), message: redactForLog(reason).slice(0, 200) });
    }
  }
  hits.sort((left, right) => right.score - left.score || right.updatedAtMs - left.updatedAtMs);
  // What it took, never what was asked: a query can hold anything.
  lifecycle('search', {
    ms: Date.now() - started, words: query.words.length, searched: groups.length, hits: hits.length, unreadable: unreadable.length,
    ...(options.semantic ? { semantic: true, vectorMB: mb(vectorBytes.read) } : {}), readMB: mb(stats.textBytes), logMB: mb(stats.logBytes), appended: stats.appended, written: stats.written,
  });
  return { query, hits, searched: groups.length, unreadable, partial };
}
