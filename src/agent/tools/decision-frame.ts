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
  return [...requiredOf(tool), ...Object.keys(properties).filter((name) => requiredOf(tool).includes(name) === false && (known[argumentKind(name, properties[name]!)]?.length ?? 0) > 0)];
}

/** The kind of value an argument draws from: a field name that is a path, a
 * shell id, an agent id -- else its own name, so a tool-specific known list
 * (`model`, `provider`) reaches it too. */
function argumentKind(name: string, schema: PropertySchema): string {
  if (/^(path|paths|file|files|dir|directory|cwd)$/i.test(name)) return 'path';
  if (/^(shell_id|shell_ids|id)$/i.test(name)) return /shell/i.test(name) ? 'shell' : name;
  if (/agent/i.test(name)) return 'agent';
  if (schema.type === 'string' && Array.isArray(schema.enum)) return name;
  return name;
}

/** The values a choice offers for one argument: the state's known values of
 * its kind, else its declared enum, else nothing (a free value the model
 * cannot choose: the tool is not offered when the argument is required). */
function valuesFor(name: string, schema: PropertySchema, state: FrameState): string[] {
  const known = state.known?.[argumentKind(name, schema)] ?? [];
  const values = known.length ? known : Array.isArray(schema.enum) ? schema.enum.filter((value): value is string => typeof value === 'string') : [];
  return values.slice(0, FRAME_MAX_VALUES);
}

/** The tools a frame can offer: one that needs a free value the state does not
 * offer cannot be chosen by a decision model, so it is left out rather than
 * offered as a choice whose call would fail. A tool with no required
 * arguments is always offerable. */
function offerable(tool: FrameTool, state: FrameState): boolean {
  const properties = propertiesOf(tool);
  return requiredOf(tool).every((name) => {
    const schema = properties[name];
    if (!schema) return true;
    if (schema.type === 'array' || schema.type === 'object') return true;
    return valuesFor(name, schema, state).length > 0;
  });
}

/** A ToolDefinition as a frame reads it: its label is the one line. */
function frameToolOf(tool: ToolDefinition): FrameTool {
  return { name: tool.name, parameters: tool.parameters, describe: oneLine(tool) };
}

/** A ToolSpec as a frame reads it: the declaration a step was given carries no
 * label, so its description's first sentence is the one line. */
function frameToolOfSpec(spec: ToolSpec): FrameTool {
  return { name: spec.name, parameters: spec.parameters, describe: firstSentence(spec.description) };
}

/** The tools, in the order they are offered: the caller's own order (the
 * registry's: core tools first), each choice already carrying its arguments. */
function toolChoicesOf(tools: readonly FrameTool[], state: FrameState): FrameTool[] {
  return tools
    .filter((tool) => offerable(tool, state))
    .slice(0, FRAME_MAX_CHOICES)
    .map((tool) => {
      const needed = argsToName(tool, state);
      return needed.length ? { ...tool, describe: `${tool.describe} -- needs: ${needed.join(', ')}` } : tool;
    });
}

/** One frame over FrameTools: the tool choice, then an argument choice per
 * argument some offered tool needs. */
function frameOf(tools: readonly FrameTool[], state: FrameState): FrameQuestion[] {
  const choices = toolChoicesOf(tools, state);
  const questions: FrameQuestion[] = [{
    name: 'tool', type: 'choice',
    instructions: `Which tool runs next for: ${clip(state.request, 600)}`,
    choices: choices.map((choice) => ({ value: choice.name, description: clip(choice.describe, 300) })),
  }];
  // One argument question per argument some offered tool requires, each over
  // the values the state makes possible for it. A tool's argument is answered
  // only when that tool is chosen; the reader takes the ones it needs.
  const seen = new Map<string, { schema: PropertySchema; tools: string[] }>();
  for (const tool of choices) {
    const properties = propertiesOf(tool);
    for (const name of argsToName(tool, state)) {
      const schema = properties[name];
      if (!schema) continue;
      const entry = seen.get(name);
      if (entry) entry.tools.push(tool.name);
      else seen.set(name, { schema, tools: [tool.name] });
    }
  }
  for (const [name, { schema, tools: users }] of seen) {
    const values = valuesFor(name, schema, state);
    if (values.length < 2) continue;
    questions.push({
      name: `arg_${name}`, type: 'choice',
      instructions: `For ${name}${typeof schema.description === 'string' ? ` (${schema.description})` : ''}, used by ${users.join(', ')}`,
      choices: values.map((value) => ({ value })),
    });
  }
  return questions;
}

/** The frame for one step over the registry's tools: the questions, in one
 * canonical request. */
export function decisionFrame(tools: readonly ToolDefinition[], state: FrameState): FrameQuestion[] {
  return frameOf(tools.map(frameToolOf), state);
}

/** The same frame over the specs a model step is given: what a decision
 * ModelClient builds from its request, so the loop and the frame agree. */
export function decisionFrameOfSpecs(specs: readonly ToolSpec[], state: FrameState): FrameQuestion[] {
  return frameOf(specs.map(frameToolOfSpec), state);
}

/** The answer to a frame, read back into the call it names: the tool and the
 * arguments chosen, or undefined when the answer refuses or names no offered
 * tool. Argument values are only taken from the question's own choices, so an
 * answer can never invent a path or an id the state did not offer. */
export interface FramedCall { name: string; args: Record<string, unknown> }

function readFrameAnswerOf(
  tools: readonly FrameTool[], questions: readonly FrameQuestion[], state: FrameState,
  answers: Readonly<Record<string, { choice?: string; probability?: number; type?: string }>>,
): FramedCall | undefined {
  const toolQuestion = questions.find((question) => question.name === 'tool');
  if (!toolQuestion || toolQuestion.type !== 'choice') return undefined;
  const chosenName = answers.tool?.choice;
  if (!chosenName) return undefined;
  const tool = tools.find((candidate) => candidate.name === chosenName);
  if (!tool || !toolQuestion.choices.some((choice) => choice.value === chosenName)) return undefined;
  const properties = propertiesOf(tool);
  // A free-value argument (the command line, the text to write) has no question: the frame
  // offers only closed choices, so a call that needs one is the model's own step, not a decision's.
  if (requiredOf(tool).some((name) => properties[name] && valuesFor(name, properties[name]!, state).length < 2)) return undefined;
  const args: Record<string, unknown> = {};
  for (const name of argsToName(tool, state)) {
    const question = questions.find((candidate) => candidate.name === `arg_${name}`);
    const value = answers[`arg_${name}`]?.choice;
    if (!question || question.type !== 'choice' || value === undefined) continue;
    if (!question.choices.some((choice) => choice.value === value)) continue;
    const schema = properties[name];
    args[name] = schema?.type === 'integer' || schema?.type === 'number' ? Number(value) : schema?.type === 'boolean' ? value === 'true' : value;
  }
  return { name: chosenName, args };
}

export function readFrameAnswer(
  tools: readonly ToolDefinition[], questions: readonly FrameQuestion[], state: FrameState,
  answers: Readonly<Record<string, { choice?: string; probability?: number; type?: string }>>,
): FramedCall | undefined {
  return readFrameAnswerOf(tools.map(frameToolOf), questions, state, answers);
}

/** The same answer read back over the specs the step was given. */
export function readFrameAnswerOfSpecs(
  specs: readonly ToolSpec[], questions: readonly FrameQuestion[], state: FrameState,
  answers: Readonly<Record<string, { choice?: string; probability?: number; type?: string }>>,
): FramedCall | undefined {
  return readFrameAnswerOf(specs.map(frameToolOfSpec), questions, state, answers);
}
