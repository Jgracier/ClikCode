/** The conversation tools, once, for every agent: ClikCode's own
 * (agent/tools/conversations.ts wraps them as native tools) and every vendor
 * harness (commands/mcp-serve.ts serves them over MCP). Read-only.
 *
 * Search, read, and active leave out the conversation the agent is asking
 * from unless it asks for that one: it already has it. Hindsight is that
 * conversation and no other. */

import { readTurnActivities } from '../turn/turn-activities.js';
import type { HarnessSession } from '../session/model.js';
import { loadIndex } from '../session/state/index-file.js';
import { stateDirectory } from '../session/store/paths.js';
import { cloneData } from '../session/store/data.js';
import { readSessionTranscript, streamedTurn } from '../session/store/transcripts.js';
import { readTurnChanges } from '../session/turn-changes.js';
import { activeConversations } from './active.js';
import { conversationGroups, conversationTitle, findConversation, type ConversationGroup } from './conversations.js';
import { openConversationView, withConversationView, type ConversationView, type MessageDoc } from './corpus.js';
import { parseQuery, parseSince, allWords, partialWordFloor, searchConversations, wordsIn, MAX_SNIPPETS, type ConversationHit } from './engine.js';
import { ago, hitSnippets, mentionCount, parseAnchor, renderFullMessage, renderMessage, runsOn, shortId } from './format.js';
import { formatElapsed } from '../harness/protocol/format.js';
import { oneLine, presentTopics, rangeLabel, topicsBefore, type HindsightMessage, type PresentedTopic } from './hindsight.js';
import { maskSecrets } from './secrets.js';
import { backfill, catchUp, queryVector } from './hybrid.js';
import { semanticMatches } from './vectors.js';

/** How long a turn has run, or `unknown` for a start that does not parse. */
const workingFor = (ms: number): string => (Number.isFinite(ms) ? formatElapsed(ms) : 'unknown');

interface ConversationToolContext {
  /** The chat the calling agent is in, when known. */
  currentSessionId?: string;
  now?: number;
}

interface ConversationToolResult { text: string; isError?: boolean }

export interface ConversationTool {
  name: 'search_conversations' | 'read_conversation' | 'active_conversations' | 'hindsight';
  description: string;
  inputSchema: Record<string, unknown>;
  run(args: Record<string, unknown>, context: ConversationToolContext): Promise<ConversationToolResult>;
}

/** One line for the instructions an agent is given: the system prompt of
 * ClikCode's own agent, the MCP server's instructions for vendors. When to
 * reach for the tools is said here, once; each description says only what
 * its tool does, and the anchor format is described once, on search. */
export const CONVERSATION_TOOLS_NOTE = 'The user\'s other ClikCode conversations (any provider) are searchable: when they mention other work, another chat or agent, use search_conversations, read_conversation and active_conversations instead of guessing or asking them to paste it. What this chat was doing before is hindsight, which reads only this conversation, including what its subagents saw (agent).';

const DEFAULT_LIMIT = 5;
const MAX_LIMIT = 20;
const DEFAULT_READ_CHARS = 8000;
const MAX_READ_CHARS = 40_000;

/** A caller that must fill every field (strict function calling, which hosted
 * models through the Gateway use) sends the type's zero for one it has nothing
 * to say about: "", 0, false. A count that cannot be 0 (limit, maxChars,
 * before, after) is then not given, and takes its default -- not its minimum,
 * which turned a search into one hit and a read into 500 characters. */
const integer = (value: unknown, fallback: number, min: number, max: number): number => {
  const number = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : Number.NaN;
  if (!Number.isFinite(number) || number === 0) return fallback;
  return Math.min(max, Math.max(min, Math.round(number)));
};

async function excluded(context: ConversationToolContext, includeCurrent: unknown): Promise<{ excludeConversationId?: string; excludeSessionId?: string }> {
  if (includeCurrent === true || !context.currentSessionId) return {};
  const found = findConversation(await conversationGroups(), context.currentSessionId);
  return { excludeSessionId: context.currentSessionId, ...(found ? { excludeConversationId: found.group.id } : {}) };
}

/** Every message the search kept a snippet of (engine.ts). */
const IN_SNIPPETS = MAX_SNIPPETS;

const searchTool: ConversationTool = {
  name: 'search_conversations',
  description: 'Search the user\'s other ClikCode conversations (every provider, tool calls included) by words or a phrase, and by meaning. Returns the best matches: id, title, provider, last active, mention count, and up to 3 snippets with anchors "<id>:<message>" (e.g. "6e647d75:60") to pass to read_conversation as `at`. Title matches rank first, then the exact phrase, then all words and messages related in meaning (marked "related"); recent ranks higher. With `in`, lists up to 20 anchors inside that one conversation.',
  inputSchema: {
    type: 'object', additionalProperties: false, required: ['query'],
    properties: {
      query: { type: 'string', description: 'Words or a phrase, case-insensitive.' },
      in: { type: 'string', description: 'A conversation id (the current one too): search only inside it.' },
      since: { type: 'string', description: 'Only conversations active since: "2d", "12h", "1w" or a date.' },
      limit: { type: 'integer', minimum: 1, maximum: MAX_LIMIT, description: `Default ${DEFAULT_LIMIT}.` },
      includeCurrent: { type: 'boolean', description: 'Include the conversation you are in.' },
    },
  },
  async run(args, context) {
    const query = typeof args.query === 'string' ? args.query : '';
    if (!query.trim()) return { text: 'search_conversations needs a query.', isError: true };
    const now = context.now ?? Date.now();
    const sinceMs = parseSince(typeof args.since === 'string' ? args.since : undefined, now);
    if (typeof args.since === 'string' && args.since.trim() && sinceMs === undefined) return { text: `Cannot read since="${args.since}". Use "2d", "12h", "1w" or a date.`, isError: true };
    const within = typeof args.in === 'string' && args.in.trim() ? args.in.trim() : undefined;
    let scope: { conversationId?: string; excludeConversationId?: string; excludeSessionId?: string };
    if (within) {
      const found = findConversation(await conversationGroups(), within);
      if (!found) return { text: `No conversation "${within}". Use an id from search_conversations or active_conversations.`, isError: true };
      scope = { conversationId: found.group.id };
    } else scope = await excluded(context, args.includeCurrent);
    const limit = integer(args.limit, DEFAULT_LIMIT, 1, MAX_LIMIT);
    const semantic = await queryVector(query);
    const result = await searchConversations(query, { ...scope, ...(sinceMs !== undefined ? { sinceMs } : {}), now, ...(semantic ? { semantic } : {}) });
    void backfill();
    if (!result) return { text: 'search_conversations needs a query.', isError: true };
    const phrase = maskSecrets(result.query.text);
    const unreadable = result.unreadable.map((item) => `Could not read ${maskSecrets(item.title)} — id ${shortId(item.conversationId)}: ${item.error}`);
    if (within && unreadable.length) return { text: unreadable.join('\n'), isError: true };
    // Searched without some records: said, so what may be in them is not silently missing.
    const partial = result.partial.map((item) => `${maskSecrets(item.title)} — id ${shortId(item.conversationId)}: ${item.skipped} record${item.skipped === 1 ? '' : 's'} of its log could not be read (damaged, or too long to hold in memory) and ${item.skipped === 1 ? 'was' : 'were'} not searched.`);
    const notes = [...unreadable, ...partial];
    if (!result.hits.length) return { text: [within ? `"${phrase}" does not come up in ${within}.` : `No conversation mentions "${phrase}" (searched ${result.searched}).`, ...notes].join('\n') };
    const words = result.query.words.length;
    const describe = (hit: ConversationHit): string => [
      `${maskSecrets(hit.title)} — id ${shortId(hit.conversationId)}`, runsOn(hit), ago(hit.updatedAtMs, now),
      ...(hit.titleMatch ? [hit.titleMatch === 'exact' ? 'title is the query' : 'title has every word'] : []), mentionCount(hit, words),
    ].join(' · ');
    if (within) {
      const hit = result.hits[0]!;
      const snippets = hitSnippets(hit, IN_SNIPPETS);
      const messages = hit.messageTotal;
      const more = messages > snippets.length ? [`(${messages - snippets.length} more message${messages - snippets.length === 1 ? '' : 's'}; read_conversation(id, at) around the last anchor shows what follows)`] : [];
      return { text: [`"${phrase}" in ${describe(hit)}. read_conversation(id, at) opens an anchor.`, ...snippets.map((line) => `  ${line}`), ...more, ...notes].join('\n') };
    }
    const shown = result.hits.slice(0, limit);
    const lines = [`"${phrase}": ${result.hits.length} conversation${result.hits.length === 1 ? '' : 's'} (searched ${result.searched})${result.hits.length > shown.length ? `, best ${shown.length} shown` : ''}. read_conversation(id, at) opens one at an anchor; search_conversations(query, in=id) lists every place in one.`];
    for (const [rank, hit] of shown.entries()) {
      lines.push(`${rank + 1}. ${describe(hit)}`);
      for (const line of hitSnippets(hit)) lines.push(`   ${line}`);
    }
    return { text: [...lines, ...notes].join('\n') };
  },
};

/** Where an anchor points in a conversation's merged numbering. One that
 * names the conversation (its id is also its first chat's) is a merged
 * number already; one naming another of its chats, as results printed them
 * before, is that chat's own index. */
function resolveAnchor(anchor: { session?: string; messageIndex: number }, group: ConversationGroup, view: ConversationView, groups: readonly ConversationGroup[]): number | undefined {
  const session = anchor.session?.toLowerCase();
  if (!session || group.id.toLowerCase().startsWith(session)) return anchor.messageIndex;
  const named = findConversation(groups, session);
  if (named?.group.id !== group.id || !named.branch) return undefined;
  return view.positions.get(named.branch.id)?.[anchor.messageIndex];
}

const readTool: ConversationTool = {
  name: 'read_conversation',
  description: 'Read another conversation\'s messages and compacted tool calls around `at`, or its latest turns without it. Page with before/after or by moving `at`. Long messages are shortened; full=true reads the message at `at` whole, tool output included.',
  inputSchema: {
    type: 'object', additionalProperties: false, required: ['id'],
    properties: {
      id: { type: 'string', description: 'Conversation id (its first 8 characters suffice).' },
      at: { type: 'string', description: 'An anchor ("6e647d75:14") or a message number ("14").' },
      before: { type: 'integer', minimum: 1, maximum: 50, description: 'Messages before `at` (default 2); without `at`, latest messages (default 6).' },
      after: { type: 'integer', minimum: 1, maximum: 50, description: 'Messages after `at` (default 2).' },
      full: { type: 'boolean', description: 'Only the message at `at` (else the latest), unshortened.' },
      maxChars: { type: 'integer', minimum: 500, maximum: MAX_READ_CHARS, description: `Output cap (default ${DEFAULT_READ_CHARS}).` },
    },
  },
  async run(args, context) {
    const id = typeof args.id === 'string' ? args.id.trim() : '';
    if (!id) return { text: 'read_conversation needs an id.', isError: true };
    const groups = await conversationGroups();
    const anchor = args.at === undefined || args.at === null || args.at === '' ? undefined : parseAnchor(args.at);
    if (args.at !== undefined && args.at !== null && args.at !== '' && !anchor) return { text: `Cannot read at="${String(args.at)}". Use an anchor like "6e647d75:14" or a message number.`, isError: true };
    const found = findConversation(groups, id) ?? (anchor?.session ? findConversation(groups, anchor.session) : undefined);
    if (!found) return { text: `No conversation "${id}". Use an id from search_conversations or active_conversations.`, isError: true };
    const group = found.group;
    return withConversationView(group, (view) => readAround(view, group, groups, anchor, args, context));
  },
};

/** read_conversation, with the conversation open: only the messages it shows are read. */
async function readAround(view: ConversationView, group: ConversationGroup, groups: readonly ConversationGroup[], anchor: ReturnType<typeof parseAnchor>, args: Record<string, unknown>, context: ConversationToolContext): Promise<ConversationToolResult> {
  const entries = view.entries;
  const now = context.now ?? Date.now();
  const newest = group.newest;
  const header = `${maskSecrets(conversationTitle(newest))} — id ${shortId(group.id)} · ${runsOn({ provider: newest.provider ?? null, model: newest.model ?? null, ...(newest.nativeHarness ? { harness: newest.nativeHarness } : {}) })} · ${ago(group.updatedAtMs, now)} · ${view.mainLength} messages${entries.length > view.mainLength ? ` (+${entries.length - view.mainLength} in other branches, #${view.mainLength}–${entries.length - 1})` : ''}`;
  if (!entries.length) return { text: `${header}\n(no saved messages)` };
  const at = anchor ? resolveAnchor(anchor, group, view, groups) : undefined;
  if (anchor && at === undefined) return { text: `${header}\nThere is no message ${String(args.at)} in it.`, isError: true };
  if (at !== undefined && at >= entries.length) return { text: `${header}\nThere is no message ${at}; the last is ${entries.length - 1}.`, isError: true };
  const maxChars = integer(args.maxChars, DEFAULT_READ_CHARS, 500, MAX_READ_CHARS);
  if (args.full === true) {
    const index = at ?? view.mainLength - 1;
    return { text: [header, renderFullMessage(index, await view.doc(index), Math.max(200, maxChars - header.length - 1))].join('\n') };
  }
  let from: number;
  let to: number;
  if (at !== undefined) {
    from = Math.max(0, at - integer(args.before, 2, 1, 50));
    to = Math.min(entries.length - 1, at + integer(args.after, 2, 1, 50));
  } else {
    to = Math.max(0, view.mainLength - 1);
    from = Math.max(0, to - integer(args.before, 6, 1, 50) + 1);
  }
  const count = to - from + 1;
  // The anchor's message gets a larger share: it is what was asked for.
  const focusShare = at !== undefined ? Math.floor(maxChars * (count > 1 ? 0.45 : 0.9)) : 0;
  const otherShare = Math.floor((maxChars - focusShare - header.length - 200) / Math.max(1, at !== undefined ? count - 1 : count));
  const blocks: string[] = [];
  const shortened: number[] = [];
  const docs = new Map<number, MessageDoc>();
  await view.docs(Array.from({ length: to - from + 1 }, (_, offset) => from + offset), (position, doc) => docs.set(position, doc));
  for (let index = from; index <= to; index += 1) {
    const entry = entries[index]!;
    if (entry.forkAfter !== undefined) {
      const branch = group.branches.find((item) => item.id === entry.sessionId);
      const who = branch ? ` (${runsOn({ provider: branch.provider ?? null, model: branch.model ?? null, ...(branch.nativeHarness ? { harness: branch.nativeHarness } : {}) })})` : '';
      blocks.push(entry.forkAfter < 0 ? `— another branch of it${who}, from the start —` : `— another branch of it${who}, continuing from #${entry.forkAfter} —`);
    }
    const rendered = renderMessage(index, docs.get(index)!, index === at ? focusShare : otherShare);
    if (rendered.shortened) shortened.push(index);
    blocks.push(rendered.text);
  }
  const more: string[] = [];
  if (from > 0) more.push(`earlier: at=${from - 1}`);
  if (to < entries.length - 1) more.push(`later: at=${to + 1}`);
  const notes = [
    ...(more.length ? [`(more — ${more.join(' · ')})`] : []),
    ...(shortened.length ? [`(shortened: #${shortened.join(', #')}; at=N full=true reads one whole)`] : []),
  ];
  return { text: [header, `messages ${from}–${to}:`, ...blocks, ...notes].join('\n') };
}

const activeTool: ConversationTool = {
  name: 'active_conversations',
  description: 'The user\'s other conversations that are working, open or active in the last 2 hours, each with provider, last activity, last request, a running turn\'s duration and current step, and any approval it waits for.',
  inputSchema: {
    type: 'object', additionalProperties: false,
    properties: {
      includeCurrent: { type: 'boolean', description: 'Include the conversation you are in.' },
    },
  },
  async run(args, context) {
    const now = context.now ?? Date.now();
    const list = await activeConversations({ ...await excluded(context, args.includeCurrent), now });
    if (!list.length) return { text: 'No other conversation is working, open, or active in the last 2 hours.' };
    const lines = list.map((item) => {
      const active = `last active ${ago(item.updatedAtMs, now)}`;
      const state = item.state === 'working'
        ? `working${item.turnStartedAt ? ` for ${workingFor(now - Date.parse(item.turnStartedAt))}` : ''} · ${active}`
        : item.state === 'open' ? `open, idle · ${active}` : active;
      const head = `- ${maskSecrets(item.title)} — id ${shortId(item.conversationId)} · ${runsOn(item)} · ${state}`;
      const parts = [head];
      if (item.awaitingApproval) parts.push(`  WAITING FOR APPROVAL: ${maskSecrets(item.awaitingApproval.title)} (since ${ago(Date.parse(item.awaitingApproval.since), now)})`);
      if (item.queueWaiting) parts.push(`  ${maskSecrets(item.queueWaiting)}`);
      if (item.lastAsk) parts.push(`  asked: ${maskSecrets(item.lastAsk)}`);
      if (item.step) parts.push(`  now: ${maskSecrets(item.step)}`);
      for (const agent of item.subagents ?? []) parts.push(`  sub-agent: ${maskSecrets(agent)}`);
      return parts.join('\n');
    });
    return { text: [`${list.length} conversation${list.length === 1 ? '' : 's'} (read_conversation(id) shows the latest turns):`, ...lines].join('\n') };
  },
};

const LIST_CAP = 12;
const QUERY_CAP = 15;
const RELATED_CAP = 8;
const READ_CAP = 40;

function optionalInteger(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const number = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : Number.NaN;
  return Number.isFinite(number) ? Math.round(number) : Number.NaN;
}

function accountPhrase(session: HarnessSession, accounts: readonly { id: string; label?: string; plan?: { name?: string } }[]): string | undefined {
  if (!session.accountId) return undefined;
  const account = accounts.find((item) => item.id === session.accountId);
  const plan = account?.plan?.name?.trim();
  const label = account?.label?.trim();
  const extra = plan || (label && !label.includes('@') && label.length <= 24 ? label : '');
  const id = shortId(session.accountId);
  return extra ? `account ${id} (${extra}) now` : `account ${id} now`;
}

function topicTools(topic: PresentedTopic): string {
  return topic.tools.join(', ');
}

function fileLine(topic: PresentedTopic): string {
  const files = topic.files.map((file) => `${file.path} (+${file.additions} -${file.removals})`);
  if (topic.unnamedEdits) files.push(`${topic.unnamedEdits} unnamed edit${topic.unnamedEdits === 1 ? '' : 's'}`);
  if (files.length) return `files: ${files.join(', ')}`;
  return topic.logged ? 'files: none recorded for this span' : 'files: none in the turn log for these requests';
}

function whenLine(topic: PresentedTopic, now: number): string {
  if (!topic.at) return 'time unknown';
  const at = Date.parse(topic.at);
  return Number.isNaN(at) ? 'time unknown' : ago(at, now);
}

function listRow(topic: PresentedTopic, now: number): string {
  return `${rangeLabel(topic)} · ${topic.status} · ${topic.origin} · ${whenLine(topic, now)} · ${oneLine(topic.requests[0]?.text ?? '')}`;
}

function detailText(topic: PresentedTopic, which: string, now: number): string {
  const lines = [`${which} · ${rangeLabel(topic)} · ${topic.status} · ${topic.origin} · ${whenLine(topic, now)}`];
  lines.push('requests:');
  for (const request of topic.requests) lines.push(`  ${request.index !== undefined ? `#${request.index} ` : ''}${oneLine(request.text, 160)}`);
  if (topic.decisions.length) {
    lines.push('decisions:');
    for (const decision of topic.decisions) lines.push(`  ${decision.index !== undefined ? `#${decision.index} ` : ''}"${oneLine(decision.text, 180)}"`);
  }
  if (topic.finished) lines.push(`finished: ${topic.finished}`);
  if (topic.unfinished) lines.push(`unfinished: ${topic.unfinished}`);
  const tools = topicTools(topic);
  if (tools) lines.push(`tools: ${tools}`);
  lines.push(fileLine(topic));
  if (topic.from !== undefined && topic.to !== undefined) lines.push(`read these messages: hindsight(from=${topic.from}, to=${topic.to})`);
  return lines.join('\n');
}

/** This chat's messages as hindsight shows them -- what each said, who answered, its tool labels -- read from its
 * index (message-index.ts) without the tool calls' output, and its running turn. */
async function hindsightMessages(session: HarnessSession, view: ConversationView): Promise<{ messages: HindsightMessage[]; pending?: HarnessSession['pendingTurn'] }> {
  const chat = view.chat(session.id);
  const positions = view.positions.get(session.id);
  const messages: HindsightMessage[] = [];
  if (chat) {
    await chat.details(chat.messages.map((_, local) => local), (local, content, extra) => {
      const role = chat.messages[local]!.role;
      messages.push({
        index: positions?.[local] ?? local, role, content,
        ...(extra.origin ? { origin: { ...(extra.origin.harness ? { harness: extra.origin.harness } : {}), provider: extra.origin.provider, model: extra.origin.model } } : {}),
        ...(role === 'assistant' ? { tools: extra.tools ?? [] } : {}),
      });
    });
  }
  // The running turn lives on the transcript. The index row does not carry it.
  const stored = chat ? await streamedTurn(session.id, await chat.pendingTurn()) : undefined;
  return { pending: stored ? cloneData(stored) : session.pendingTurn, messages };
}

/** One subagent of this chat, read from where its harness keeps it (worker/read-subagent.ts:
 * a Claude transcript, a Codex child thread, the recorded frames). The parent's record holds
 * only the call and its result, so this is how a detail the subagent saw outlives the
 * parent's compaction. */
async function subagentRecord(session: HarnessSession, agentId: string, maxChars: number): Promise<ConversationToolResult> {
  const { readConversationSubagent, conversationSubagentEvents, subagentCallId } = await import('../worker/read-subagent.js');
  const transcript = await readSessionTranscript(session.id);
  const whole: HarnessSession = { ...session, messages: transcript.messages ?? session.messages ?? [], ...(transcript.pendingTurn ?? session.pendingTurn ? { pendingTurn: transcript.pendingTurn ?? session.pendingTurn } : {}) };
  const calls = conversationSubagentEvents(whole).filter((event) => event.agent && event.id);
  const agents = new Map(calls.map((event) => [event.id!, event.label]));
  const account = (await loadIndex())?.accounts.find((item) => item.id === session.accountId);
  // The model may hold the vendor's own id for it instead (Claude's Task result prints "agentId: ...").
  if (!agents.has(agentId)) agentId = await subagentCallId(whole, account, agentId) ?? agentId;
  if (!agents.has(agentId)) {
    const known = [...agents].slice(-10).map(([id, label]) => `${id} · ${oneLine(label, 80)}`);
    return { text: known.length ? `No subagent ${agentId} in this chat. Its subagents, latest last:\n${known.join('\n')}` : 'This chat has started no subagents.', isError: true };
  }
  const rows = await readConversationSubagent(whole, account, agentId);
  const head = `Subagent ${agentId} · ${oneLine(agents.get(agentId) ?? '', 120)}`;
  if (!rows.length) return { text: `${head}\nIts harness kept no record of its own; the chat has only its call and result.` };
  const body = rows.map((row) => row.kind === 'prompt' ? `[prompt] ${row.text}`
    : row.kind === 'text' ? `[agent] ${row.text}`
    : [`  ⏺ ${row.event.label}${row.event.kind === 'tool-error' ? ' (failed)' : row.event.kind === 'tool-start' ? ' (not finished)' : ''}`, ...(row.event.output ?? []).map((line) => `    ${line}`)].join('\n')).join('\n');
  const text = `${head}\n${body}`;
  return { text: maskSecrets(text.length <= maxChars ? text : `${text.slice(0, maxChars)} [… ${text.length - maxChars} more chars; raise maxChars]`) };
}

const hindsightTool: ConversationTool = {
  name: 'hindsight',
  description: 'This conversation only, cut into topics from the stored transcript. No arguments opens the topic in progress and lists earlier ones, newest first, with message numbers. back=1 opens the topic before the one in progress: its requests, what finished, what was left unfinished, the user\'s direction-changing lines quoted with their message numbers, tool calls, and the files the turn log still has for those requests. before ("12h", "2d", or a date) keeps topics from before then. query finds a phrase in this chat, then messages related to it in meaning, grouped by topic. from and to, or at, read the stored messages and their tool calls; a span that was compacted is the summary that replaced it. agent opens one subagent\'s own record -- the prompt it was given, its steps and their output, its answer -- by the handle its call shows ("[agent <id>]") or the agent id its result named; an unknown id lists this chat\'s subagents. The chat itself keeps only a subagent\'s call and result, so what a subagent read or found and did not report back is there. One of back, query, from/to, or agent. A subagent that calls hindsight reads the conversation that started it. A record of this chat, not of the current tree.',
  inputSchema: {
    type: 'object', additionalProperties: false,
    properties: {
      back: { type: 'integer', minimum: 0, description: 'Open the topic this many before the one in progress: 1 is the one just before it. 0 or left out is the list.' },
      before: { type: 'string', description: 'Only topics from before this: "12h", "2d", "1w" or a date. Narrows the list and back.' },
      query: { type: 'string', description: 'A phrase, identifier or description to find in this chat, with message numbers.' },
      at: { type: 'string', description: 'One stored message: a message number or an anchor ("6e647d75:14").' },
      from: { type: 'integer', minimum: 0, description: 'First stored message to read, inclusive.' },
      to: { type: 'integer', minimum: 0, description: 'Last stored message to read, inclusive.' },
      full: { type: 'boolean', description: 'With at, from, or to: the one message (or the first of the range) unshortened, tool output included.' },
      agent: { type: 'string', description: 'A subagent handle from its call ("[agent <id>]"): read that subagent\'s own record.' },
      maxChars: { type: 'integer', minimum: 500, maximum: MAX_READ_CHARS, description: `Output cap when reading messages (default ${DEFAULT_READ_CHARS}).` },
    },
  },
  async run(args, context) {
    if (!context.currentSessionId) return { text: 'hindsight is this conversation, and this call has none.', isError: true };
    const agentId = typeof args.agent === 'string' ? args.agent.trim() : '';
    const back = optionalInteger(args.back);
    if (Number.isNaN(back) || (back !== undefined && back < 0)) return { text: 'hindsight back is a message count of 0 or more. 1 is the topic before the one in progress.', isError: true };
    const spanFrom = optionalInteger(args.from);
    const spanTo = optionalInteger(args.to);
    if (Number.isNaN(spanFrom) || Number.isNaN(spanTo) || (spanFrom !== undefined && spanFrom < 0) || (spanTo !== undefined && spanTo < 0)) return { text: 'hindsight from and to are message numbers.', isError: true };
    // 0 is a real message number, and also what a caller that fills every field
    // sends for an end it has nothing to say about. It counts where it can: a
    // start before a real end. An end of 0 is the default (a single message 0 is
    // `at: "0"`), and so is a start of 0 with no end.
    const toArg = spanTo === 0 ? undefined : spanTo;
    const fromArg = spanFrom === 0 && toArg === undefined ? undefined : spanFrom;
    const query = typeof args.query === 'string' ? args.query.trim() : '';
    const reading = args.at !== undefined && args.at !== null && args.at !== '' || fromArg !== undefined || toArg !== undefined;
    // back=0 is the list, and a caller that fills every field always sends it.
    const modes = [back !== undefined && back > 0, Boolean(query), reading, Boolean(agentId)].filter(Boolean).length;
    if (modes > 1) return { text: 'hindsight takes one of back, query, from/to, or agent. before narrows back and the list.', isError: true };
    const now = context.now ?? Date.now();
    const beforeMs = parseSince(typeof args.before === 'string' ? args.before : undefined, now);
    if (typeof args.before === 'string' && args.before.trim() && beforeMs === undefined) return { text: `Cannot read before="${args.before}". Use "2d", "12h", "1w" or a date.`, isError: true };
    if (query && beforeMs !== undefined) return { text: 'before narrows topics. A phrase search is query on its own.', isError: true };
    const found = findConversation(await conversationGroups(), context.currentSessionId);
    if (!found) return { text: 'This conversation has no saved chat to look back through.', isError: true };
    const wanted = context.currentSessionId.toLowerCase();
    const session = found.group.branches.find((item) => item.id.toLowerCase() === wanted) ?? found.branch ?? found.group.newest;
    if (agentId) return subagentRecord(session, agentId, integer(args.maxChars, DEFAULT_READ_CHARS, 500, MAX_READ_CHARS));
    // Open for the call: what it shows is read from it, never the whole chat held.
    const view = await openConversationView(found.group);
    try {
      const loaded = await hindsightMessages(session, view);
      const messages = loaded.messages;
      const index = await loadIndex();
      const records = await readTurnChanges(stateDirectory(), session.id);
      const pendingTurn = loaded.pending;
      const pending = pendingTurn?.prompt?.trim()
        ? {
            prompt: pendingTurn.prompt,
            startedAt: pendingTurn.startedAt,
            tools: readTurnActivities(pendingTurn.activities, (pendingTurn.response ?? '').length).map((activity) => activity.event.label).filter(Boolean),
            steers: (pendingTurn.steers ?? []).map((steer) => steer.text),
          }
        : undefined;
      const originFallback = runsOn({ provider: session.provider ?? null, model: session.model ?? null, ...(session.nativeHarness ? { harness: session.nativeHarness } : {}) });
      const presented = presentTopics(messages, { ...(pending ? { pending } : {}), records, originFallback });
      const account = accountPhrase(session, index?.accounts ?? []);
      const header = [
        `${maskSecrets(conversationTitle(session))} — id ${shortId(found.group.id)}`,
        originFallback,
        ...(account ? [account] : []),
      ].join(' · ');
      const note = 'This is the stored chat, not the current tree.';
      if (query) {
        const parsed = parseQuery(query);
        // Each message's text is read once, in order, and let go: what is kept is where it matched.
        const byIndex = new Map(messages.map((message) => [message.index, message]));
        const exact: Array<{ message: HindsightMessage; at: number }> = [];
        // Not word for word: the messages holding the query's words in any order, most words first (every word of a short query, at
        // least half of a long one). A long description of a subject almost never appears as one phrase. Only when none has the phrase.
        const worded: Array<{ message: HindsightMessage; words: ReturnType<typeof wordsIn> }> = [];
        if (parsed) {
          await view.docs(byIndex.keys(), (position, doc) => {
            const message = byIndex.get(position)!;
            const at = doc.text.search(parsed.phrase);
            if (at >= 0) exact.push({ message, at });
            else if (!exact.length) {
              const words = wordsIn(doc.text, parsed);
              if (words.count >= partialWordFloor(parsed)) worded.push({ message, words });
            }
          });
        }
        if (exact.length) worded.length = 0;
        worded.sort((left, right) => right.words.count - left.words.count || right.message.index - left.message.index);
        const shownExact = exact.slice(0, QUERY_CAP);
        const shownWorded = worded.slice(0, QUERY_CAP);
        const docs = new Map<number, MessageDoc>();
        await view.docs([...shownExact, ...shownWorded].map((hit) => hit.message.index), (position, doc) => docs.set(position, doc));
        const lineAt = (message: HindsightMessage, at: number): { index: number; line: string } => {
          const doc = docs.get(message.index);
          return { index: message.index, line: doc ? snippetLine(message.index, doc, Math.max(0, at)) : `#${message.index} ${message.role}: ${oneLine(message.content, 160)}` };
        };
        const exactLines = shownExact.map((hit) => lineAt(hit.message, hit.at));
        const wordedLines = shownWorded.map((hit) => lineAt(hit.message, hit.words.offset));
        // In meaning: what the words missed. Exact matches always come first.
        const vector = await queryVector(query);
        let related: { index: number; line: string }[] = [];
        if (vector) {
          await catchUp(found.group);
          const numbers = new Set(messages.map((message) => message.index));
          const matched = new Set([...exact.map((hit) => hit.message.index), ...wordedLines.map((line) => line.index)]);
          const picked = (await semanticMatches(found.group, view, vector.vector, vector.embedderId, { limit: RELATED_CAP * 2 }))
            .filter((match) => numbers.has(match.position) && !matched.has(match.position))
            .slice(0, RELATED_CAP);
          const near = new Map<number, MessageDoc>();
          await view.docs(picked.map((match) => match.position), (position, doc) => near.set(position, doc));
          related = picked.map((match) => ({ index: match.position, line: snippetLine(match.position, near.get(match.position)!, match.offset, 0, 160) }));
        }
        void backfill();
        if (!exactLines.length && !wordedLines.length && !related.length) return { text: maskSecrets(`${header}\n"${oneLine(query, 80)}" does not come up in this chat.\n${note}`) };
        // Index is the topic's back number: 0 the latest, 1 the one before.
        const topics = [presented.current, ...[...presented.earlier].reverse()];
        const lines = [header];
        if (exactLines.length) {
          lines.push(`"${oneLine(query, 80)}" in this chat:`, ...byTopic(exactLines, topics));
          if (exact.length > exactLines.length) lines.push(`(${exact.length - exactLines.length} more)`);
        } else if (wordedLines.length) {
          const every = worded[0]!.words.count === allWords(parsed!);
          lines.push(`"${oneLine(query, 80)}" is not in this chat word for word; messages with ${every ? 'every one of its words' : 'most of its words'}, most first:`, ...byTopic(wordedLines, topics));
          if (worded.length > wordedLines.length) lines.push(`(${worded.length - wordedLines.length} more)`);
        } else lines.push(`"${oneLine(query, 80)}" does not come up word for word in this chat.`);
        if (related.length) lines.push('Related in meaning:', ...byTopic(related, topics));
        lines.push(note);
        return { text: maskSecrets(lines.join('\n')) };
      }
      if (reading) {
        const anchor = args.at === undefined || args.at === null || args.at === '' ? undefined : parseAnchor(args.at);
        if (args.at !== undefined && args.at !== null && args.at !== '' && !anchor) return { text: `Cannot read at="${String(args.at)}". Use a message number or an anchor like "6e647d75:14".`, isError: true };
        const numbers = new Set(messages.map((message) => message.index));
        let at = anchor ? resolveAnchor(anchor, found.group, view, await conversationGroups()) : undefined;
        if (anchor && (at === undefined || !numbers.has(at))) return { text: `${header}\nThere is no message ${String(args.at)} in this chat.`, isError: true };
        let from = fromArg ?? at ?? toArg!;
        let to = toArg ?? at ?? fromArg!;
        if (from > to) [from, to] = [to, from];
        if (!numbers.has(from) || !numbers.has(to)) return { text: `${header}\nMessages ${from}–${to} are not both in this chat. A topic's from and to are the numbers hindsight listed.`, isError: true };
        const maxChars = integer(args.maxChars, DEFAULT_READ_CHARS, 500, MAX_READ_CHARS);
        const picked = messages.filter((message) => message.index >= from && message.index <= to);
        if (!picked.length) return { text: `${header}\nMessages ${from}–${to} are not in this chat.`, isError: true };
        if (args.full === true) {
          const index = at ?? picked[0]!.index;
          if (!view.entries[index]) return { text: `${header}\nThere is no message ${index} in this chat.`, isError: true };
          return { text: [header, 'Stored transcript. A compacted span is the summary that replaced it.', renderFullMessage(index, await view.doc(index), Math.max(200, maxChars - header.length - 80)), note].join('\n') };
        }
        const shown = picked.slice(0, READ_CAP);
        const share = Math.max(200, Math.floor((maxChars - header.length - 200) / shown.length));
        const docs = new Map<number, MessageDoc>();
        await view.docs(shown.map((message) => message.index), (position, doc) => docs.set(position, doc));
        const blocks = shown.map((message) => {
          const entry = docs.get(message.index);
          return entry ? renderMessage(message.index, entry, share).text : `[#${message.index} ${message.role}] ${oneLine(message.content, share)}`;
        });
        const tail = shown.length < picked.length ? [`(stopped at #${shown.at(-1)!.index}; the range runs to #${picked.at(-1)!.index})`] : [];
        const first = shown[0]!.index;
        const last = shown.at(-1)!.index;
        return { text: [header, `Stored messages ${first}–${last}. A compacted span is the summary that replaced it.`, ...blocks, ...tail, note].join('\n') };
      }
      const earlier = topicsBefore(presented.earlier, beforeMs).reverse();
      const dropped = beforeMs !== undefined ? presented.earlier.length - earlier.length : 0;
      if (back !== undefined && back > 0) {
        const chosen = earlier[back - 1];
        if (!chosen) {
          const howMany = earlier.length;
          return { text: `${header}\nThis chat has ${howMany} earlier topic${howMany === 1 ? '' : 's'}${dropped ? ` from before ${args.before}` : ''}. back=${back} is before the start.`, isError: true };
        }
        const which = `Topic back ${back} of ${earlier.length}`;
        return { text: maskSecrets(`${header}\n${detailText(chosen, which, now)}\n${note}`) };
      }
      const shown = earlier.slice(0, LIST_CAP);
      const lines = [header];
      if (presented.current) lines.push(detailText(presented.current, presented.current.status === 'in progress' ? 'Topic in progress' : 'Latest topic', now));
      else lines.push('Latest: none.');
      if (!shown.length) lines.push(dropped ? `No earlier topic is from before ${args.before}.` : 'No earlier topic.');
      else {
        lines.push(`Earlier, newest first${dropped ? `, from before ${args.before}` : ''} (hindsight(back=1) opens the one just before this):`);
        shown.forEach((topic, index) => lines.push(`${index + 1}. ${listRow(topic, now)}`));
        if (earlier.length > shown.length) lines.push(`(${earlier.length - shown.length} more; hindsight(back=${shown.length + 1}) reaches the next)`);
      }
      lines.push(note);
      return { text: maskSecrets(lines.join('\n')) };
    } finally { await view.close(); }
  },
};

/** Hits under the topic each falls in (newest topic first in `topics`,
 * which is back=0, 1, ...), topics in the order their first hit comes. */
function byTopic(hits: readonly { index: number; line: string }[], topics: ReadonlyArray<PresentedTopic | undefined>): string[] {
  const groups = new Map<number, string[]>();
  for (const hit of hits) {
    const back = topics.findIndex((topic) => topic?.from !== undefined && topic.to !== undefined && hit.index >= topic.from && hit.index <= topic.to);
    const lines = groups.get(back) ?? [];
    lines.push(`  ${hit.line}`);
    groups.set(back, lines);
  }
  const out: string[] = [];
  for (const [back, lines] of groups) {
    const topic = topics[back];
    out.push(topic ? `${rangeLabel(topic)} · ${oneLine(topic.requests[0]?.text ?? '', 70)} · ${back === 0 ? 'the latest topic' : `hindsight(back=${back})`}` : 'outside any topic:');
    out.push(...lines);
  }
  return out;
}

function snippetLine(index: number, message: { role: string; text: string; contentLength: number }, at: number, before = 40, after = 80): string {
  const source = message.text;
  const start = Math.max(0, at - before);
  const excerpt = source.slice(start, at + after).replace(/\s+/g, ' ').trim();
  const where = at >= message.contentLength ? `${message.role} (tool call)` : message.role;
  return `#${index} ${where}: ${start > 0 ? '…' : ''}${excerpt}`;
}

export const CONVERSATION_TOOLS: readonly ConversationTool[] = [searchTool, readTool, activeTool, hindsightTool];
