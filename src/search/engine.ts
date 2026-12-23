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
 * numbering (corpus.ts conversationView), so a shared message counts once.
 *
 * Given the query as a vector (hybrid.ts), a conversation with no exact
 * phrase also gets its messages nearest in meaning (vectors.ts) as related
 * mentions, after its word matches, best first. They rank with the word
 * matches, below every title and exact-phrase tier: an exact identifier,
 * path or error string always outranks a neighbour in meaning. */

import { conversationGroups, conversationTitle, type ConversationGroup } from './conversations.js';
import { conversationView, indexOfWord, type MessageDoc } from './corpus.js';
import { MIN_SIMILARITY, semanticMatches } from './vectors.js';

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
}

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
  /** In the conversation's merged order (related ones after, best first). All exact when exactCount > 0. */
  mentions: Mention[];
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

/** Where one message mentions the query. Exact occurrences when it has
 * any; otherwise one mention at the first word, when it holds them all. */
function messageMentions(message: MessageDoc, query: ParsedQuery): Array<{ offset: number; length: number; exact: boolean }> {
  const found: Array<{ offset: number; length: number; exact: boolean }> = [];
  const phrase = query.phrase;
  phrase.lastIndex = 0;
  for (let match = phrase.exec(message.text); match; match = phrase.exec(message.text)) {
    found.push({ offset: match.index, length: match[0].length, exact: true });
    if (match[0].length === 0) phrase.lastIndex += 1;
  }
  if (found.length || query.words.length < 2) return found;
  if (!query.words.every((word) => indexOfWord(message.text, word) >= 0)) return found;
  const words = wordsIn(message.text, query);
  return words.count ? [{ offset: words.offset, length: words.length, exact: false }] : found;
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

async function conversationHit(group: ConversationGroup, query: ParsedQuery, now: number, semantic?: SearchOptions['semantic']): Promise<ConversationHit | undefined> {
  const view = await conversationView(group);
  let mentions: Mention[] = [];
  for (const [position, entry] of view.entries.entries()) {
    for (const mention of messageMentions(entry.message, query)) mentions.push({ sessionId: entry.sessionId, messageIndex: entry.index, position, ...mention });
  }
  const exactCount = mentions.filter((mention) => mention.exact).length;
  if (exactCount) mentions = mentions.filter((mention) => mention.exact);
  let related = 0;
  if (!exactCount && semantic) {
    const worded = new Set(mentions.map((mention) => mention.position));
    for (const match of await semanticMatches(group, view, semantic.vector, semantic.embedderId, { limit: RELATED_CAP })) {
      if (worded.has(match.position)) continue;
      const entry = view.entries[match.position]!;
      mentions.push({ sessionId: entry.sessionId, messageIndex: entry.index, position: match.position, offset: match.offset, length: match.length, exact: false, related: match.score });
      related += relatedWeight(match.score);
    }
  }
  const newest = group.newest;
  const named = titleMatch(conversationTitle(newest, Number.POSITIVE_INFINITY), query);
  if (!mentions.length && !named) return undefined;
  // Title, then exact (whole tiers), then weighted mentions.
  const score = (named ? TITLE_TIER[named] : 0) + (exactCount ? 1_000_000 : 0) + (exactCount ? exactCount * 3 : mentions.length - mentions.filter((mention) => mention.related !== undefined).length + related) * recencyBoost(group.updatedAtMs, now);
  return {
    conversationId: group.id, sessionId: newest.id, title: conversationTitle(newest),
    provider: newest.provider ?? null, model: newest.model ?? null,
    ...(newest.nativeHarness ? { harness: newest.nativeHarness } : {}),
    updatedAt: newest.updatedAt, updatedAtMs: group.updatedAtMs, mentions, exactCount, ...(named ? { titleMatch: named } : {}), score,
  };
}

export async function searchConversations(text: string, options: SearchOptions = {}): Promise<SearchResult | undefined> {
  const query = parseQuery(text);
  if (!query) return undefined;
  const now = options.now ?? Date.now();
  const groups = (await conversationGroups()).filter((group) => (options.conversationId === undefined || group.id === options.conversationId)
    && group.id !== options.excludeConversationId
    && !group.branches.some((branch) => branch.id === options.excludeSessionId)
    && (options.sinceMs === undefined || group.updatedAtMs >= options.sinceMs));
  const hits: ConversationHit[] = [];
  // In parallel: each transcript is its own file, and on a warm cache this
  // is a stat per file.
  const unreadable: SearchResult['unreadable'] = [];
  const found = await Promise.all(groups.map((group) => conversationHit(group, query, now, options.semantic).catch((error: Error) => {
    unreadable.push({ conversationId: group.id, title: conversationTitle(group.newest), error: error.message });
    return undefined;
  })));
  for (const hit of found) if (hit) hits.push(hit);
  hits.sort((left, right) => right.score - left.score || right.updatedAtMs - left.updatedAtMs);
  return { query, hits, searched: groups.length, unreadable };
}
