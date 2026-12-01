import { afterEach, expect, it, vi } from 'vitest';

const { input, closePage, release } = await vi.hoisted(async () => ({ input: new (await import('node:events')).EventEmitter(), closePage: vi.fn(async () => undefined), release: vi.fn(async () => undefined) }));
vi.mock('node:readline', () => ({ createInterface: () => input }));
vi.mock('../computer/browser.js', () => ({ closeComputerPage: closePage, releaseComputerBrowser: release }));
import { serveComputerMcp, STOP_DRAIN_MS } from './computer-mcp.js';

afterEach(() => { input.removeAllListeners(); vi.useRealTimers(); vi.restoreAllMocks(); });

it('aborts in-flight tool calls on EOF and cleans up even if a tool never settles', async () => {
  vi.useFakeTimers();
  vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  let signal: AbortSignal | undefined;
  const tool = { name: 'browser_use', description: 'd', parameters: {}, run: (_args: unknown, ctx: { signal: AbortSignal }) => { signal = ctx.signal; return new Promise(() => undefined); } } as never;
  const serving = serveComputerMcp({ tab: 'shutdown', maxCalls: 5, activity: '', stateDir: '/isolated', tools: [tool] });
  input.emit('line', JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'browser_use', arguments: { action: 'wait' } } }));
  await vi.advanceTimersByTimeAsync(0);
  expect(signal?.aborted).toBe(false);
  input.emit('close');
  await vi.advanceTimersByTimeAsync(STOP_DRAIN_MS);
  await serving;
  expect(signal?.aborted).toBe(true);
  expect(closePage).toHaveBeenCalledWith('/isolated', 'shutdown');
  expect(release).toHaveBeenCalledWith('/isolated');
});


it('releases browser connections even when page cleanup stalls', async () => {
  vi.useFakeTimers();
  closePage.mockImplementationOnce(() => new Promise(() => undefined));
  const serving = serveComputerMcp({ stateDir: '/isolated-cleanup', tab: 'cleanup', maxCalls: 5, tools: [] });
  input.emit('close');
  await vi.advanceTimersByTimeAsync(STOP_DRAIN_MS);
  await serving;
  expect(release).toHaveBeenCalledWith('/isolated-cleanup');
});
