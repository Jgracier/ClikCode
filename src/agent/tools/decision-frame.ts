/** ONE DECLARATION, TWO RENDERINGS: the tools an LLM reads as full JSON schemas,
 * and the same tools as a decision frame a Jev-class decision model answers.
 *
 * A decision model does not hold a conversation and cannot reason over long
 * tool descriptions: it takes a state and a fixed set of typed questions and
 * answers each with a probability (ClikDeploy Gateway /v1/decisions and
 * /v1/systemone, clikrouter ai-decision-wire.ts). So the frame is not the
 * schema dump with the prose shortened -- it is the same `ToolDefinition`s,
 * projected into exactly three questions:
 *
 *   tool     a choice: the tools that may run this step, each named with its
 *            one-line label and the arguments it needs
 *   args     a choice per argument the chosen tool needs, its values drawn
 *            from what the state makes possible (the files that exist, the
 *            shells that run, the ids that are known)
 *   done     a predicate: is the work finished, or is one more call needed
 *
 * Everything here is pure: it reads ToolDefinitions and state facts and writes
 * a frame and reads an answer back. Running the chosen call is the registry's
 * job, exactly as for an LLM's call -- the same executor, whichever model
 * chose it. */

import type { ToolDefinition } from '../tool-contract.js';
import type { ToolSpec } from '../model-client.js';

/** What a decision model is asked, in one canonical shape (Gateway doors' own). */
export type FrameQuestion =
  | { name: string; type: 'predicate'; instructions: string }
  | { name: string; type: 'choice'; instructions?: string; choices: { value: string; description?: string | null }[] }
  | { name: string; type: 'score'; instructions?: string; levels: { label: string; description?: string }[] };

/** Facts about the step a frame is made for: what the model needs to choose
 * well, short enough that a decision model can weigh all of it. */
export interface FrameState {
  /** The user's request, or the task the agent is on, in one short paragraph. */
  request: string;
  /** Where the work is (a directory, a repository name). */
  where?: string;
  /** What has happened so far, newest last, one short line each. */
  soFar?: readonly string[];
  /** Values the step makes possible, by kind: `path` (files that exist),
   * `shell` (background shell ids), `agent` (running agent ids), and any other
   * kind a tool's arguments draw from. */
  known?: Readonly<Record<string, readonly string[]>>;
}

/** A tool as a frame reads it: the declaration's name, parameters and one line,
 * whether it came from a ToolDefinition (the registry) or a ToolSpec (what a
 * model step is given). One projection serves both, so the frame a decision
 * model answers and the frame the loop reads back are the same frame. */
interface FrameTool { name: string; parameters: Record<string, unknown>; describe: string }

/** The most choices one question carries: a decision model's answer is a
 * distribution over them, and a long tail is worse than a short list of the
 * right ones. The Gateway's own bound is 400; this is far tighter on purpose. */
export const FRAME_MAX_CHOICES = 24;
/** The tool question's last choice: the model says the work is done. */
export const FRAME_FINISH = 'finish';
/** The deferred-tool loader (on-demand-tools.ts LOAD_TOOLS): its `tools` argument is chosen from what it can load. */
const LOADER = 'load_tools';
/** The most argument values offered for one argument. */
export const FRAME_MAX_VALUES = 12;

/** A JSON-schema property, as much of it as a frame reads. */
interface PropertySchema { type?: unknown; description?: unknown; enum?: unknown; items?: unknown; minimum?: unknown; maximum?: unknown; properties?: Record<string, PropertySchema>; required?: unknown }

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

function propertiesOf(tool: FrameTool): Record<string, PropertySchema> {
  const parameters = tool.parameters;
  return isRecord(parameters) && isRecord(parameters.properties) ? parameters.properties as Record<string, PropertySchema> : {};
}

function requiredOf(tool: FrameTool): string[] {
  const parameters = tool.parameters;
  return isRecord(parameters) && Array.isArray(parameters.required) ? parameters.required.filter((name): name is string => typeof name === 'string') : [];
}

/** A tool's one line: its label with no arguments, which is the shortest true
 * description a declaration already has (every tool defines one). */
function oneLine(tool: ToolDefinition): string {
  try {
    const label = tool.label({});
    if (typeof label === 'string' && label.trim()) return label.trim();
  } catch { /* fallback-ok: a label that needs arguments falls back to the description */ }
  return firstSentence(tool.description);
}

function firstSentence(text: string): string {
  const trimmed = text.trim();
  const end = trimmed.search(/\.(\s|$)/);
  return end >= 0 ? trimmed.slice(0, end + 1) : trimmed;
}

const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text);

/** The arguments a tool needs named in its choice: the required ones, and the
 * optional ones only when the state offers values for them (a path that
 * exists), so a choice says what the call must decide. */
function argsToName(tool: FrameTool, state: FrameState): string[] {
  const properties = propertiesOf(tool);
  const known = state.known ?? {};
  return [...requiredOf(tool), ...Object.keys(properties).filter((name) => requiredOf(tool).includes(name) === false && ((known[argumentKind(name, properties[name]!)]?.length ?? 0) > 0 || `${tool.name}.${name}` in FRAME_CLOSED))];
}

/** The kind of value an argument draws from: a field name that is a path, a
 * shell id, an agent id -- else its own name, so a tool-specific known list
 * (`model`, `provider`) reaches it too. */
function argumentKind(name: string, schema: PropertySchema): string {
  if (/^(path|paths|file|files|dir|directory|cwd)$/i.test(name)) return 'path';
  if (/^(shell_id|shell_ids|id)$/i.test(name)) return /shell/i.test(name) ? 'shell' : name;
  if (/agent/i.test(name)) return 'agent';
  if (/^(url|uri|href|link|address|site|website)$/i.test(name)) return 'url';
  if (schema.type === 'string' && Array.isArray(schema.enum)) return name;
  return name;
}

/** The values a choice offers for one argument: the state's known values of
 * its kind, else its declared enum, else nothing (a free value the model
 * cannot choose: the tool is not offered when the argument is required). */
function valuesFor(name: string, schema: PropertySchema, state: FrameState, tool?: string): string[] {
  const known = tool === LOADER && name === 'tools' ? state.known?.loadable ?? [] : state.known?.[argumentKind(name, schema)] ?? [];
  const declared = Array.isArray(schema.enum) ? schema.enum.filter((value): value is string => typeof value === 'string') : (tool ? FRAME_CLOSED[`${tool}.${name}`] : undefined) ?? [];
  const values = known.length ? known : declared;
  return values.slice(0, tool === LOADER && name === 'tools' && known.length ? FRAME_MAX_CHOICES : FRAME_MAX_VALUES);
}

/** Closed value lists for arguments whose schema says only `string`, kept
 * here rather than in the tool's schema so a chat model's declaration (and
 * its tokens) is untouched: the browser's page actions that need no text of
 * the model's own. The tool still validates every call it is given. */
const FRAME_CLOSED: Readonly<Record<string, readonly string[]>> = {
  'browser_use.action': ['open', 'observe', 'click', 'back', 'forward', 'reload', 'scroll', 'tabs', 'screenshot'],
};

/** What a frame may do beyond closed choices. `writable` names the tools whose
 * free-value arguments a writer model may fill (read-only and network ones:
 * a call that sends, spends, runs or deletes never takes a written argument).
 * The same options go to the frame and to its reader, so a tool is offered
 * exactly when its answer can be read back. */
export interface FrameOptions { writable?: (toolName: string) => boolean }

/** How one required argument is filled: from a closed list the frame offers
 * (`closed`: one value or several), or by a writer (`written`). */
type Fill = { kind: 'closed'; values: string[] } | { kind: 'written' };

function fillOf(name: string, schema: PropertySchema | undefined, state: FrameState, tool?: string): Fill {
  if (!schema) return { kind: 'closed', values: [] };
  // The loader's `tools`: the names it can load are in the state (known.loadable), so one is chosen, not written.
  if (schema.type === 'array' && tool === LOADER && name === 'tools' && (state.known?.loadable?.length ?? 0) > 0) return { kind: 'closed', values: valuesFor(name, { type: 'string' }, state, tool) };
  if (schema.type === 'array' || schema.type === 'object') return { kind: 'written' };
  const values = valuesFor(name, schema, state, tool);
  return values.length ? { kind: 'closed', values } : { kind: 'written' };
}

/** The required arguments a writer would have to fill for this tool. */
function writtenArgs(tool: FrameTool, state: FrameState): string[] {
  const properties = propertiesOf(tool);
  return requiredOf(tool).filter((name) => fillOf(name, properties[name], state, tool.name).kind === 'written');
}

/** The tools a frame can offer: a tool whose every required argument is a
 * closed list the state offers, or whose remaining ones a writer may fill
 * (options.writable). Anything else is left out rather than offered as a
 * choice whose call would fail. */
function offerable(tool: FrameTool, state: FrameState, options: FrameOptions): boolean {
  const written = writtenArgs(tool, state);
  return written.length === 0 || options.writable?.(tool.name) === true;
}

/** A ToolDefinition as a frame reads it: its label is the one line. */
function frameToolOf(tool: ToolDefinition): FrameTool {
  return { name: tool.name, parameters: tool.parameters, describe: oneLine(tool) };
}

/** A ToolSpec as a frame reads it: the declaration a step was given carries no
 * label, so its description's first sentence is the one line. */
function frameToolOfSpec(spec: ToolSpec): FrameTool {
  return { name: spec.name, parameters: spec.parameters, describe: spec.loadable?.length ? `${firstSentence(spec.description)} Loadable: ${spec.loadable.join(', ')}.` : firstSentence(spec.description) };
}

/** The tools, in the order they are offered: the caller's own order (the
 * registry's: core tools first), each choice already carrying its arguments. */
function toolChoicesOf(tools: readonly FrameTool[], state: FrameState, options: FrameOptions): FrameTool[] {
  return tools
    .filter((tool) => offerable(tool, state, options))
    .slice(0, FRAME_MAX_CHOICES - 1)
    .map((tool) => {
      const needed = argsToName(tool, state);
      // A closed choice names its few values: a model picks a tool by what it can reach (load_mcp_tools: server playwright).
      const named = needed.map((name) => {
        const values = fillOf(name, propertiesOf(tool)[name], state, tool.name);
        return values.kind === 'closed' && values.values.length > 1 && values.values.length <= 8 ? `${name} (${values.values.join(' | ')})` : name;
      });
      return needed.length ? { ...tool, describe: `${tool.describe} -- needs: ${named.join(', ')}` } : tool;
    });
}

/** The argument questions a frame asks. One per argument name when every tool that needs it draws from the same values; when
 * two tools name the same argument but offer different values (`action` of the step-up and of computer_use) each tool's own
 * values get their own question, so an answer is always one the chosen tool offered. */
interface ArgGroup { question: string; name: string; schema: PropertySchema; values: string[]; tools: string[] }
function argGroups(choices: readonly FrameTool[], state: FrameState): ArgGroup[] {
  const byName = new Map<string, Array<{ tool: string; schema: PropertySchema; values: string[] }>>();
  for (const tool of choices) {
    const properties = propertiesOf(tool);
    for (const name of argsToName(tool, state)) {
      const schema = properties[name];
      if (!schema) continue;
      const values = valuesFor(name, schema, state, tool.name);
      byName.set(name, [...(byName.get(name) ?? []), { tool: tool.name, schema, values }]);
    }
  }
  const groups: ArgGroup[] = [];
  for (const [name, users] of byName) {
    const same = users.every((user) => user.values.join('\u0000') === users[0]!.values.join('\u0000'));
    if (same) groups.push({ question: `arg_${name}`, name, schema: users[0]!.schema, values: users[0]!.values, tools: users.map((user) => user.tool) });
    else for (const user of users) groups.push({ question: `arg_${name}__${user.tool}`, name, schema: user.schema, values: user.values, tools: [user.tool] });
  }
  return groups;
}
/** The question that answers one tool's argument. */
function questionOf(choices: readonly FrameTool[], state: FrameState, tool: string, name: string): string {
  return argGroups(choices, state).find((group) => group.name === name && group.tools.includes(tool))?.question ?? `arg_${name}`;
}

/** One frame over FrameTools: the tool choice, then an argument choice per
 * argument some offered tool needs. */
function frameOf(tools: readonly FrameTool[], state: FrameState, options: FrameOptions): FrameQuestion[] {
  const choices = toolChoicesOf(tools, state, options);
  const questions: FrameQuestion[] = [{
    name: 'tool', type: 'choice',
    instructions: `Which tool runs next for: ${clip(state.request, 600)}. Answer finish when the work is done or no tool fits.`,
    // `finish` is always a choice: the question never has fewer than two (the Gateway's floor), and "the work is done" is an answer the model gives, not a silence.
    choices: [...choices.map((choice) => ({ value: choice.name, description: clip(choice.describe, 700) })), { value: FRAME_FINISH, description: 'The work is done, or no tool fits: end the turn' }],
  }];
  // One argument question per argument some offered tool requires, each over
  // the values the state makes possible for it. A tool's argument is answered
  // only when that tool is chosen; the reader takes the ones it needs.
  for (const group of argGroups(choices, state)) {
    if (group.values.length < 2) continue;
    questions.push({
      name: group.question, type: 'choice',
      instructions: `For ${group.name}${typeof group.schema.description === 'string' ? ` (${group.schema.description})` : ''}, used by ${group.tools.join(', ')}`,
      choices: group.values.map((value) => ({ value })),
    });
  }
  return questions;
}

/** The frame for one step over the registry's tools: the questions, in one
 * canonical request. */
export function decisionFrame(tools: readonly ToolDefinition[], state: FrameState, options: FrameOptions = {}): FrameQuestion[] {
  return frameOf(tools.map(frameToolOf), state, options);
}

/** The same frame over the specs a model step is given: what a decision
 * ModelClient builds from its request, so the loop and the frame agree. */
export function decisionFrameOfSpecs(specs: readonly ToolSpec[], state: FrameState, options: FrameOptions = {}): FrameQuestion[] {
  return frameOf(specs.map(frameToolOfSpec), state, options);
}

/** The answer to a frame, read back into the call it names: the tool and the
 * arguments chosen, or undefined when the answer refuses or names no offered
 * tool. Argument values are only taken from the question's own choices, so an
 * answer can never invent a path or an id the state did not offer. */
export interface FramedCall {
  name: string;
  args: Record<string, unknown>;
  /** Required arguments no closed list offered: a writer fills these, then the call runs. */
  written?: string[];
}

function readFrameAnswerOf(
  tools: readonly FrameTool[], questions: readonly FrameQuestion[], state: FrameState,
  answers: Readonly<Record<string, { choice?: string; probability?: number; type?: string }>>,
  options: FrameOptions,
): FramedCall | undefined {
  const toolQuestion = questions.find((question) => question.name === 'tool');
  if (!toolQuestion || toolQuestion.type !== 'choice') return undefined;
  const chosenName = answers.tool?.choice;
  if (!chosenName || chosenName === FRAME_FINISH) return undefined;
  const tool = tools.find((candidate) => candidate.name === chosenName);
  if (!tool || !toolQuestion.choices.some((choice) => choice.value === chosenName)) return undefined;
  const offered = toolChoicesOf(tools, state, options);
  const properties = propertiesOf(tool);
  // The same rule that offered the tool: its written arguments need a writer.
  const written = writtenArgs(tool, state);
  if (written.length && options.writable?.(tool.name) !== true) return undefined;
  const args: Record<string, unknown> = {};
  for (const name of argsToName(tool, state)) {
    const schema = properties[name];
    const fill = fillOf(name, schema, state, tool.name);
    if (fill.kind !== 'closed') continue;
    // One value is no question: it is used. Several: the answer's, only if it is one the question offered.
    const qname = questionOf(offered, state, tool.name, name);
    const question = questions.find((candidate) => candidate.name === qname);
    const chosen = fill.values.length === 1 ? fill.values[0] : question?.type === 'choice' && question.choices.some((choice) => choice.value === answers[qname]?.choice) && fill.values.includes(answers[qname]!.choice!) ? answers[qname]?.choice : undefined;
    if (chosen === undefined) continue;
    args[name] = schema?.type === 'array' ? [chosen] : schema?.type === 'integer' || schema?.type === 'number' ? Number(chosen) : schema?.type === 'boolean' ? chosen === 'true' : chosen;
  }
  return { name: chosenName, args, ...(written.length ? { written } : {}) };
}

export function readFrameAnswer(
  tools: readonly ToolDefinition[], questions: readonly FrameQuestion[], state: FrameState,
  answers: Readonly<Record<string, { choice?: string; probability?: number; type?: string }>>,
  options: FrameOptions = {},
): FramedCall | undefined {
  return readFrameAnswerOf(tools.map(frameToolOf), questions, state, answers, options);
}

/** The same answer read back over the specs the step was given. */
export function readFrameAnswerOfSpecs(
  specs: readonly ToolSpec[], questions: readonly FrameQuestion[], state: FrameState,
  answers: Readonly<Record<string, { choice?: string; probability?: number; type?: string }>>,
  options: FrameOptions = {},
): FramedCall | undefined {
  return readFrameAnswerOf(specs.map(frameToolOfSpec), questions, state, answers, options);
}
