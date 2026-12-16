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
    expect(step.toolCalls).toEqual([{ id: 'decision-read_file', name: 'read_file', args: { path: 'src/client.ts' } }]);
    expect(step.stopReason).toBe('tool_calls');
    expect(step.usage).toEqual({ input: 120, costMicroUsd: 1200 });
    expect(step.servedModel).toBe('jev-1');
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
});
