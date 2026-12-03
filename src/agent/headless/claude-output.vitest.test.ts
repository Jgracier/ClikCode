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
