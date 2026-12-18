/** The decisions door as a ModelClient: a step in, the one call (or the end
 * of the turn) out — the same loop an LLM drives, fed by typed questions. */
import { describe, expect, it, vi } from 'vitest';
import { DecisionModelClient } from './decisions-model-client.js';
import type { ModelStepRequest } from '../model-client.js';
import { defaultTools } from '../tools/registry.js';
import { toolSpecs } from '../tools/registry.js';

const tools = toolSpecs(defaultTools());

function request(overrides: Partial<ModelStepRequest> = {}): ModelStepRequest {
  return {
    system: 'You are an agent.',
    items: [
      { type: 'text', role: 'user', text: 'Find the retry logic in src/client.ts and fix the off-by-one (see also src/retry.ts)' },
      { type: 'tool_call', id: 'c1', name: 'read_file', args: { path: 'src/client.ts' } },
      { type: 'tool_result', id: 'c1', name: 'read_file', output: 'const retry = () => { tries++ }' },
    ],
    tools,
    onTextDelta: () => undefined,
    ...overrides,
  };
}

const door = (body: unknown, status = 200) =>
  vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch;

const client = (fetchImpl: typeof fetch) =>
  new DecisionModelClient({ baseUrl: 'https://gw.test', apiKey: 'k', model: 'jev-1', fetchImpl });

describe('DecisionModelClient.step', () => {
  it('reads the chosen tool back into the one call the loop runs', async () => {
    const fetchImpl = door({
      model: 'jev-1',
      answers: [
        { name: 'tool', type: 'choice', choice: 'read_file', probabilities: [{ value: 'read_file', probability: 0.9 }] },
        { name: 'arg_path', type: 'choice', choice: 'src/client.ts' },
      ],
      usage: { input_tokens: 120, cost: 0.0012 },
    });
    const step = await client(fetchImpl).step(request());
    expect(step.toolCalls).toEqual([{ id: expect.stringMatching(/^decision-/), name: 'read_file', args: { path: 'src/client.ts' } }]);
    expect(step.stopReason).toBe('tool_calls');
    expect(step.usage).toEqual({ input: 120, costMicroUsd: 1200 });
    expect(step.servedModel).toBe('jev-1');
    const repeated = await client(fetchImpl).step(request());
    expect(repeated.toolCalls[0]!.id).not.toBe(step.toolCalls[0]!.id);
    const sent = JSON.parse((fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls[0][1].body as string) as { model: string; questions: Array<{ name: string; type: string }> };
    expect(sent.model).toBe('jev-1');
    expect(sent.questions[0]).toMatchObject({ name: 'tool', type: 'choice' });
  });

  it('ends the turn when the model chooses no offered tool, naming it', async () => {
    const fetchImpl = door({ model: 'jev-1', answers: [{ name: 'tool', type: 'refusal' }], usage: {} });
    const step = await client(fetchImpl).step(request());
    expect(step.toolCalls).toEqual([]);
    expect(step.stopReason).toBe('completed');
    expect(step.text).toContain('jev-1');
  });

  it('a final-only step calls no tool even when the model picks one', async () => {
    const fetchImpl = door({
      answers: [{ name: 'tool', type: 'choice', choice: 'read_file' }],
      usage: {},
    });
    const step = await client(fetchImpl).step(request({ toolChoice: 'none' }));
    expect(step.toolCalls).toEqual([]);
    expect(step.stopReason).toBe('completed');
  });

  it('finish is an answer: the work is done, said as such, and the question always has two choices', async () => {
    const fetchImpl = door({ model: 'jev-1', answers: [{ name: 'tool', type: 'choice', choice: 'finish' }], usage: {} });
    const step = await client(fetchImpl).step(request());
    expect(step.toolCalls).toEqual([]);
    expect(step.text).toContain('judged the work done');
    const sent = JSON.parse((fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls[0][1].body as string) as { questions: Array<{ name: string; choices?: unknown[] }> };
    expect(sent.questions[0]!.choices!.length).toBeGreaterThanOrEqual(2);
  });

  it('opens a web address the request names: the browser tool is offered with a closed action and the address', async () => {
    const fetchImpl = door({ model: 'jev-1', answers: [{ name: 'tool', type: 'choice', choice: 'browser_use' }, { name: 'arg_action', type: 'choice', choice: 'open' }], usage: {} });
    const withBrowser = [...tools, { name: 'browser_use', description: 'Drive the browser.', parameters: { type: 'object', required: ['action'], properties: { action: { type: 'string' }, url: { type: 'string' }, target: { type: 'string' } } } }];
    const step = await client(fetchImpl).step(request({
      tools: withBrowser,
      items: [{ type: 'text', role: 'user', text: 'Open https://example.com and tell me the heading' }],
    }));
    expect(step.toolCalls).toEqual([{ id: expect.stringMatching(/^decision-/), name: 'browser_use', args: { action: 'open', url: 'https://example.com' } }]);
  });

  it('clicks only an element the last page showed', async () => {
    const fetchImpl = door({ model: 'jev-1', answers: [{ name: 'tool', type: 'choice', choice: 'browser_use' }, { name: 'arg_action', type: 'choice', choice: 'click' }, { name: 'arg_target', type: 'choice', choice: 'e9' }], usage: {} });
    const withBrowser = [...tools, { name: 'browser_use', description: 'Drive the browser.', parameters: { type: 'object', required: ['action'], properties: { action: { type: 'string' }, target: { type: 'string' } } } }];
    const step = await client(fetchImpl).step(request({
      tools: withBrowser,
      items: [
        { type: 'text', role: 'user', text: 'Click More information' },
        { type: 'tool_call', id: 'c1', name: 'browser_use', args: { action: 'open', url: 'https://example.com' } },
        { type: 'tool_result', id: 'c1', name: 'browser_use', output: '- link "More information" [ref=e9]\n- heading "Example" [ref=e2]' },
      ],
    }));
    expect(step.toolCalls[0]!.args).toEqual({ action: 'click', target: 'e9' });
  });

  it('a read-only tool whose text a list cannot offer gets it from the writer; one that runs commands never does', async () => {
    const fetchImpl = door({ model: 'jev-1', answers: [{ name: 'tool', type: 'choice', choice: 'web_search' }], usage: {} });
    const writer = vi.fn(async () => ({ query: 'example domain heading' }));
    const make = () => new DecisionModelClient({ baseUrl: 'https://gw.test', apiKey: 'k', model: 'jev-1', fetchImpl, writer, writable: (name) => name === 'web_search' });
    const step = await make().step(request({ items: [{ type: 'text', role: 'user', text: 'Search for the example domain heading' }] }));
    expect(step.toolCalls).toEqual([{ id: expect.stringMatching(/^decision-/), name: 'web_search', args: { query: 'example domain heading' } }]);
    expect(writer).toHaveBeenCalledOnce();
    // bash is not writable: not offered, so a model that names it anyway ends the turn.
    const bashDoor = door({ model: 'jev-1', answers: [{ name: 'tool', type: 'choice', choice: 'bash' }], usage: {} });
    const stepBash = await new DecisionModelClient({ baseUrl: 'https://gw.test', apiKey: 'k', model: 'jev-1', fetchImpl: bashDoor, writer, writable: (name) => name === 'web_search' }).step(request());
    expect(stepBash.toolCalls).toEqual([]);
    expect(writer).toHaveBeenCalledOnce();
  });

  it('says so when a written argument has no writer answer, rather than running a half call', async () => {
    const fetchImpl = door({ model: 'jev-1', answers: [{ name: 'tool', type: 'choice', choice: 'web_search' }], usage: {} });
    const step = await new DecisionModelClient({ baseUrl: 'https://gw.test', apiKey: 'k', model: 'jev-1', fetchImpl, writer: async () => undefined, writable: () => true }).step(request());
    expect(step.toolCalls).toEqual([]);
    expect(step.text).toContain('written');
  });

  it('the closing words of a finished turn come from the finisher, not from the decision model', async () => {
    const fetchImpl = door({ model: 'jev-1', answers: [{ name: 'tool', type: 'choice', choice: 'finish' }], usage: {} });
    const finisher = vi.fn(async (_request: ModelStepRequest) => ({ text: 'The heading is Example Domain.', toolCalls: [], stopReason: 'completed' as const, usage: {}, servedModel: 'chat-1' }));
    const step = await new DecisionModelClient({ baseUrl: 'https://gw.test', apiKey: 'k', model: 'jev-1', fetchImpl, finisher }).step(request());
    expect(step.text).toBe('The heading is Example Domain.');
    expect(step.toolCalls).toEqual([]);
    // The turn is not over for the loop, so the finisher may still make a missing call: it is not held to words.
    expect(finisher.mock.calls[0]![0].toolChoice).toBeUndefined();
    // The decision model is still the one named as having served the step.
    expect(step.servedModel).toBe('jev-1');
  });

  it('a finisher that writes a tool call as text is never shown or streamed', async () => {
    const fetchImpl = door({ model: 'jev-1', answers: [{ name: 'tool', type: 'choice', choice: 'finish' }], usage: {} });
    const streamed: string[] = [];
    const finisher = vi.fn(async (held: ModelStepRequest) => { held.onTextDelta('<tool_call>{"name": "bash", "arguments": "{}"}</tool_call>'); return { text: '<tool_call>{"name": "bash", "arguments": "{}"}</tool_call>', toolCalls: [], stopReason: 'completed' as const, usage: {}, servedModel: 'chat-1' }; });
    const step = await new DecisionModelClient({ baseUrl: 'https://gw.test', apiKey: 'k', model: 'jev-1', fetchImpl, finisher }).step(request({ onTextDelta: (t) => streamed.push(t) }));
    expect(streamed).toEqual([]);
    expect(step.text).not.toContain('tool_call');
  });

  it('a finisher that finds the work unfinished makes the missing call, and it runs like any other', async () => {
    const fetchImpl = door({ model: 'jev-1', answers: [{ name: 'tool', type: 'choice', choice: 'finish' }], usage: {} });
    const finisher = vi.fn(async (_request: ModelStepRequest) => ({ text: '', toolCalls: [{ id: 'f1', name: 'read_file', args: { path: 'src/client.ts' } }], stopReason: 'tool_calls' as const, usage: {}, servedModel: 'chat-1' }));
    const step = await new DecisionModelClient({ baseUrl: 'https://gw.test', apiKey: 'k', model: 'jev-1', fetchImpl, finisher }).step(request());
    expect(step.toolCalls).toEqual([{ id: 'f1', name: 'read_file', args: { path: 'src/client.ts' } }]);
    expect(step.stopReason).toBe('tool_calls');
  });

  it('when the loop asks for words only, the finisher is held to words', async () => {
    const finisher = vi.fn(async (_request: ModelStepRequest) => ({ text: 'Done.', toolCalls: [{ id: 'f1', name: 'read_file', args: {} }], stopReason: 'completed' as const, usage: {}, servedModel: 'chat-1' }));
    const step = await new DecisionModelClient({ baseUrl: 'https://gw.test', apiKey: 'k', model: 'jev-1', fetchImpl: door({}), finisher }).step(request({ toolChoice: 'none' }));
    expect(finisher.mock.calls[0]![0].toolChoice).toBe('none');
    expect(step.toolCalls).toEqual([]);
  });
});
