/** The decisions door as a ClikCode caller sees it: the request it sends, the
 * answers it reads, and the refusal it keeps when a model cannot decide. */
import { describe, expect, it, vi } from 'vitest';
import { answersByName, askDecision } from './decisions-client.js';
import { ModelClientError } from './gateway-client.js';

const answer = (body: unknown, init: { status?: number; headers?: Record<string, string> } = {}) =>
  vi.fn(async () => new Response(JSON.stringify(body), { status: init.status ?? 200, headers: { 'content-type': 'application/json', ...init.headers } })) as unknown as typeof fetch;

const options = { baseUrl: 'https://gw.test/', apiKey: 'k', model: 'jev-router' };

describe('the decisions door', () => {
  it('posts evidence and typed questions to /v1/decisions and reads the answers with their distribution', async () => {
    const fetchImpl = answer({
      object: 'decision', model: 'jev-router',
      answers: [
        { type: 'predicate', name: 'done', probability: 0.2 },
        { type: 'choice', name: 'tool', choice: 'read_file', probabilities: [{ value: 'read_file', probability: 0.7 }, { value: 'grep', probability: 0.3 }] },
      ],
      usage: { input_tokens: 120, output_tokens: 8, cost: 0.00002 },
    });
    const result = await askDecision({ ...options, fetchImpl }, { files: ['a.ts'] }, [
      { name: 'done', type: 'predicate', instructions: 'Is the work finished?' },
      { name: 'tool', type: 'choice', choices: [{ value: 'read_file' }, { value: 'grep' }] },
    ]);
    const [url, init] = (fetchImpl as unknown as { mock: { calls: [string, RequestInit][] } }).mock.calls[0]!;
    expect(url).toBe('https://gw.test/v1/decisions');
    expect(JSON.parse(String(init.body))).toMatchObject({ model: 'jev-router', input: { files: ['a.ts'] } });
    expect(result.servedModel).toBe('jev-router');
    expect(result.usage).toEqual({ inputTokens: 120, outputTokens: 8, costUsd: 0.00002 });
    const byName = answersByName(result.answers);
    expect(byName.done).toMatchObject({ type: 'predicate', probability: 0.2 });
    expect(byName.tool?.choice).toBe('read_file');
    expect(byName.tool?.probabilities).toEqual([{ value: 'read_file', probability: 0.7 }, { value: 'grep', probability: 0.3 }]);
  });

  it('normalizes a probabilities map, as System One writes it', () => {
    expect(answersByName([{ name: 'tool', type: 'choice', choice: 'b', probabilities: { a: 0.1, b: 0.9 } }]).tool?.probabilities).toEqual([{ value: 'a', probability: 0.1 }, { value: 'b', probability: 0.9 }]);
  });

  it('a model that serves no decisions is a refusal naming it, not a chat call', async () => {
    const fetchImpl = answer({ error: { message: 'No decision model named gpt-6-luna is available.', code: 'model_not_found' } }, { status: 404 });
    const error = await askDecision({ ...options, fetchImpl }, 'state', [{ name: 'tool', type: 'choice', choices: [{ value: 'a' }, { value: 'b' }] }]).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ModelClientError);
    expect((error as ModelClientError).message).toMatch(/No decision model named gpt-6-luna/);
    expect((error as ModelClientError).statusCode).toBe(404);
  });

  it('out of usage is the quota kind, with the vendor wait kept', async () => {
    const fetchImpl = answer({ error: { message: 'rate limited', code: 'rate_limit_exceeded' } }, { status: 429, headers: { 'retry-after': '30' } });
    const error = await askDecision({ ...options, fetchImpl }, 'state', [{ name: 'tool', type: 'choice', choices: [{ value: 'a' }, { value: 'b' }] }]).catch((caught: unknown) => caught);
    expect((error as ModelClientError).kind).toBe('quota');
    expect((error as ModelClientError).retryAfter).toBe(30);
  });
});
