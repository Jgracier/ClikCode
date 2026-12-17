/** The decision frame: one tool declaration, rendered as typed questions a
 * decision model answers, and read back into the call it names. */
import { describe, expect, it } from 'vitest';
import { decisionFrame, decisionFrameOfSpecs, readFrameAnswer, readFrameAnswerOfSpecs, type FrameState } from './decision-frame.js';
import { defaultTools } from './registry.js';
import type { ToolDefinition } from '../tool-contract.js';

const state: FrameState = {
  request: 'Find the retry logic in the client and fix the off-by-one',
  where: '/repo',
  soFar: ['read src/client.ts'],
  known: { path: ['src/client.ts', 'src/retry.ts', 'README.md'] },
};

const tools: ToolDefinition[] = defaultTools();

describe('the frame a decision model is asked', () => {
  it('asks which tool, over the tools the state makes possible, each with its needed arguments', () => {
    const questions = decisionFrame(tools, state);
    const tool = questions[0]!;
    expect(tool.name).toBe('tool');
    if (tool.type !== 'choice') throw new Error('the first question is the tool choice');
    const names = tool.choices.map((choice) => choice.value);
    expect(names).toContain('read_file');
    // grep's pattern is free text the state cannot offer: no frame choice could fill it.
    expect(names).not.toContain('grep');
    // Its arguments are named in the choice, so the model knows what it must also decide.
    expect(tool.choices.find((choice) => choice.value === 'read_file')?.description).toMatch(/needs: path/);
    // A tool needing a free value the state cannot offer is not offered at all.
    expect(names).not.toContain('bash');
    expect(names).not.toContain('write_file');
  });

  it('offers the values the state knows for a needed argument, and never invents one', () => {
    const questions = decisionFrame(tools, state);
    const path = questions.find((question) => question.name === 'arg_path');
    if (path?.type !== 'choice') throw new Error('path is a choice question');
    expect(path.choices.map((choice) => choice.value)).toEqual(['src/client.ts', 'src/retry.ts', 'README.md']);
    // One value is not a choice: no question is asked for it.
    expect(decisionFrame(tools, { ...state, known: { path: ['only.ts'] } }).some((question) => question.name === 'arg_path')).toBe(false);
  });

  it('reads an answer back into a call, taking only a tool and values the frame offered', () => {
    const questions = decisionFrame(tools, state);
    const call = readFrameAnswer(tools, questions, state, { tool: { choice: 'read_file' }, arg_path: { choice: 'src/retry.ts' } });
    expect(call).toEqual({ name: 'read_file', args: { path: 'src/retry.ts' } });
    // A tool not offered, a value not offered, and a call that needs a free value: all undefined.
    expect(readFrameAnswer(tools, questions, state, { tool: { choice: 'bash' } })).toBeUndefined();
    expect(readFrameAnswer(tools, questions, state, { tool: { choice: 'read_file' }, arg_path: { choice: '/etc/passwd' } })).toEqual({ name: 'read_file', args: {} });
    expect(readFrameAnswer(tools, questions, state, { tool: { choice: 'write_file' }, arg_path: { choice: 'src/retry.ts' } })).toBeUndefined();
  });

  it('a question for each argument several tools share, saying which tools use it', () => {
    const questions = decisionFrame(tools, state);
    const path = questions.find((question) => question.name === 'arg_path');
    if (path?.type !== 'choice') throw new Error('path is a choice question');
    expect(path.instructions).toMatch(/used by .*read_file/);
    expect(path.instructions).toMatch(/wait/);
  });
});

describe('a loader that names what it can load', () => {
  it('shows a decision model those names beside the loader, so it can ask for one', () => {
    const questions = decisionFrameOfSpecs([{ name: 'load_tools', description: 'Load specialist tool schemas before using them. Pass names.', parameters: { type: 'object', properties: { tools: { type: 'array', items: { type: 'string' } } }, required: ['tools'] }, loadable: ['screenshot', 'web_fetch'] }], { request: 'take a screenshot' } as never, { writable: () => true });
    const choice = (questions[0] as { choices: { value: string; description?: string | null }[] }).choices.find((c) => c.value === 'load_tools');
    expect(choice?.description).toContain('Loadable: screenshot, web_fetch.');
  });
});

describe('the loader chooses from what it can load', () => {
  const loader = { name: 'load_tools', description: 'Load specialist tool schemas before using them. Pass names.', parameters: { type: 'object', properties: { tools: { type: 'array', items: { type: 'string' } } }, required: ['tools'] }, loadable: ['screenshot', 'web_fetch', 'monitor'] };
  it('offers a closed choice for tools and reads it back as a one-name list, with no writer', () => {
    const state = { request: 'take a screenshot', known: { loadable: loader.loadable } } as never;
    const questions = decisionFrameOfSpecs([loader], state);
    expect(questions.map((q) => q.name)).toContain('arg_tools');
    const call = readFrameAnswerOfSpecs([loader], questions, state, { tool: { choice: 'load_tools' }, arg_tools: { choice: 'screenshot' } });
    expect(call?.args).toEqual({ tools: ['screenshot'] });
    expect(call?.written).toBeUndefined();
  });
});

describe('two tools that share an argument name but not its values', () => {
  const tool = (name: string, values: string[]) => ({ name, description: `${name} does a thing.`, parameters: { type: 'object', properties: { action: { type: 'string', enum: values } }, required: ['action'] } });
  it('ask each tool its own question, and read an answer only if that tool offered it', () => {
    const specs = [tool('step_up', ['unlock', 'call']), tool('computer_use', ['screenshot', 'zoom'])];
    const state = { request: 'take a screenshot' } as never;
    const questions = decisionFrameOfSpecs(specs, state);
    const names = questions.map((q) => q.name);
    expect(names).toContain('arg_action__step_up');
    expect(names).toContain('arg_action__computer_use');
    const call = readFrameAnswerOfSpecs(specs, questions, state, { tool: { choice: 'computer_use' }, arg_action__computer_use: { choice: 'screenshot' }, arg_action__step_up: { choice: 'unlock' } });
    expect(call?.args).toEqual({ action: 'screenshot' });
  });
});
