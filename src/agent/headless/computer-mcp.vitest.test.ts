import { registerSecret, forgetSecrets } from '../computer/secret-scrubber.js';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { blockedAddress, computerMcpHandler } from './computer-mcp.js';
import { parseActivity } from './activity.js';

type Reply = { result: { isError: boolean; content: Array<{ text: string }> } };
const tool = (seen: Array<Record<string, unknown>>, output = (_: Record<string, unknown>) => 'ok') => ({ name: 'browser_use', description: 'd', parameters: { type: 'object' }, run: async (args: Record<string, unknown>) => { seen.push(args); return { output: output(args) }; } }) as never;

describe('the bounded computer tools server', () => {
  it('delivers image content and cancellation to tools, with an explicit text-only option', async () => {
    for (const acceptsImages of [undefined, false]) {
      const controller = new AbortController();
      let context: Record<string, unknown> | undefined;
      const image = { mimeType: 'image/png', data: 'aW1hZ2U=' };
      const screenshot = { name: 'browser_use', description: 'd', parameters: {}, run: async (_args: unknown, ctx: Record<string, unknown>) => { context = ctx; return { output: 'shot', images: [image] }; } } as never;
      const handle = computerMcpHandler({ tab: 't', maxCalls: 50, tools: [screenshot], activity: '', signal: controller.signal, ...(acceptsImages === undefined ? {} : { acceptsImages }) });
      const call = () => handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'browser_use', arguments: { action: 'screenshot' } } });
      const result = await call() as { result: { content: unknown[] } };
      // The tool gets the caller's cancellation joined with the call's own time limit, so it is a derived signal, not the caller's own.
      const given = context?.signal as AbortSignal;
      expect(given.aborted).toBe(false);
      expect(context?.acceptsImages).toBe(acceptsImages ?? true);
      expect(result.result.content).toEqual([{ type: 'text', text: 'shot' }, ...(acceptsImages === false ? [] : [{ type: 'image', ...image }])]);
      controller.abort();
      expect(given.aborted).toBe(true);
      expect((await call() as Reply).result.isError).toBe(true);
    }
  });

  it('refuses a blocked address before it opens, and leaves a page that lands on one unseen', async () => {
    const seen: Array<Record<string, unknown>> = [];
    const landing = tool(seen, args => args.url === 'about:blank' ? 'Page: about:blank' : 'Page: https://us-east-1.console.aws.amazon.com/iam/home\n- button "Create access key"');
    const handle = computerMcpHandler({ tab: 'agent-acme', maxCalls: 10, tools: [landing], stateDir: '/tmp/none', blockUrls: ['^https?://(?:[a-z0-9-]+\\.)*console\\.aws\\.amazon\\.com(?:[/:?#]|$)'], blockMessage: 'Refused: no consoles.' });
    const call = (n: number, args: Record<string, unknown>) => handle({ jsonrpc: '2.0', id: n, method: 'tools/call', params: { name: 'browser_use', arguments: args } }) as Promise<Reply>;
    const direct = await call(1, { action: 'open', url: 'https://console.aws.amazon.com/iam/' });
    expect(direct.result).toMatchObject({ isError: true, content: [{ text: 'Refused: no consoles.' }] });
    expect(seen).toHaveLength(0);
    const landed = await call(2, { action: 'open', url: 'https://acme.example/login' });
    expect(landed.result.isError).toBe(true);
    expect(landed.result.content[0]!.text).not.toMatch(/Create access key/);
    expect(seen.map(a => a.url)).toEqual(['https://acme.example/login', 'about:blank']);
    expect(blockedAddress([/console\.aws/i], { url: 'https://aws.amazon.com/pricing' })).toBe(false);
  });

  it('runs every call as an agent run: pages come back in the compact agent view', async () => {
    const contexts: Array<{ pageView?: string }> = [];
    const spy = { name: 'browser_use', description: 'd', parameters: { type: 'object' }, run: async (_: unknown, ctx: { pageView?: string }) => { contexts.push(ctx); return { output: 'ok' }; } } as never;
    const handle = computerMcpHandler({ tab: 'agent-acme', maxCalls: 5, tools: [spy], stateDir: '/tmp/none', activity: '' });
    await handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'browser_use', arguments: { action: 'open', url: 'https://acme.test' } } });
    expect(contexts[0]?.pageView).toBe('agent');
  });

  it('lists only its tools, forces its own tab, and refuses calls past the budget', async () => {
    const seen: Array<Record<string, unknown>> = [];
    const handle = computerMcpHandler({ tab: 'agent-acme', maxCalls: 2, tools: [tool(seen)], stateDir: '/tmp/none', activity: '' });
    const listed = await handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) as { result: { tools: Array<{ name: string }> } };
    expect(listed.result.tools.map(t => t.name)).toEqual(['browser_use']);
    const call = (n: number, args: Record<string, unknown>) => handle({ jsonrpc: '2.0', id: n, method: 'tools/call', params: { name: 'browser_use', arguments: args } }) as Promise<Reply>;
    expect((await call(1, { action: 'open', tab: 'other' })).result.isError).toBe(false);
    await call(2, { action: 'observe' });
    const third = await call(3, { action: 'observe' });
    expect(third.result.content[0]!.text).toContain('Call budget of 2 used');
    // Past the budget the agent is sent to its report tool, and near the end every answer says how many calls are left.
    expect(third.result.content[0]!.text).toContain('report tool');
    expect(seen).toHaveLength(2);
    expect(seen.every(a => a.tab === 'agent-acme')).toBe(true);
  });

  it('tells the agent how many calls are left once few are', async () => {
    const handle = computerMcpHandler({ tab: 'agent-acme', maxCalls: 10, tools: [tool([])], stateDir: '/tmp/none', activity: '' });
    const call = (n: number) => handle({ jsonrpc: '2.0', id: n, method: 'tools/call', params: { name: 'browser_use', arguments: { action: 'observe' } } }) as Promise<Reply>;
    expect((await call(1)).result.content.map(c => c.text)).toHaveLength(1);
    const second = await call(2);
    expect(second.result.content.map(c => c.text)).toContain('8 computer tool calls left in this run. If a tool records your result (a report tool), call it before they run out; it does not use this budget.');
  });

  it('shares one budget with the other servers through the activity file, and marks each call start and end', async () => {
    const file = join(await mkdtemp(join(tmpdir(), 'cc-activity-')), 'activity');
    await writeFile(file, '+.+.');
    const seen: Array<Record<string, unknown>> = [];
    const handle = computerMcpHandler({ tab: 't', maxCalls: 3, tools: [tool(seen)], stateDir: '/tmp/none', activity: file });
    const call = (n: number) => handle({ jsonrpc: '2.0', id: n, method: 'tools/call', params: { name: 'browser_use', arguments: {} } }) as Promise<Reply>;
    expect((await call(1)).result.isError).toBe(false);
    expect((await call(2)).result.content[0]!.text).toContain('Call budget of 3 used');
    expect(parseActivity(await readFile(file, 'utf8'))).toEqual({ started: 3, finished: 3, inFlight: false });
  });

  it('binds its tab to the egress before the first call, once, and nothing for home', async () => {
    const bound: string[] = [];
    const seen: Array<Record<string, unknown>> = [];
    const handle = computerMcpHandler({ tab: 'agent-acme', maxCalls: 5, egress: 'prod', stateDir: '/tmp/none', tools: [tool(seen)], bindEgress: async (_dir, tab, egress) => { bound.push(`${tab}->${egress}`); } });
    for (const id of [1, 2]) await handle({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'browser_use', arguments: {} } });
    expect(bound).toEqual(['agent-acme->prod']);
    const home = computerMcpHandler({ tab: 'x', maxCalls: 5, egress: 'home', stateDir: '/tmp/none', tools: [tool(seen)], bindEgress: async () => { bound.push('home'); } });
    await home({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'browser_use', arguments: {} } });
    expect(bound).toEqual(['agent-acme->prod']);
  });

  it('never lets two calls at once both take the last call of the budget', async () => {
    const slow = (seen: unknown[]) => ({ name: 'browser_use', description: 'd', parameters: { type: 'object' }, run: async () => { seen.push(1); await new Promise(r => setTimeout(r, 20)); return { output: 'ok' }; } }) as never;
    const file = join(await mkdtemp(join(tmpdir(), 'cc-activity-')), 'activity');
    await writeFile(file, '');
    for (const activity of [file, undefined]) {
      const seen: unknown[] = [];
      const handle = computerMcpHandler({ tab: 't', maxCalls: 1, tools: [slow(seen)], stateDir: '/tmp/none', ...(activity ? { activity } : { activity: '' }) });
      const call = (n: number) => handle({ jsonrpc: '2.0', id: n, method: 'tools/call', params: { name: 'browser_use', arguments: {} } }) as Promise<Reply>;
      const results = await Promise.all([call(1), call(2), call(3)]);
      expect(seen).toHaveLength(1);
      expect(results.filter(r => r.result.isError)).toHaveLength(2);
    }
  });

  it('closes a popup that landed on a blocked address, and blanks the page in front, whatever the result shows', async () => {
    const seen: Array<Record<string, unknown>> = [];
    const page = (url: string) => { const p = { at: url, closed: false, url: () => p.at, isClosed: () => p.closed, close: async () => { p.closed = true; }, goto: async (to: string) => { p.at = to; } }; return p; };
    const front = page('https://acme.example/login');
    const popup = page('https://signin.aws.amazon.com/console');
    const handle = computerMcpHandler({ tab: 'agent-acme', maxCalls: 5, tools: [tool(seen, () => 'Page: https://acme.example/login')], stateDir: '/tmp/none', blockUrls: ['^https?://signin\\.aws\\.amazon\\.com'], blockMessage: 'Refused: no consoles.',
      tabPages: async () => ({ pages: [front, popup], current: front }) });
    const reply = await handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'browser_use', arguments: { action: 'click', target: 'Sign in with AWS' } } }) as Reply;
    expect(reply.result).toMatchObject({ isError: true, content: [{ text: 'Refused: no consoles.' }] });
    expect(popup.closed).toBe(true);
    expect(front.closed).toBe(false);
    front.at = 'https://signin.aws.amazon.com/x';
    await handle({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'browser_use', arguments: { action: 'observe' } } });
    expect(front.at).toBe('about:blank');
    expect(front.closed).toBe(false);
  });

  it('tries the egress bind again after it failed', async () => {
    let tries = 0;
    const seen: Array<Record<string, unknown>> = [];
    const handle = computerMcpHandler({ tab: 't', maxCalls: 5, egress: 'prod', stateDir: '/tmp/none', tools: [tool(seen)], bindEgress: async () => { tries++; if (tries === 1) throw new Error('tunnel down'); } });
    const call = (n: number) => handle({ jsonrpc: '2.0', id: n, method: 'tools/call', params: { name: 'browser_use', arguments: {} } }) as Promise<Reply>;
    expect((await call(1)).result.content[0]!.text).toContain('tunnel down');
    expect((await call(2)).result.isError).toBe(false);
    expect(tries).toBe(2);
    expect(seen).toHaveLength(1);
  });
});

it('preserves structured computer outcomes independently of display wording', async () => {
  const structuredContent = { kind: 'email-code', code: '123456' };
  const t = { name: 'account_use', description: 'd', parameters: {}, run: async () => ({ output: 'localized display', structuredContent }) } as never;
  const handle = computerMcpHandler({ tab: 't', maxCalls: 50, tools: [t], activity: '' });
  expect(await handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'account_use', arguments: {} } })).toMatchObject({ result: { structuredContent, content: [{ type: 'text', text: 'localized display' }] } });
});

it('scrubs structured secrets without breaking escaped JSON values', async () => {
  const secret = 'token"with\\escapes';
  registerSecret(secret);
  try {
    const t = { name: 'account_use', description: 'd', parameters: {}, run: async () => ({ output: 'ok', structuredContent: { nested: [secret], other: 'safe' } }) } as never;
    const handle = computerMcpHandler({ tab: 't', maxCalls: 1, tools: [t], stateDir: '/tmp/none', activity: '' });
    expect(await handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'account_use', arguments: {} } })).toMatchObject({ result: { isError: false, structuredContent: { nested: ['[secret hidden]'], other: 'safe' } } });
  } finally { forgetSecrets(); }
});

describe('callCeilingMs', () => {
  it('bounds a plain call at two minutes and lets waits and solves run longer', async () => {
    const { callCeilingMs } = await import('./computer-mcp.js');
    expect(callCeilingMs({ action: 'open' })).toBe(120_000);
    expect(callCeilingMs({ action: 'read_email_code', seconds: 900 })).toBe(960_000);
    expect(callCeilingMs({ action: 'human_check' })).toBe(600_000);
  });
});
