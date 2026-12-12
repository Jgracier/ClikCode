import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const connectOverCDP = vi.hoisted(() => vi.fn(async () => { throw new Error('probe only'); }));
vi.mock('playwright-core', () => ({ chromium: { connectOverCDP } }));

const { computerPage } = await import('./browser.js');
const { writeHostStatus } = await import('./browser-launch.js');
let dir: string;
beforeEach(async () => {
  connectOverCDP.mockClear();
  dir = await mkdtemp(join(tmpdir(), 'browser-ready-'));
  await mkdir(join(dir, 'computer', 'chrome'), { recursive: true });
  await writeFile(join(dir, 'computer', 'chrome', 'DevToolsActivePort'), '12345\n');
});
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

it.each(['starting', 'installing', 'failed'] as const)('does not attach to a live %s host even when Chrome published a port', async state => {
  await writeHostStatus(dir, { pid: process.pid, state });
  await expect(computerPage(dir)).rejects.toThrow('browser is closed');
  expect(connectOverCDP).not.toHaveBeenCalled();
});

it('connects after the same host announces that initialization finished', async () => {
  await writeHostStatus(dir, { pid: process.pid, state: 'starting' });
  await expect(computerPage(dir)).rejects.toThrow('browser is closed');
  await writeHostStatus(dir, { pid: process.pid, state: 'running' });
  await expect(computerPage(dir)).rejects.toThrow('browser is closed');
  expect(connectOverCDP).toHaveBeenCalledExactlyOnceWith('http://127.0.0.1:12345', { timeout: 8_000 });
});

it('does not let a dead host status prevent a connection to its replacement', async () => {
  await writeHostStatus(dir, { pid: 2 ** 30, state: 'starting' });
  await expect(computerPage(dir)).rejects.toThrow('browser is closed');
  expect(connectOverCDP).toHaveBeenCalledOnce();
});

it('surfaces a failed readiness write rather than leaving a live host permanently starting', async () => {
  const blocked = join(dir, 'file');
  await writeFile(blocked, 'not a directory');
  await expect(writeHostStatus(blocked, { pid: process.pid, state: 'running' }, { required: true })).rejects.toThrow();
});
