/** A DECISION MODEL AS A ModelClient: the same agent loop, a different step.
 *
 * One declaration, two renderings (agent/tools/decision-frame.ts): the loop
 * hands every client the same step request (system, items, tools), and this
 * client projects it into a frame — evidence and typed questions — asks the
 * Gateway's decisions door, and reads the answer back into the one tool call
 * the loop then runs through the same executor an LLM's call runs through.
 *
 * A decision model holds no conversation and writes no prose, so a step is
 * always exactly one call or the end of the turn: no call read back means the
 * work is done (stopReason 'completed', the loop's own done). Nothing is
 * invented to fill a step the model refused: the refusal ends the turn with
 * the model's name on it, so a chat that picked a decision model hears why
 * it stopped instead of a fabricated answer. */
import { quiet } from '../../runtime/lifecycle-log.js';
import { randomUUID } from 'node:crypto';
import type { ConversationItem, ModelClient, ModelStepRequest, ModelStepResult, TokenUsage } from '../model-client.js';
import { decisionFrameOfSpecs, readFrameAnswerOfSpecs, FRAME_FINISH, type FrameOptions, type FrameState } from '../tools/decision-frame.js';
import type { ToolSpec } from '../model-client.js';
import { answersByName, askDecision, type DecisionQuestionBody } from './decisions-client.js';
import { gatewayFeatureHeaders } from '../../gateway/feature-tag.js';
import { CLIKCODE_VERSION } from '../../version.js';
import { callToolAllowed } from './decisions-writer.js';

export interface DecisionModelClientOptions {
  baseUrl: string;
  apiKey: string;
  model: string;
  sessionId?: string;
  /** The feature these calls are tagged for (gateway/feature-tag.ts). */
  feature?: string;
  /** Test seam and alternate transports. */
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  /** Which of the step's tools a writer model may fill free-value arguments for (the registry's read and network tools). */
  writable?: FrameOptions['writable'];
  /** The finisher can read images from the conversation and tool results. */
  acceptsImages?: boolean;
  /** Answers the user or requests the remaining tool call when the decision model finishes. */
  finisher?: (request: ModelStepRequest) => Promise<ModelStepResult>;
  /** Writes free-form arguments for the tool the decision model chose. */
  writer?: (tool: ToolSpec, request: string, soFar: readonly string[], fixed: Record<string, unknown>, signal?: AbortSignal) => Promise<Record<string, unknown> | undefined>;
}

/** The newest user words in a step: the request the frame is made for. */
function lastUserText(items: readonly ConversationItem[]): string {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]!;
    if (item.type === 'text' && item.role === 'user') return userAsk(item.text);
  }
  return '';
}

/** What the person asked, without the notes ClikCode wraps around it (the date, the disk warning, a recalled
 * excerpt): a decision model weighs a sentence, and those blocks are about the machine, not the task. */
export function userAsk(text: string): string {
  const stripped = text.replace(/<([a-z][a-z0-9_-]*)>[\s\S]*?<\/\1>/gi, ' ').replace(/\s+/g, ' ').trim();
  return stripped || text.trim();
}

/** Short lines for what has happened: each earlier call with its arguments,
 * each result clipped. A decision model weighs a paragraph, not a transcript. */
function soFarLines(items: readonly ConversationItem[]): string[] {
  const lines: string[] = [];
  for (const item of items) {
    if (item.type === 'tool_call') lines.push(`${item.name}(${Object.entries(item.args).map(([key, value]) => `${key}=${typeof value === 'string' ? value : JSON.stringify(value)}`).join(', ')})`);
    else if (item.type === 'tool_result') lines.push(`${item.name} -> ${item.output.slice(0, 240).replace(/\s+/g, ' ').trim()}${item.isError ? ' (error)' : ''}`);
    else if (item.type === 'summary') lines.push(item.text.slice(0, 240));
  }
  return lines.slice(-12);
}

/** The values a step makes possible, by the frame's kinds: paths its items
 * already name (read, written, in results) — never a guess at the disk. */
function knownValues(items: readonly ConversationItem[]): Record<string, string[]> {
  const paths = new Set<string>();
  const shells = new Set<string>();
  const agents = new Set<string>();
  const urls = new Set<string>();
  const refs: string[] = [];
  const urlLike = /https?:\/\/[^\s"'<>)\]]+|\b(?:[a-z0-9-]+\.)+(?:com|org|net|io|dev|ai|co|app|edu|gov)\b(?:\/[^\s"'<>)\]]*)?/gi;
  const pathLike = /[\w./-]+\.[a-z][a-z0-9]{0,7}\b/gi;
  const mention = (text: string) => {
    for (const match of text.matchAll(urlLike)) urls.add(match[0].replace(/[.,;:]+$/, ''));
    // An address is not also a file: paths are read from what is left once the addresses are taken out.
    for (const match of text.replace(urlLike, ' ').matchAll(pathLike)) {
      const value = match[0];
      if (value.includes('/') || /\.[a-z0-9]+$/i.test(value)) paths.add(value.replace(/^[@`'"]|[@`'",.:)\]]+$/g, ''));
    }
  };
  for (const item of items) {
    if (item.type === 'text') mention(item.role === 'user' ? userAsk(item.text) : item.text);
    else if (item.type === 'tool_call') {
      for (const value of Object.values(item.args)) if (typeof value === 'string') mention(value);
      if (item.name === 'agent' || item.name === 'list_agents') {
        const id = item.args.agent_id ?? item.args.id;
        if (typeof id === 'string') agents.add(id);
      }
    } else if (item.type === 'tool_result') {
      mention(item.output);
      // The newest page's elements: a click may only choose one the page showed.
      if (/\[ref=/.test(item.output)) { refs.length = 0; for (const match of item.output.matchAll(/\[ref=([a-z0-9]+)\]/g)) refs.push(match[1]!); }
    }
  }
  return {
    ...(paths.size ? { path: [...paths].slice(0, 12) } : {}),
    ...(shells.size ? { shell: [...shells] } : {}),
    ...(agents.size ? { agent: [...agents] } : {}),
    ...(urls.size ? { url: [...urls].slice(-12) } : {}),
    ...(refs.length ? { target: refs.slice(0, 12) } : {}),
  };
}

/** The evidence a decision is made over: the request, where the work is, and
 * what has happened — the frame's own state, nothing more. */
export function frameStateForStep(request: ModelStepRequest): FrameState {
  const known: Record<string, readonly string[]> = { ...knownValues(request.items) };
  // What a loader can load is a closed list for its `tools` argument.
  const loadable = request.tools.find((tool) => tool.loadable?.length)?.loadable;
  if (loadable) known.loadable = loadable;
  return {
    request: lastUserText(request.items),
    ...(known.path?.length ? {} : {}),
    soFar: soFarLines(request.items),
    known,
  };
}

/** Frame questions in the door's own shape: the same questions, typed for the
 * wire (a score question has no wire form here and is never asked). */
function wireQuestions(questions: ReturnType<typeof decisionFrameOfSpecs>): DecisionQuestionBody[] {
  const out: DecisionQuestionBody[] = [];
  for (const question of questions) {
    if (question.type === 'choice') out.push({ name: question.name, type: 'choice', ...(question.instructions ? { instructions: question.instructions } : {}), choices: question.choices });
    else if (question.type === 'predicate') out.push({ name: question.name, type: 'predicate', instructions: question.instructions });
  }
  return out;
}

/** The evidence as plain text. The Gateway's OpenAI shape takes `input` as a string (or typed messages), and a
 * provider that reads it as messages (Google's) rejects a bare object: a string is valid on every wire. The system
 * prompt is clipped: a decision model weighs a paragraph about the task, not the whole agent brief. */
export function evidenceText(state: FrameState, system: string): string {
  return [
    `Request: ${state.request}`,
    system.trim() ? `Agent brief: ${system.trim().replace(/\s+/g, ' ').slice(0, 600)}` : '',
    state.soFar?.length ? `Done so far:\n${state.soFar.map((line) => `- ${line}`).join('\n')}` : 'Nothing has been done yet.',
  ].filter(Boolean).join('\n\n');
}

export class DecisionModelClient implements ModelClient {
  readonly acceptsImages: boolean;

  constructor(private readonly options: DecisionModelClientOptions) {
    this.acceptsImages = options.acceptsImages === true && options.finisher !== undefined;
  }

  async step(request: ModelStepRequest): Promise<ModelStepResult> {
    if (request.toolChoice === 'none') {
      // The loop asks for words, not a tool (the end of the work, or a budget): a decision model writes none, so the finisher does, and the door is not asked.
      const closing = await this.closing(request, {}, this.options.model);
      return closing ?? { text: '', toolCalls: [], stopReason: 'completed', usage: {}, servedModel: this.options.model };
    }
    const state = frameStateForStep(request);
    const frameOptions: FrameOptions = this.options.writer ? { writable: this.options.writable ?? (() => false) } : {};
    const questions = decisionFrameOfSpecs(request.tools, state, frameOptions);
    const result = await askDecision(
      {
        baseUrl: this.options.baseUrl, apiKey: this.options.apiKey, model: this.options.model,
        headers: {
          ...gatewayFeatureHeaders(this.options.feature ?? 'chat'),
          'x-client': `clikcode/${CLIKCODE_VERSION}`,
          ...(this.options.sessionId ? { 'x-session-id': this.options.sessionId } : {}),
        },
        ...(this.options.fetchImpl ? { fetchImpl: this.options.fetchImpl } : {}),
        ...(this.options.timeoutMs !== undefined ? { timeoutMs: this.options.timeoutMs } : {}),
        ...(request.signal ? { signal: request.signal } : {}),
      },
      evidenceText(state, request.system),
      wireQuestions(questions),
    );
    const usage: TokenUsage = {
      ...(result.usage.inputTokens !== undefined ? { input: result.usage.inputTokens } : {}),
      ...(result.usage.outputTokens !== undefined ? { output: result.usage.outputTokens } : {}),
      ...(result.usage.costUsd !== undefined ? { costMicroUsd: Math.round(result.usage.costUsd * 1_000_000) } : {}),
    };
    const servedModel = result.servedModel ?? this.options.model;
    const answers = answersByName(result.answers);
    let call = readFrameAnswerOfSpecs(request.tools, questions, state, answers, frameOptions);
    if (call?.written?.length) {
      const spec = request.tools.find((candidate) => candidate.name === call!.name);
      const written = spec && this.options.writer ? await this.options.writer(spec, state.request, state.soFar ?? [], call.args, request.signal).catch(quiet('agent/models/decisions-model-client')) : undefined;
      if (!written) {
        return { text: `The decision model ${servedModel} chose ${call.name}, which needs ${call.written.join(', ')} written, and no writer model answered, so the turn ends here.`, toolCalls: [], stopReason: 'completed', usage, servedModel };
      }
      call = { name: call.name, args: { ...written, ...call.args } };
      if (!callToolAllowed(call.name, call.args)) {
        return { text: `The decision model ${servedModel} chose to run ${String(call.args.name)} through ${call.name}. A decision model only runs platform tools that read, so that one is left for a chat model or for you.`, toolCalls: [], stopReason: 'completed', usage, servedModel };
      }
    }
    if (!call) {
      // No offered tool chosen, or finish (or the model refused): the turn ends. The
      // text names the model so the transcript says what decided this.
      const finished = answers.tool?.choice === FRAME_FINISH;
      const closing = await this.closing(request, usage, servedModel);
      if (closing) return closing;
      return {
        text: finished && !state.soFar?.length ? `The decision model ${servedModel} ran no tool for this request. The decision model picked finish at its first step.`
          : finished ? `The decision model ${servedModel} judged the work done.` : `The decision model ${servedModel} chose no tool for this step, so the turn ends here.`,
        toolCalls: [], stopReason: 'completed', usage, servedModel,
      };
    }
    return {
      text: '',
      toolCalls: [{ id: `decision-${randomUUID()}`, name: call.name, args: call.args }],
      stopReason: 'tool_calls', usage, servedModel,
    };
  }

  /** The closing words of a turn, from the finisher (a chat model): held back while it writes, shown only when they are words and not a tool call written as text. */
  private async closing(request: ModelStepRequest, usage: TokenUsage, servedModel: string): Promise<ModelStepResult | undefined> {
    if (!this.options.finisher) return undefined;
    const { onTextDelta, onReasoningDelta: _thoughts, ...held } = request;
    const closing = await this.options.finisher({ ...held, onTextDelta: () => {}, ...(request.toolChoice === 'none' ? { toolChoice: 'none' as const } : {}) }).catch(quiet('agent/models/decisions-model-client'));
    // The chat model found the work unfinished and made the missing call: it runs like any other, under the same limits on platform tools.
    const call = request.toolChoice === 'none' ? undefined : closing?.toolCalls.find((candidate) => request.tools.some((tool) => tool.name === candidate.name) && callToolAllowed(candidate.name, candidate.args));
    if (closing && call) return { text: '', toolCalls: [call], stopReason: 'tool_calls', usage: { ...closing.usage, ...(usage.input !== undefined ? { input: (closing.usage?.input ?? 0) + usage.input } : {}) }, servedModel };
    if (!closing?.text.trim() || /<tool_call>|<function_call|"name"\s*:\s*"[a-z_]+"\s*,\s*"arguments"/.test(closing.text)) return undefined;
    onTextDelta?.(closing.text);
    return { ...closing, toolCalls: [], usage: { ...closing.usage, ...(usage.input !== undefined ? { input: (closing.usage?.input ?? 0) + usage.input } : {}) }, servedModel };
  }

  forFeature(feature: string): ModelClient {
    return new DecisionModelClient({ ...this.options, feature });
  }
}
