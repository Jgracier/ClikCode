/** Provider event envelopes terminate here. The orchestrator and terminal UI
 * consume only normalized response updates, never vendor JSON shapes. */
import type { AiLocalHarnessDefinition } from '../definition.js';
import { aiderLine } from './aider.js';
import { CLINE_ANSWER_KINDS, clineLine, type ClineState } from './cline.js';
import { BackgroundAgentRows } from './background-agent-rows.js';
import type { BackgroundWorkTracker } from '../transport/background-work.js';
import { ClaudeBlocks } from './claude-stream.js';
import { parseNativeActivityEventsFromValue, thoughtLabel, type NativeActivityEvent } from '../protocol/activity-events.js';
import { nativeActivityPhaseFromValue } from '../protocol/activity-line.js';
import { claudeShaped, parseJsonRecord } from '../protocol/json-lines.js';
import { TaskListTracker } from '../protocol/plan-events.js';
import { nativeSessionIdsFromValues } from '../protocol/session-ids.js';
import { nativeUsageFromValue, StreamUsageTally, type TurnUsage } from '../protocol/turn-usage.js';
import { COMPACTED, COMPACTING } from '../../turn/compaction.js';
import { vendorCompactionFacts } from './compaction-facts.js';
import type { VendorCompactionFacts } from './turn-observer.js';

interface NativeResponseUpdate { text: string; mode: 'append' | 'replace' }
type Json = Record<string, unknown>;
type ResponseParser = (value: Json, harness: AiLocalHarnessDefinition, turn: StreamState) => NativeResponseUpdate | undefined;

/** What one running turn attempt has seen of its stream. Several vendor
 * behaviours cannot be handled one line at a time: Claude's text blocks arrive
 * with no separator across a tool call, Cursor re-sends each streamed segment
 * as one full message, usage arrives per message and has to be summed, and a
 * tool call or a thought is announced before it is complete.
 *
 * Owned by the TURN: the transport creates one per attempt (createStreamState)
 * and hands it down with every line. It used to be a module-level map keyed by
 * harness + the record's own `session_id` -- which vendors put on SOME records
 * only. A generic harness whose text records carry none and whose `result`
 * carries one had its state split in two, so the final result looked like the
 * first text of a fresh stream and was appended again; and with no init record
 * to reset it, one turn's state leaked into the next. */
export interface StreamState {
  /** Any assistant text has been emitted this turn. */
  hasText: boolean;
  /** Real text deltas were seen, so whole-message records are repeats. */
  sawDeltas: boolean;
  /** Cursor: deltas accumulated since the last full-segment flush. */
  segment: string;
  /** Cursor: a delta-shaped repeat of the whole segment, until the next
   * record says whether it was a flush. */
  heldRepeat?: string;
  /** A tool call happened since the last text; the next text starts a paragraph. */
  needsSeparator: boolean;
  /** What has been shown so far already ends on a blank line. */
  atParagraph?: boolean;
  /** A plain-text harness with a banner before its answer (Aider): where in
   * the output this turn is. */
  textPhase?: 'banner' | 'thinking' | 'reply' | 'done';
  /** Per-message usage, summed into the turn's. */
  readonly usage: StreamUsageTally;
  /** Claude-shaped content blocks in flight, created on first use. */
  claudeBlocks?: ClaudeBlocks;
  /** Background Agent rows held open past their launch call (background-agent-rows.ts). */
  agentRows: BackgroundAgentRows;
  /** Tool calls started with no vendor id, oldest first, each under the id
   * synthesized for it (Pi builds that omit `toolCallId`). */
  readonly anonymousCalls: string[];
  anonymousCallCount: number;
  /** Thoughts a stream with no ids of its own (Pi, Cursor) has had, and the
   * one in flight: each gets one stable id and a text that grows. */
  thoughtCount: number;
  thoughtText: string;
  /** The turn's task list (Claude Code's task tools build it a call at a time). */
  readonly tasks: TaskListTracker;
  /** Cline's one open call, which no record of its stream completes. */
  cline?: ClineState;
  /** Background shells a stream announces by call and ends by notification
   * (Cursor's `shellToolCall` with `isBackground`, then `task_notification`
   * naming its shell id): background terminals, by shell id. */
  backgroundShells?: BackgroundWorkTracker;
}

/** A fresh state for one turn attempt. */
export function createStreamState(): StreamState {
  return {
    hasText: false, sawDeltas: false, segment: '', needsSeparator: false,
    usage: new StreamUsageTally(), agentRows: new BackgroundAgentRows(), anonymousCalls: [], anonymousCallCount: 0, thoughtCount: 0, thoughtText: '', tasks: new TaskListTracker(),
  };
}

/** Text as it should be appended given what came before it. */
function appendText(state: StreamState, text: string): NativeResponseUpdate {
  const separator = state.needsSeparator && state.hasText ? '\n\n' : '';
  state.needsSeparator = false;
  state.hasText = true;
  return { text: `${separator}${text}`, mode: 'append' };
}

const object = (value: unknown): Json | undefined => value && typeof value === 'object' ? value as Json : undefined;
const contentText = (value: unknown): string => Array.isArray(value) ? value.flatMap((part) => {
  const record = object(part);
  return record?.type === 'text' && typeof record.text === 'string' ? [record.text] : [];
}).join('') : '';

// No `codex-items` entry: Codex always runs on its app-server
// (codex-app-server.ts reads its items), never this path.
function cursorDelta(state: StreamState, text: string): NativeResponseUpdate {
  state.segment += text;
  return appendText(state, text);
}

function cursorRecord(value: Json, state: StreamState): NativeResponseUpdate | undefined {
  if (value.type === 'tool_call') {
    if (state.hasText) state.needsSeparator = true;
    return undefined;
  }
  const message = value.type === 'assistant' ? object(value.message) : undefined;
  const text = contentText(message?.content);
  if (!text) return undefined;
  if (typeof value.timestamp_ms === 'number' && typeof value.model_call_id !== 'string') {
    if (state.segment && text === state.segment) {
      state.heldRepeat = text;
      return undefined;
    }
    return cursorDelta(state, text);
  }
  // A full-segment flush: emit only what the deltas have not already shown.
  const shown = state.segment;
  state.segment = '';
  if (!shown) return appendText(state, text);
  if (text === shown) return undefined;
  return appendText(state, text.startsWith(shown) ? text.slice(shown.length) : text);
}

/** By the parser FAMILY the catalog declares (`parser`), never by command:
 * a harness that speaks another vendor's stream shape (Qwen, Grok, Gemini and
 * Amp speak Claude's; Kilo speaks OpenCode's) needs no entry of its own.
 * Keyed by command, the three that never got a delegating entry fell through
 * to genericParser, which on Claude's stream-json appends every paragraph
 * twice -- once from `content_block_delta`, again from the completed
 * `assistant` message -- for want of the claude parser's sawDeltas guard. */
export const parsersByFamily: Readonly<Record<string, ResponseParser>> = {
  antigravity: (value) => {
    const step = value.event === 'step_update' ? object(value.step_update) : undefined;
    return step?.step_type === 'agent_response' && typeof step.text_delta === 'string' && step.text_delta
      ? { text: step.text_delta, mode: 'append' } : undefined;
  },
  'claude-stream-json': (value, _harness, state) => {
    // A subagent's words are its own, not the reply being written.
    if (typeof value.parent_tool_use_id === 'string' && value.parent_tool_use_id) return undefined;
    if (value.type === 'stream_event') {
      const event = object(value.event);
      const block = object(event?.content_block);
      // A new text block after earlier text is a new paragraph: the blocks are
      // split by a tool call, and joined bare they read "Let me check.Found it."
      if (event?.type === 'content_block_start' && block?.type === 'text') {
        if (state.hasText) state.needsSeparator = true;
        return undefined;
      }
      const delta = object(event?.delta);
      if (event?.type !== 'content_block_delta' || typeof delta?.text !== 'string' || !delta.text) return undefined;
      state.sawDeltas = true;
      return appendText(state, delta.text);
    }
    // Without --include-partial-messages (or on a build that ignores it) the
    // completed message is the only carrier of the text.
    if (value.type === 'assistant' && !state.sawDeltas) {
      const text = contentText(object(value.message)?.content);
      if (!text) return undefined;
      if (state.hasText) state.needsSeparator = true;
      return appendText(state, text);
    }
    return undefined;
  },
  // Read from cursor-agent's own emitter: with --stream-partial-output every
  // text delta is an `assistant` record (always with timestamp_ms), and the
  // deltas accumulated so far are then RE-SENT as one full `assistant` record
  // -- before each tool call (timestamp_ms + model_call_id), once more at the
  // end (no timestamp_ms), and before a `retry` record (timestamp_ms alone,
  // shaped exactly like a delta). Appending those repeats printed every
  // segment twice. Without partial output only the full records exist.
  'cursor-stream-json': (value, _harness, state) => {
    // A delta-shaped record repeating the whole segment is either the flush
    // before a retry or a model that really said the same thing again; the
    // vendor's next record says which. Only a `retry` follows a flush.
    const held = state.heldRepeat;
    state.heldRepeat = undefined;
    if (held !== undefined && value.type === 'retry') {
      state.segment = '';
      return undefined;
    }
    const prefix = held === undefined ? '' : cursorDelta(state, held).text;
    const update = cursorRecord(value, state);
    return prefix ? { text: `${prefix}${update?.text ?? ''}`, mode: 'append' } : update;
  },
  // Only its words are the answer: a `tool` or `command` message's text is the
  // call (cline.ts), never prose. A record with no `say` kind is plain text.
  'cline-json': (value) => value.type === 'say' && typeof value.text === 'string' && value.text
    && (value.say === undefined || CLINE_ANSWER_KINDS.has(String(value.say)))
    ? { text: value.text, mode: 'replace' } : undefined,
  'pi-json': (value) => {
    const event = value.type === 'message_update' ? object(value.assistantMessageEvent) : undefined;
    return event?.type === 'text_delta' && typeof event.delta === 'string' && event.delta
      ? { text: event.delta, mode: 'append' } : undefined;
  },
  goose: (value) => {
    const message = value.type === 'message' ? object(value.message) : undefined;
    const text = message?.role === 'assistant' ? contentText(message.content) : '';
    return text ? { text, mode: 'append' } : undefined;
  },
  'opencode-json': (value) => {
    const part = value.type === 'text' ? object(value.part) : undefined;
    const text = typeof part?.text === 'string' ? part.text : typeof value.text === 'string' ? value.text : '';
    return text ? { text, mode: 'append' } : undefined;
  },
};

/** Envelope types that never carry the assistant's own words. Checked first so
 * tool input, user echoes, and diagnostics can never reach the live response. */
const NON_ASSISTANT_TYPE = /(?:^|[._-])(?:user|human|tool|function|system|error|usage|stat)(?:$|[._-])/i;
const ASSISTANT_TEXT_TYPE = /(?:^|[._-])(?:assistant|agent|message|text|say|delta|chunk)(?:$|[._-])/i;
const TERMINAL_RESULT_TYPE = /(?:^|[._-])(?:result|response|final|complete|completed)(?:$|[._-])/i;

const stringValue = (...candidates: unknown[]): string | undefined =>
  candidates.find((candidate): candidate is string => typeof candidate === 'string' && Boolean(candidate));

/** Shape-driven fallback for catalog harnesses with no vendor parser. Vendors
 * converge on a handful of streaming envelopes, so matching those shapes keeps
 * every json-lines harness live without a guessed entry per command — and a
 * shape nobody recognizes simply yields nothing, exactly like today.
 *
 * Streamed text is presentation only: the persisted answer is always
 * re-extracted from the complete stdout by nativeTurnResult, so a mismatch
 * here costs a blank live region, never a wrong transcript. */
const genericParser: ResponseParser = (value, _harness, state) => {
  const envelope = object(value.event) ?? value;
  const type = typeof envelope.type === 'string' ? envelope.type : '';
  if (NON_ASSISTANT_TYPE.test(type) || envelope.role === 'user') return undefined;
  const shown = (update: NativeResponseUpdate): NativeResponseUpdate => {
    if (update.text.trim()) state.hasText = true;
    state.atParagraph = /\n\s*\n\s*$/.test(update.text);
    return update;
  };
  /** A whole message after earlier text is a new paragraph -- the same rule
   * the Claude reader applies to a new text block. Joined bare, two messages
   * either side of a tool call read "Checking first.The commit is live." */
  const message = (text: string): NativeResponseUpdate => {
    const separator = state.hasText && !state.atParagraph && !/^\s*\n/.test(text) ? '\n\n' : '';
    return shown({ text: `${separator}${text}`, mode: 'append' });
  };
  const delta = object(envelope.delta);
  if (typeof delta?.text === 'string' && delta.text) return shown({ text: delta.text, mode: 'append' });
  const item = object(envelope.item);
  if (item && ASSISTANT_TEXT_TYPE.test(String(item.type ?? '')) && typeof item.text === 'string' && item.text) {
    return shown({ text: `${item.text}\n\n`, mode: 'append' });
  }
  const envelopeMessage = object(envelope.message);
  if (envelopeMessage && (envelopeMessage.role === undefined || envelopeMessage.role === 'assistant')) {
    const text = contentText(envelopeMessage.content) || stringValue(envelopeMessage.content, envelopeMessage.text);
    if (text) return message(text);
  }
  if (ASSISTANT_TEXT_TYPE.test(type)) {
    const text = contentText(envelope.content) || stringValue(envelope.text, object(envelope.part)?.text, envelope.content);
    if (text) return message(text);
  }
  if (TERMINAL_RESULT_TYPE.test(type)) {
    // The final report is the answer only when nothing else carried it. After
    // text has streamed it is at best a repeat and often just the last part
    // -- and as a `replace` it wiped the streamed answer off the screen at the
    // very end of the turn. See durableAnswer() for the saved copy.
    const text = stringValue(envelope.result, envelope.response);
    if (text?.trim() && !state.hasText) return shown({ text, mode: 'append' });
  }
  return undefined;
};

const familyParser = (harness: AiLocalHarnessDefinition): ResponseParser | undefined =>
  harness.parser ? parsersByFamily[harness.parser] : undefined;

/** The response update carried by one already-parsed record. */
function nativeResponseUpdateFromValue(harness: AiLocalHarnessDefinition, record: Json, turn: StreamState): NativeResponseUpdate | undefined {
  return (familyParser(harness) ?? genericParser)(record, harness, turn);
}

export interface HarnessLineError { message: string; statusCode?: number; kind?: string }

interface ParsedHarnessLine {
  /** Live assistant text carried by this line. */
  response?: NativeResponseUpdate;
  /** First activity on the line (see `activities`). */
  activity?: NativeActivityEvent;
  /** Every activity on the line; a Claude message can carry several tool calls. */
  activities?: NativeActivityEvent[];
  phase?: string;
  /** Something the user is told beside the answer (the context was compacted). */
  notice?: string;
  /** The vendor's own record of that compaction (Claude's `compact_metadata`). */
  compaction?: VendorCompactionFacts;
  /** The turn's usage so far, when this line changed it. */
  usage?: TurnUsage;
  sessionId?: string;
  error?: HarnessLineError;
  /** The vendor's own end-of-turn record (`{type:"result"}` on Claude-shaped
   * streams, Cursor and Grok; `{event:"result"}` on Antigravity): whether the
   * turn it closes succeeded. A process still alive after a successful one has
   * already delivered its answer. */
  result?: 'success' | 'error';
}

const FAILED_STATUS = /^(?:error|failed)$/i;

function lineError(value: Json): HarnessLineError | undefined {
  const type = typeof value.type === 'string' ? value.type : '';
  if (/tool|function_call|command_execution|item/i.test(type)) return undefined;
  const errorObject = object(value.error);
  const failed = value.is_error === true || value.error === true || /(?:^|[._-])error(?:$|[._-])/i.test(type)
    || (typeof value.status === 'string' && FAILED_STATUS.test(value.status))
    || (typeof value.error === 'string' && Boolean(value.error.trim())) || Boolean(errorObject);
  if (!failed) return undefined;
  const message = stringValue(value.error, errorObject?.message, value.message, value.result, value.response) ?? 'harness reported an error';
  const statusCode = [value.api_error_status, value.status, errorObject?.status]
    .find((candidate): candidate is number => typeof candidate === 'number' && candidate >= 400);
  const kind = stringValue(errorObject?.type, errorObject?.code, typeof value.subtype === 'string' && /^error/i.test(value.subtype) ? value.subtype : undefined);
  return { message: message.trim(), ...(statusCode ? { statusCode } : {}), ...(kind ? { kind } : {}) };
}

/** Everything one stdout line means, from a single JSON.parse. The streaming
 * loop used to parse each line once per question it asked of it (response,
 * phase, activity, usage, plan, self-report): six parses of what can be a
 * multi-megabyte tool result record. A caller that has already parsed the
 * line passes the record, and nothing here parses it again. */
export function parseHarnessLine(
  harness: AiLocalHarnessDefinition, lineText: string, turn: StreamState, record = parseJsonRecord(lineText),
): ParsedHarnessLine {
  // Plain-text harnesses print the answer itself and nativeTurnResult returns
  // that same stdout, so echoing each line live cannot diverge from what is
  // ultimately persisted. Without this they show nothing at all until the turn
  // ends, which on a long edit reads as a hung session.
  if (harness.parser === 'aider') return aiderLine(lineText, turn);
  if (!familyParser(harness) && harness.turn?.output === 'text') return { response: { text: `${lineText}\n`, mode: 'append' } };
  // A line that is not a record (a banner, progress chatter) carries nothing.
  return record ? parseHarnessValue(harness, record, turn) : {};
}

/** parseHarnessLine for a record the caller has already parsed. */
function parseHarnessValue(harness: AiLocalHarnessDefinition, value: Json, turn: StreamState): ParsedHarnessLine {
  const parsedResponse = nativeResponseUpdateFromValue(harness, value, turn);
  const backgroundFrames = claudeShaped(harness) ? turn.agentRows.frame(value) : [];
  const read = stampThoughts(harness, turn, value, pairAnonymousCalls(harness, turn, value, [
    ...(claudeShaped(harness) ? (turn.claudeBlocks ??= new ClaudeBlocks(harness.command)).note(value) : []),
    ...(harness.parser === 'cline-json' ? clineLine(value, turn, harness.command) : []),
    ...parseNativeActivityEventsFromValue(harness, value),
  ]));
  // A background Agent's call returns at launch; its row is held to its own end.
  const activities = claudeShaped(harness)
    ? [...read.flatMap((event) => turn.agentRows.filter(event) ?? []), ...backgroundFrames]
    : read;
  // ONE PARAGRAPH RULE FOR EVERY FAMILY. Text that follows a tool call is a new paragraph, whichever
  // parser read it: the families that build their update directly (pi, antigravity, goose, opencode)
  // never went through appendText, so a closing answer was glued to the sentence before the tools
  // ("...looking.Here is what I found.") and settled onto the screen as one block that lost its tail.
  // A parser that did use appendText has consumed the flag already; this only completes it.
  let response = parsedResponse;
  if (response && response.mode === 'append' && response.text) {
    if (turn.needsSeparator && turn.hasText && !/^\s/.test(response.text)) response = { ...response, text: `\n\n${response.text}` };
    turn.needsSeparator = false;
    turn.hasText = true;
  }
  // The call comes after the words that introduced it, so it marks the break for what follows.
  if (turn.hasText && activities.some((event) => event.kind === 'tool-start' && !event.parentId)) turn.needsSeparator = true;
  const compaction = claudeShaped(harness) ? claudeCompaction(value) : harness.parser === 'pi-json' ? piCompaction(value) : undefined;
  const phase = compaction?.phase ?? nativeActivityPhaseFromValue(harness, value);
  // The terminal record's own totals, else the running sum of per-message usage.
  const usage = nativeUsageFromValue(value) ?? turn.usage.note(value);
  const error = lineError(value);
  const sessionId = sessionIdOf(harness, value);
  // Antigravity nests its status: {event:"result", result:{status:"ERROR"}}.
  const nested = object(value.result);
  const nestedFailed = typeof nested?.status === 'string' && FAILED_STATUS.test(nested.status);
  const result = value.type === 'result' || value.event === 'result' ? (error || nestedFailed ? 'error' : 'success') : undefined;
  return {
    ...(result ? { result } : {}),
    ...(response ? { response } : {}),
    ...(activities.length ? { activity: activities[0], activities } : {}),
    ...(phase ? { phase } : {}), ...(compaction?.notice ? { notice: compaction.notice } : {}),
    ...(compaction?.facts ? { compaction: compaction.facts } : {}), ...(usage ? { usage } : {}),
    ...(sessionId ? { sessionId } : {}), ...(error ? { error } : {}),
  };
}

/** Claude Code's stream-json says when it compacts the conversation:
 * `system/status` with `status: "compacting"` while it works, and
 * `system/compact_boundary` (with `compact_metadata`) at the point the
 * history was replaced by a summary. Read for every Claude-shaped harness. */
function claudeCompaction(value: Json): { phase?: string; notice?: string; facts?: VendorCompactionFacts } | undefined {
  if (value.type !== 'system' || typeof value.parent_tool_use_id === 'string') return undefined;
  if (value.subtype === 'compact_boundary') {
    const facts = vendorCompactionFacts(value.compact_metadata);
    return { notice: COMPACTED, ...(facts ? { facts } : {}) };
  }
  if (value.subtype === 'status' && value.status === 'compacting') return { phase: COMPACTING };
  return undefined;
}

/** Pi's json mode says when it compacts at its own threshold: `compaction_start`, then
 * `compaction_end` with the `result` (null when it was aborted or failed). */
function piCompaction(value: Json): { phase?: string; notice?: string; facts?: VendorCompactionFacts } | undefined {
  if (value.type === 'compaction_start') return { phase: COMPACTING };
  if (value.type === 'compaction_end' && value.result && !value.aborted) return { notice: COMPACTED };
  return undefined;
}

/** A tool call a harness reports with no id is given one, and its completion
 * settles the oldest call still open -- a per-call sequence, where a label
 * would pair two runs of the same tool with each other's results. Pi builds
 * before `toolCallId` are the case (activity-events.ts). */
function pairAnonymousCalls(harness: AiLocalHarnessDefinition, turn: StreamState, value: Json, events: NativeActivityEvent[]): NativeActivityEvent[] {
  // Only the execution pair: `toolcall_start` names its call from the message itself.
  if (harness.parser !== 'pi-json' || !/^tool_execution_(?:start|end)$/.test(String(value.type))) return events;
  return events.map((event) => {
    if (event.id || event.kind === 'thinking') return event;
    if (event.kind === 'tool-start') {
      const id = `call-${++turn.anonymousCallCount}`;
      turn.anonymousCalls.push(id);
      return { ...event, id };
    }
    const id = turn.anonymousCalls.shift();
    return id ? { ...event, id } : event;
  });
}

/** Pi and Cursor name no thought: a thought is a run of deltas, and gets the
 * id of its place in the turn (`thinking:<family>-N`) -- one row per thought,
 * the same id for every frame of it and for its settled form. Pi's frames
 * carry the thought so far; Cursor's carry fragments, joined here. */
function stampThoughts(harness: AiLocalHarnessDefinition, turn: StreamState, value: Json, events: NativeActivityEvent[]): NativeActivityEvent[] {
  const pi = harness.parser === 'pi-json';
  const cursor = harness.parser === 'cursor-stream-json';
  if (!pi && !cursor) return events;
  const family = pi ? 'pi' : 'cursor';
  if (pi) {
    const inner = value.type === 'message_update' ? object(value.assistantMessageEvent) : undefined;
    if (inner?.type === 'thinking_start') { turn.thoughtCount += 1; turn.thoughtText = ''; }
    const id = `thinking:pi-${Math.max(turn.thoughtCount, 1)}`;
    // Pi's JSON mode is delta-only: `message_update` omits `partial` (its docs/json.md), so the thought so
    // far is the deltas joined, as Cursor's is. A build that still sends `partial` is read by the activity
    // reader and needs nothing here.
    if (inner?.type === 'thinking_delta' && typeof inner.delta === 'string' && !events.some((event) => event.kind === 'thinking')) {
      turn.thoughtText += inner.delta;
      const label = thoughtLabel(turn.thoughtText);
      return label.trim() ? [...events, { kind: 'thinking', label, id }] : events;
    }
    return events.map((event) => event.kind === 'thinking' && !event.id ? { ...event, id } : event);
  }
  if (value.type === 'thinking' && value.subtype === 'completed') {
    turn.thoughtCount += 1;
    turn.thoughtText = '';
    return events;
  }
  if (value.type !== 'thinking') {
    // Anything else in the stream ends the thought in progress.
    if (turn.thoughtText) { turn.thoughtCount += 1; turn.thoughtText = ''; }
    return events;
  }
  return events.map((event) => {
    if (event.kind !== 'thinking') return event;
    turn.thoughtText += typeof value.text === 'string' ? value.text : '';
    return { ...event, label: thoughtLabel(turn.thoughtText), id: `thinking:${family}-${turn.thoughtCount + 1}` };
  });
}

/** Session identity sits on the record itself or one level down (Antigravity's
 * step_update); never walk a whole tool-result payload looking for it. */
function sessionIdOf(harness: AiLocalHarnessDefinition, value: Json): string | undefined {
  const shallow: Json = {};
  for (const [key, child] of Object.entries(value)) {
    if (typeof child === 'string') shallow[key] = child;
    else if (object(child) && !Array.isArray(child)) {
      shallow[key] = Object.fromEntries(Object.entries(child as Json).filter(([, nested]) => typeof nested === 'string'));
    }
  }
  return [...nativeSessionIdsFromValues([shallow], harness.command)][0];
}
