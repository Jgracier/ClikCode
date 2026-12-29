import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { AcpError, promptText, serveAcp } from './stdio.js';

describe('ACP stdio framing', () => {
  it('dispatches notifications and answers concurrent requests independently', async () => {
    const input = new PassThrough();
    const frames: unknown[] = [];
    const received: string[] = [];
    let respond!: () => void;
    const wait = new Promise<void>((resolve) => { respond = resolve; });
    const running = serveAcp(async (method) => {
      received.push(method);
      if (method === 'session/prompt') { await wait; return { stopReason: 'cancelled' }; }
      if (method === 'session/cancel') { respond(); return; }
      throw new AcpError(-32601, 'Method not supported');
    }, async () => {}, input, (line) => frames.push(JSON.parse(line)));
    input.end([
      '{',
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'session/prompt' }),
      JSON.stringify({ jsonrpc: '2.0', method: 'session/cancel' }),
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'missing' }),
      '',
    ].join('\n'));
    await running;
    expect(received).toEqual(['session/prompt', 'session/cancel', 'missing']);
    expect(frames).toHaveLength(3);
    expect(frames).toEqual(expect.arrayContaining([
      { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Invalid JSON' } },
      { jsonrpc: '2.0', id: 1, result: { stopReason: 'cancelled' } },
      { jsonrpc: '2.0', id: 2, error: { code: -32601, message: 'Method not supported' } },
    ]));
  });

  it('refuses unsupported content instead of silently discarding it', () => {
    expect(promptText([{ type: 'text', text: 'one' }, { type: 'text', text: 'two' }])).toBe('one\ntwo');
    expect(() => promptText([{ type: 'text', text: 'hello' }, { type: 'image', data: 'abc' }])).toThrow('text and resource links only');
  });
});
