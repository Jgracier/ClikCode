import { describe, expect, it } from 'vitest';
import { ClaudeOutput } from './claude-output.js';

const init = (status: string, tools: string[] = []) => JSON.stringify({ type: 'system', subtype: 'init', mcp_servers: [{ name: 'clikcode', status }], tools });
describe('required headless MCP tools', () => {
  it.each(['failed', 'disabled', 'needs-auth', 'pending'])('rejects %s without usable tools', status => {
    const output = new ClaudeOutput(['clikcode']);
    output.accept(init(status));
    expect(output.startupError()).toContain(`clikcode is ${status}`);
  });
  it('accepts a pending connection with cached schemas', () => {
    const output = new ClaudeOutput(['clikcode']);
    output.accept(init('pending', ['mcp__clikcode__browser_use']));
    expect(output.startupError()).toBeUndefined();
  });
  it('requires every supplied server, including skipped config entries', () => {
    const output = new ClaudeOutput(['clikcode', 'clikdeploy']);
    output.accept(init('connected'));
    expect(output.startupError()).toContain('clikdeploy is missing');
  });
  it('uses control events, not a vendor page quoting tool failures', () => {
    const output = new ClaudeOutput(['clikcode']);
    output.accept(init('connected'));
    output.accept(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Required MCP server clikcode is failed' }] } }));
    output.accept(JSON.stringify({ type: 'result', is_error: false, result: 'Finished the task' }));
    expect(output.startupError()).toBeUndefined();
    expect(output.text).toBe('Finished the task');
  });
  it('does not accept a successful exit without its startup confirmation', () => {
    const output = new ClaudeOutput(['clikcode']);
    output.accept('not JSON');
    output.accept('null');
    output.accept(JSON.stringify({ type: 'result', result: 'No tools, but I am done' }));
    expect(output.startupError()).toContain('did not confirm');
  });
  it('keeps non-JSON startup refusals for account failure classification', () => {
    const output = new ClaudeOutput(['clikcode']);
    output.accept('Usage limit reached before startup');
    expect(output.diagnostics).toContain('Usage limit reached');
    expect(output.startupError()).toContain('did not confirm');
  });
  it('keeps a structured failure without a result string', () => {
    const output = new ClaudeOutput([]);
    output.accept(JSON.stringify({ type: 'result', is_error: true, errors: ['Usage limit reached'] }));
    expect(output.text).toBe('Usage limit reached');
    expect(output.resultError).toBeDefined();
  });
  it('preserves an actual CLI refusal for account failover', () => {
    const output = new ClaudeOutput([]);
    output.accept(JSON.stringify({ type: 'result', is_error: true, result: 'You have hit your usage limit' }));
    expect(output.text).toContain('usage limit');
    expect(output.resultError).toBeDefined();
  });
});

describe('the run record', () => {
  it('keeps each step: text, tool call with input, answer, and the tokens used', () => {
    const output = new ClaudeOutput([]);
    output.accept(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Reading the docs' }, { type: 'tool_use', id: 't1', name: 'mcp__clikcode__browser_use', input: { action: 'open', url: 'https://x.test' } }] } }));
    output.accept(JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'page text' }, { type: 'image' }], is_error: true }] } }));
    output.accept(JSON.stringify({ type: 'result', result: 'done', usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 7 }, total_cost_usd: 0.01, num_turns: 3 }));
    expect(output.steps.map(s => s.kind)).toEqual(['text', 'call', 'answer']);
    expect(output.steps[1]).toMatchObject({ tool: 'mcp__clikcode__browser_use', input: '{"action":"open","url":"https://x.test"}' });
    expect(output.steps[2]).toMatchObject({ id: 't1', text: 'page text\n[image]', error: true });
    expect(output.usage).toEqual({ input: 10, output: 5, cacheRead: 100, cacheWrite: 7, costUsd: 0.01, turns: 3 });
  });
  it('cuts a long answer in the middle and says so', () => {
    const output = new ClaudeOutput([]);
    output.accept(JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'a', content: 'x'.repeat(20_000) }] } }));
    const step = output.steps[0] as { text: string };
    expect(step.text.length).toBeLessThan(8_100);
    expect(step.text).toContain('characters cut');
  });
  it('keeps the first retry notice the CLI printed, with its status', () => {
    const output = new ClaudeOutput([]);
    output.accept(JSON.stringify({ type: 'system', subtype: 'api_retry', error_status: 529, error: 'overloaded' }));
    output.accept(JSON.stringify({ type: 'system', subtype: 'api_retry', error_status: 429, error: 'rate_limit' }));
    expect(output.refusal).toEqual({ status: 529, message: 'overloaded' });
  });
  it('says why a failed run failed, in the CLI\'s own words', () => {
    const output = new ClaudeOutput([]);
    output.accept(JSON.stringify({ type: 'result', is_error: true, subtype: 'error_during_execution', errors: ['API Error: 400 context length exceeded'] }));
    expect(output.resultError).toBe('Claude Code reported a failed run (error_during_execution: API Error: 400 context length exceeded).');
    const bare = new ClaudeOutput([]);
    bare.accept(JSON.stringify({ type: 'result', is_error: true }));
    expect(bare.resultError).toBe('Claude Code reported a failed run.');
  });
});
