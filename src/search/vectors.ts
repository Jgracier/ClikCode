/** Per-conversation vectors for semantic search: one file beside the
 * conversation's other files, `sessions/<conversation id>/vectors.jsonl`.
 * No database, no server: a search reads the file and compares every vector
 * (brute force; a long conversation is a few thousand).
 *
 * A message (corpus.ts MessageDoc: its words, then a line per tool call) is
 * cut into chunks (chunkMessage). Each chunk is keyed by the message's
 * fingerprint and where the chunk starts, so a record stays right however
 * the conversation is numbered later: an edited or compacted message has a
 * new fingerprint and is embedded again, a branch that shares history shares
 * its records, and a record whose fingerprint no message has any more is
 * ignored. Indexing only embeds keys the file does not have, appends them in
 * small batches, and one process at a time does it per conversation.
 *
 * The first line names the embedder; a file from another is started over.
 * Each record keeps what a later reader filters by: conversation, chat,
 * message number, when, workspace, harness, provider and model. No text is
 * stored: the transcript is the text. Vectors are int8 with a scale. A
 * `done` line names messages whose every chunk is in the file, so a later
 * pass does not read and cut them up again to find nothing missing.
 *
 * Read (search, indexing) through vector-index.ts: the file made into
 * vectors.bin, its records as bytes, each line parsed once. */

import { appendFile, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tryLease } from '../session/store/locks.js';
import type { ConversationGroup } from './conversations.js';
import { withConversationView, type ConversationView, type MessageDoc } from './corpus.js';
import type { Embedder } from './embedder.js';
import { CHUNKING, readVectorIndex, vectorFilePath, type DoneLine, type VectorHeader, type VectorIndex } from './vector-index.js';
import { fallback, swallowed } from '../runtime/lifecycle-log.js';

export { vectorFilePath } from './vector-index.js';

export const CHUNK_CHARS = 1000;
export const CHUNK_OVERLAP = 150;
/** Of a tool call's output, what is embedded: the label says what it was, and the rest is lexical search's. */
const TOOL_OUTPUT_CHARS = 360;
/** Less than this many letters or digits says too little to place ("ok", "go on"). */
const MIN_SIGNAL = 12;
/** Chunks per append: one small write per embedding request. */
const WRITE_BATCH = 16;

export interface Chunk {
  /** Into the message's searchable text: where a hit points. */
  offset: number;
  length: number;
  /** What is embedded. */
  text: string;
}

const LETTER_OR_DIGIT = /[\p{L}\p{N}]/gu;

/** Whether `text` has MIN_SIGNAL letters or digits; looks no further than the one that makes it. */
function saysEnough(text: string): boolean {
  LETTER_OR_DIGIT.lastIndex = 0;
  for (let found = 0; LETTER_OR_DIGIT.exec(text);) if (++found >= MIN_SIGNAL) return true;
  return false;
}

/** Windows of at most `size`, overlapping by `overlap`, ended at a space where one is near. What it makes is
 * vector-index.ts CHUNKING: changed, that is raised. */
function windows(text: string, base: number, size: number, overlap: number): Chunk[] {
  const out: Chunk[] = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(text.length, start + size);
    if (end < text.length) {
      const space = text.lastIndexOf(' ', end);
      if (space > start + size * 0.6) end = space;
    }
    out.push({ offset: base + start, length: end - start, text: text.slice(start, end) });
    if (end >= text.length) break;
    start = Math.max(start + 1, end - overlap);
  }
  return out;
}

/** A message as the chunks it is embedded in: its words in overlapping
 * windows, then its tool calls (label and the start of the output), several
 * to a chunk. */
export function chunkMessage(message: Pick<MessageDoc, 'text' | 'contentLength'>): Chunk[] {
  const content = message.text.slice(0, message.contentLength);
  const chunks = windows(content, 0, CHUNK_CHARS, CHUNK_OVERLAP);
  const calls = message.text.slice(message.contentLength);
  // Each call starts "\n  ⏺ " (corpus.ts activityText).
  const starts: number[] = [];
  for (let at = calls.indexOf('  ⏺ '); at >= 0; at = calls.indexOf('\n  ⏺ ', at + 1)) starts.push(calls[at] === '\n' ? at + 1 : at);
  let group: Chunk | undefined;
  for (const [index, start] of starts.entries()) {
    const end = starts[index + 1] ?? calls.length;
    const block = calls.slice(start, end).trimEnd();
    const lineEnd = block.indexOf('\n');
    const piece = lineEnd < 0 ? block : block.slice(0, Math.min(block.length, lineEnd + TOOL_OUTPUT_CHARS));
    const offset = message.contentLength + start;
    if (group && group.text.length + 1 + piece.length <= CHUNK_CHARS) {
      group.text += `\n${piece}`;
      group.length = offset + block.length - group.offset;
    } else {
      if (group) chunks.push(group);
      group = { offset, length: block.length, text: piece.slice(0, CHUNK_CHARS) };
    }
  }
  if (group) chunks.push(group);
  return chunks.filter((chunk) => saysEnough(chunk.text));
}

/** One stored chunk. */
export interface VectorRecord {
  /** The message's fingerprint (corpus.ts) and where in its text the chunk is. */
  fingerprint: string;
  offset: number;
  length: number;
  conversation: string;
  /** The chat it was read from, and its index there. */
  session: string;
  index: number;
  /** Its number in the conversation when indexed (the merged numbering agents see). */
  message: number;
  role: 'user' | 'assistant';
  /** No later than this: when it was indexed, or for older messages the conversation's last activity. */
  at: string;
  workspace?: string;
  harness?: string;
  provider?: string;
  model?: string;
  /** int8, base64, times scale. */
  scale: number;
  vector: string;
}

export function quantize(vector: Float32Array): { scale: number; vector: string } {
  let max = 0;
  for (const value of vector) max = Math.max(max, Math.abs(value));
  const scale = max / 127 || 1;
  const bytes = Int8Array.from(vector, (value) => Math.round(value / scale));
  return { scale, vector: Buffer.from(bytes.buffer).toString('base64') };
}

/** What indexing did: chunks embedded now, and whether any are left. */
export interface IndexResult { embedded: number; pending: number; skipped?: 'busy' | 'failed' }

/** What the conversation's vectors lack: its messages with chunks not in `have`, newest first -- each message's last
 * place in the conversation (its text in several places is embedded once) and the missing chunks' offsets -- and
 * those with every chunk there that no `done` line names yet. A message named done is not read: once a conversation
 * is embedded, a pass reads only what came since. Each message's text is read once and let go. */
async function missingChunks(view: ConversationView, have: VectorIndex | undefined): Promise<{ messages: Array<{ position: number; offsets: Set<number> }>; chunks: number; complete: string[] }> {
  const seen = new Set<string>();
  const latest: number[] = [];
  for (let position = view.entries.length - 1; position >= 0; position -= 1) {
    const fingerprint = view.entries[position]!.message.fingerprint;
    if (seen.has(fingerprint)) continue;
    seen.add(fingerprint);
    if (!have?.done(fingerprint)) latest.push(position);
  }
  const lacking = new Map<number, Set<number>>();
  const complete: string[] = [];
  let chunks = 0;
  await view.docs(latest, (position, message) => {
    const offsets = new Set(chunkMessage(message).filter((chunk) => !have?.has(message.fingerprint, chunk.offset)).map((chunk) => chunk.offset));
    if (!offsets.size) { complete.push(message.fingerprint); return; }
    lacking.set(position, offsets);
    chunks += offsets.size;
  });
  return { messages: latest.filter((position) => lacking.has(position)).map((position) => ({ position, offsets: lacking.get(position)! })), chunks, complete };
}

const doneLine = (fingerprints: readonly string[]): string => JSON.stringify({ done: fingerprints, chunking: CHUNKING } satisfies DoneLine);

/** Embed what this conversation's file lacks, newest messages first, until
 * `deadline` (ms since epoch). Never re-embeds a key the file has. */
export async function indexConversation(group: ConversationGroup, embedder: Embedder, options: { deadline?: number; now?: number } = {}): Promise<IndexResult> {
  return withConversationView(group, async (view) => {
    const file = vectorFilePath(group.id);
    const ours = (index: VectorIndex | undefined): VectorIndex | undefined => index?.embedder === embedder.id ? index : undefined;
    const before = ours(await readVectorIndex(group.id));
    const lacking = await missingChunks(view, before);
    if (before && !lacking.chunks && !lacking.complete.length) return { embedded: 0, pending: 0 };
    await mkdir(join(file, '..'), { recursive: true });
    const lease = await tryLease(`${file}.lock`);
    if (!lease) return { embedded: 0, pending: lacking.chunks, skipped: 'busy' };
    try {
      let have = await readVectorIndex(group.id);
      if (have?.embedder !== embedder.id) {
        await writeFile(file, `${JSON.stringify({ embedder: embedder.id, dims: embedder.dims } satisfies VectorHeader)}\n`);
        have = undefined;
      }
      // Another process may have embedded some since: what is missing is worked out again from what the file holds now.
      const todo = before && have && have.consumed === before.consumed ? lacking : await missingChunks(view, have);
      // Messages found with every chunk there, and those whose last missing chunk is appended: named done with the next append.
      let done = todo.complete;
      const remaining = new Map(todo.messages.map(({ position, offsets }) => [position, offsets.size]));
      const sessions = new Map(group.branches.map((branch) => [branch.id, branch]));
      const at = new Date(Math.min(options.now ?? Date.now(), Number.isFinite(group.updatedAtMs) ? group.updatedAtMs : Number.POSITIVE_INFINITY)).toISOString();
      let embedded = 0;
      const append = async (lines: string[]): Promise<boolean> => {
        if (done.length) lines.push(doneLine(done));
        if (!lines.length) return true;
        if (!(await lease.held())) return false;
        await appendFile(file, `${lines.join('\n')}\n`);
        done = [];
        return true;
      };
      // A few messages at a time, newest first: their text read again, their missing chunks embedded and appended.
      for (let next = 0; next < todo.messages.length;) {
        if (options.deadline !== undefined && Date.now() > options.deadline) break;
        const picked: typeof todo.messages = [];
        for (let count = 0; next < todo.messages.length && (!picked.length || count + todo.messages[next]!.offsets.size <= WRITE_BATCH); next += 1) {
          picked.push(todo.messages[next]!);
          count += todo.messages[next]!.offsets.size;
        }
        const docs = new Map<number, MessageDoc>();
        await view.docs(picked.map((item) => item.position), (position, doc) => docs.set(position, doc));
        const items = picked.flatMap(({ position, offsets }) => chunkMessage(docs.get(position)!).filter((chunk) => offsets.has(chunk.offset)).map((chunk) => ({ position, chunk, message: docs.get(position)! })));
        for (let start = 0; start < items.length; start += WRITE_BATCH) {
          if (options.deadline !== undefined && Date.now() > options.deadline) break;
          const batch = items.slice(start, start + WRITE_BATCH);
          let vectors: Float32Array[];
          try { vectors = await embedder.embed(batch.map((item) => item.chunk.text), 'passage'); }
          catch (error) {
            swallowed('search/vectors', error);
            await append([]);
            return { embedded, pending: todo.chunks - embedded, skipped: 'failed' };
          }
          const lines = batch.map((item, index) => {
            const entry = view.entries[item.position]!;
            const chat = sessions.get(entry.sessionId) ?? group.newest;
            const record: VectorRecord = {
              fingerprint: item.message.fingerprint, offset: item.chunk.offset, length: item.chunk.length,
              conversation: group.id, session: entry.sessionId, index: entry.index, message: item.position, role: item.message.role, at,
              ...(chat.workspace ? { workspace: chat.workspace } : {}),
              ...(chat.nativeHarness ? { harness: chat.nativeHarness } : {}),
              ...(chat.provider ? { provider: chat.provider } : {}),
              ...(chat.model ? { model: chat.model } : {}),
              ...quantize(vectors[index]!),
            };
            return JSON.stringify(record);
          });
          for (const item of batch) {
            const left = remaining.get(item.position)! - 1;
            remaining.set(item.position, left);
            if (!left) done.push(item.message.fingerprint);
          }
          if (!(await append(lines))) return { embedded, pending: todo.chunks - embedded };
          embedded += batch.length;
        }
      }
      await append([]);
      return { embedded, pending: todo.chunks - embedded };
    } finally { await lease.release(); }
  });
}

/** A message that is near the query in meaning: its number, and its best chunk. */
export interface SemanticMatch { position: number; offset: number; length: number; score: number }

/** Below this, bge-small's cosine is no evidence of the same subject. */
export const MIN_SIMILARITY = 0.62;
/** bge-small scores any two texts high, and how high moves with the query:
 * on a real 4,000-message chat, words that mean nothing there (an unknown
 * identifier, "zebra migration") reach 0.65-0.70 at the top, while the right
 * topic for a paraphrase sits at 0.73-0.75. What tells them apart is the lift
 * over the query's median message: 0.22-0.28 for a real match, at most 0.16
 * for noise. So a match must clear the median by LIFT, once a chat has
 * MEDIAN_FROM messages for a median to mean something. */
const LIFT = 0.2;
const MEDIAN_FROM = 32;

/** A message's best chunk against a query: where it is in the message's text, and its cosine. */
export type ChunkScore = Omit<SemanticMatch, 'position'>;

/** Each message's best chunk against `query`, by the message's fingerprint, from the conversation's vector
 * file; undefined when it has none for this embedder. What semanticMatches ranks, and what a search that reads
 * a conversation a message at a time (engine.ts) looks each message up in. */
export async function chunkScores(conversationId: string, query: Float32Array, embedderId: string, bytes: { read: number } = { read: 0 }): Promise<Map<string, ChunkScore> | undefined> {
  // A search: a file that cannot be read matches nothing (logged), and is not indexed over (indexConversation throws).
  const have = await readVectorIndex(conversationId, bytes).catch(fallback('search/vectors', undefined));
  if (!have || have.embedder !== embedderId || !have.count) return undefined;
  return have.best(query);
}

/** The score a message must reach to be related, given every message's best score (one per message): the
 * floor, and in a chat long enough for a median to mean something, LIFT over the median message. */
export function relatedFloor(scores: readonly number[], options: { min?: number; lift?: number } = {}): number {
  const median = scores.length >= MEDIAN_FROM ? [...scores].sort((left, right) => right - left)[Math.floor(scores.length / 2)]! : -1;
  return Math.max(options.min ?? MIN_SIMILARITY, median + (options.lift ?? LIFT));
}

/** This conversation's messages nearest `query`, best first, at most one per
 * message (its best chunk), only those still in the conversation as it is. */
export async function semanticMatches(group: Pick<ConversationGroup, 'id'>, view: ConversationView, query: Float32Array, embedderId: string, options: { limit?: number; min?: number; lift?: number } = {}): Promise<SemanticMatch[]> {
  const scores = await chunkScores(group.id, query, embedderId);
  if (!scores) return [];
  // A message's text in several places (branches share history) is the first of them.
  const ranked: SemanticMatch[] = [];
  const seen = new Set<string>();
  for (const [position, entry] of view.entries.entries()) {
    const fingerprint = entry.message.fingerprint;
    if (seen.has(fingerprint)) continue;
    seen.add(fingerprint);
    const best = scores.get(fingerprint);
    if (best) ranked.push({ position, ...best });
  }
  ranked.sort((left, right) => right.score - left.score);
  const min = relatedFloor(ranked.map((match) => match.score), options);
  return ranked.filter((match) => match.score >= min).slice(0, options.limit ?? 20);
}
