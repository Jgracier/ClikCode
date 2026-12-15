/** The computer tools' one connection to the chat's worker: every call shares it, a lost one is
 * opened again on the next call, and a worker from before calls without an attach is asked the old
 * way. The worker is a socket server speaking the frame protocol. */
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { encodeFrame, FrameDecoder, type ClientCommand } from '../worker/protocol.js';

const fake = vi.hoisted(() => ({ socketPath: '', attach: vi.fn() }));
vi.mock('../worker/client.js', () => ({
  workerForCommands: async (sessionId: string) => ({ sessionId, pid: 4242, token: 'tok', socketPath: fake.socketPath }),
  WorkerClient: { attach: fake.attach },
}));
vi.mock('./ai/harness.js', () => ({ resolveChat: async (chat: string) => chat }));

const { callWorkerTool, closeToolLines } = await import('./computer-tool-client.js');

let dir: string;
let server: Server;
let connections: Socket[];
let received: ClientCommand[];

/** A worker; `answers` false is one from before calls without an attach (it ignores them); 'takes' takes each call and
 * never finishes it (a call waiting on a person). */
function worker(answers: boolean | 'takes'): Promise<void> {
  connections = [];
  received = [];
  server = createServer((socket) => {
    connections.push(socket);
    const frames = new FrameDecoder();
    socket.on('data', (chunk) => {
      for (const message of frames.push(chunk)) {
        const command = message as ClientCommand;
        received.push(command);
        if (!answers || command.type !== 'computer-tool' || command.token !== 'tok') continue;
        socket.write(encodeFrame({ type: 'computer-tool-started', id: command.id }));
        if (answers === 'takes') continue;
        socket.write(encodeFrame({ type: 'computer-tool-result', id: command.id, ok: true, output: `did ${command.tool}` }));
      }
    });
  });
  return new Promise((resolve) => server.listen(fake.socketPath, () => resolve()));
}

const call = (tool: string) => callWorkerTool({ chat: 'chat-1', tool, args: {} });

describe('the computer tools\' connection to the worker', () => {
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cc-tool-line-'));
    fake.socketPath = join(dir, 'worker.sock');
    delete process.env.CLIKCODE_WORKER_PID;
  });
  afterEach(async () => {
    closeToolLines();
    fake.attach.mockReset();
    for (const socket of connections) socket.destroy();
    await new Promise((resolve) => server.close(() => resolve(undefined)));
    rmSync(dir, { recursive: true, force: true });
  });

  it('serves every call over one connection, without attaching', async () => {
    await worker(true);
    expect(await Promise.all([call('a'), call('b')])).toEqual([{ ok: true, output: 'did a' }, { ok: true, output: 'did b' }]);
    expect(await call('c')).toEqual({ ok: true, output: 'did c' });
    expect(connections).toHaveLength(1);
    expect(received.map((command) => command.type)).toEqual(['computer-tool', 'computer-tool', 'computer-tool']);
    expect(fake.attach).not.toHaveBeenCalled();
  });

  it('opens the connection again on the next call once it is lost', async () => {
    await worker(true);
    await call('a');
    connections[0]!.destroy();
    await vi.waitFor(() => expect(connections[0]!.destroyed).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await call('b')).toEqual({ ok: true, output: 'did b' });
    expect(connections).toHaveLength(2);
  });

  it('asks a worker that ignores a call without an attach the old way, and keeps doing so', async () => {
    await worker(false);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const attachedIds: string[] = [];
      fake.attach.mockImplementation(async () => {
        const client = Object.assign(new EventEmitter(), {
          send: (command: ClientCommand) => {
            if (command.type !== 'computer-tool') return;
            attachedIds.push(command.id);
            queueMicrotask(() => client.emit('event', { type: 'computer-tool-result', id: command.id, ok: true, output: `attached ${command.tool}` }));
          },
          close: vi.fn(),
        });
        return client;
      });
      const first = call('a');
      await vi.waitFor(() => expect(received).toHaveLength(1));
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await first).toEqual({ ok: true, output: 'attached a' });
      // Asked again under the same id: a worker that was only slow runs a call id once.
      expect(attachedIds[0]).toBe((received[0] as { id: string }).id);
      expect(await call('b')).toEqual({ ok: true, output: 'attached b' });
      // The second went straight to the old way: the line was not asked again.
      expect(received).toHaveLength(1);
      expect(fake.attach).toHaveBeenCalledTimes(2);
    } finally { vi.useRealTimers(); }
  });

  // 2026-12-09: the call was given up here after ten minutes but the line stayed open for the other calls, so the
  // worker never heard it: the call (a login question) ran on and the chat's finished turn waited on it for ever.
  it('tells the worker when it gives a taken call up after ten minutes, on the line it keeps open', async () => {
    await worker('takes');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const given = call('browser_use');
      const settled = given.catch((error: unknown) => error);
      await vi.waitFor(() => expect(received).toHaveLength(1));
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(await settled).toMatchObject({ message: 'The tool did not finish in time.' });
      const id = (received[0] as { id: string }).id;
      await vi.waitFor(() => expect(received).toContainEqual({ type: 'computer-tool-cancel', id, token: 'tok' }));
      expect(connections[0]!.destroyed).toBe(false);
    } finally { vi.useRealTimers(); }
  });

  // A private prompt waits on a person, who may take longer than ten minutes: each progress note restarts the limit, so the call
  // is given up only once it has gone silent.
  it('keeps waiting on a call that keeps saying it is still working', async () => {
    await worker('takes');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const given = call('browser_use');
      const settled = given.catch((error: unknown) => error);
      await vi.waitFor(() => expect(received).toHaveLength(1));
      const id = (received[0] as { id: string }).id;
      for (let i = 0; i < 3; i++) {
        await vi.advanceTimersByTimeAsync(9 * 60_000);
        connections[0]!.write(encodeFrame({ type: 'computer-tool-progress', id, note: 'waiting for the user' }));
      }
      await vi.advanceTimersByTimeAsync(9 * 60_000);
      expect(received.some((command) => command.type === 'computer-tool-cancel')).toBe(false);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(await settled).toMatchObject({ message: 'The tool did not finish in time.' });
      await vi.waitFor(() => expect(received).toContainEqual({ type: 'computer-tool-cancel', id, token: 'tok' }));
    } finally { vi.useRealTimers(); }
  });

  it('tells the worker when the agent withdraws a taken call', async () => {
    await worker('takes');
    const withdraw = new AbortController();
    const given = callWorkerTool({ chat: 'chat-1', tool: 'browser_use', args: {}, signal: withdraw.signal }).catch((error: unknown) => error);
    await vi.waitFor(() => expect(received).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 20)); // the worker said it took the call
    withdraw.abort();
    expect(await given).toMatchObject({ message: 'Stopped.' });
    const id = (received[0] as { id: string }).id;
    await vi.waitFor(() => expect(received).toContainEqual({ type: 'computer-tool-cancel', id, token: 'tok' }));
  });

  it('does not give up a call the worker has not yet said it took: it is asked again under the same id', async () => {
    await worker(false);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      fake.attach.mockImplementation(async () => {
        const client = Object.assign(new EventEmitter(), {
          send: (command: ClientCommand) => {
            if (command.type === 'computer-tool') queueMicrotask(() => client.emit('event', { type: 'computer-tool-result', id: command.id, ok: true, output: 'ok' }));
          },
          close: vi.fn(),
        });
        return client;
      });
      const first = call('a');
      await vi.waitFor(() => expect(received).toHaveLength(1));
      await vi.advanceTimersByTimeAsync(5_000);
      await first;
      expect(received.map((command) => command.type)).toEqual(['computer-tool']);
    } finally { vi.useRealTimers(); }
  });
});
