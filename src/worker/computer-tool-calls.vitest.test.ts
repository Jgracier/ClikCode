import { EventEmitter } from 'node:events';
import type { Socket } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import { ToolCalls, type ToolCallResult } from './computer-tool-calls.js';

const socket = (): Socket => Object.assign(new EventEmitter(), { destroyed: false }) as unknown as Socket;

describe('a computer tool call asked for twice', () => {
  it('runs once; the repeat hears the same result, during the run or after it', async () => {
    const heard: Array<[Socket, string, string?]> = [];
    const calls = new ToolCalls((to, event) => heard.push([to, event.type, 'output' in event ? event.output : undefined]));
    let runs = 0;
    let finish!: (result: ToolCallResult) => void;
    const run = (): Promise<ToolCallResult> => { runs++; return new Promise(resolve => { finish = resolve; }); };
    const first = socket(), second = socket(), late = socket();
    calls.take(first, 'call-1', run);
    calls.take(second, 'call-1', run);
    expect(runs).toBe(1);
    finish({ ok: true, output: 'created one key' });
    await new Promise(resolve => setTimeout(resolve, 0));
    calls.take(late, 'call-1', run);
    expect(runs).toBe(1);
    expect(heard.filter(([, type]) => type === 'computer-tool-result').map(([to, , output]) => [to, output])).toEqual([[first, 'created one key'], [second, 'created one key'], [late, 'created one key']]);
  });

  it('is stopped only when every caller waiting on it has gone', async () => {
    const calls = new ToolCalls(() => undefined);
    let signal!: AbortSignal;
    const a = socket(), b = socket();
    calls.take(a, 'call-2', s => { signal = s; return new Promise(() => undefined); });
    calls.take(b, 'call-2', () => { throw new Error('ran twice'); });
    a.emit('close');
    expect(signal.aborted).toBe(false);
    b.emit('close');
    expect(signal.aborted).toBe(true);
  });
});


it('keeps completion pending through human input and saving the result', async () => {
  vi.useFakeTimers();
  try {
    const calls = new ToolCalls(() => undefined);
    let answer!: () => void;
    let save!: () => void;
    calls.take(socket(), 'private-card', async () => {
      await new Promise<void>(resolve => { answer = resolve; });
      await new Promise<void>(resolve => { save = resolve; });
      return { ok: true, output: 'Saved card' };
    });
    let completed = false;
    const completion = calls.settled().then(() => { completed = true; });
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(completed).toBe(false);
    answer();
    await vi.advanceTimersByTimeAsync(0);
    expect(completed).toBe(false);
    save();
    await completion;
    expect(completed).toBe(true);
    await calls.settled();
  } finally { vi.useRealTimers(); }
});

it('allows Stop to end the wait even if a tool never answers', async () => {
  const calls = new ToolCalls(() => undefined);
  const caller = socket();
  calls.take(caller, 'private-card', () => new Promise(() => undefined));
  const stop = new AbortController();
  const completion = calls.settled(stop.signal);
  stop.abort();
  await expect(completion).rejects.toMatchObject({ code: 'ERR_TURN_CANCELLED' });
  caller.emit('close');
});

/** 2026-12-09: a sub-agent's browser_use asked for login.amd.com details; the MCP server gave the call up after ten
 * minutes but kept its one connection open for its other calls, so the call never stopped, its question stayed open,
 * and the chat's finished turn waited on it for 1 h 6 min (and every later browser call queued behind it). */
describe('a call its caller gave up while keeping its connection', () => {
  it('is stopped, its private prompt closes, and the finished turn no longer waits on it', async () => {
    const calls = new ToolCalls(() => undefined);
    const line = socket();
    let questionClosed = false;
    calls.take(line, 'amd-login', (signal) => new Promise((resolve) => {
      // A private prompt waiting on the person: it ends only when they answer or the call is stopped.
      signal.addEventListener('abort', () => { questionClosed = true; resolve({ ok: false, output: 'Stopped.' }); }, { once: true });
    }));
    let completed = false;
    const completion = calls.settled().then(() => { completed = true; });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(completed).toBe(false);
    calls.release(line, 'amd-login');
    await completion;
    expect(questionClosed).toBe(true);
    expect(line.listenerCount('close')).toBeGreaterThan(0); // the connection itself was never closed
  });

  it('is not waited on even when the run ignores being stopped', async () => {
    const calls = new ToolCalls(() => undefined);
    const line = socket();
    calls.take(line, 'stuck', () => new Promise(() => undefined));
    calls.release(line, 'stuck');
    await expect(calls.settled()).resolves.toBeUndefined();
  });

  it('runs on while another caller still waits on it, and only that caller\'s give-up counts', async () => {
    const calls = new ToolCalls(() => undefined);
    const a = socket(), b = socket();
    let signal!: AbortSignal;
    let finish!: (result: ToolCallResult) => void;
    calls.take(a, 'shared', (s) => { signal = s; return new Promise((resolve) => { finish = resolve; }); });
    calls.take(b, 'shared', () => { throw new Error('ran twice'); });
    calls.release(a, 'shared');
    calls.release(a, 'shared'); // a second give-up from the same caller is not another caller's
    expect(signal.aborted).toBe(false);
    let completed = false;
    const completion = calls.settled().then(() => { completed = true; });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(completed).toBe(false);
    finish({ ok: true, output: 'done' });
    await completion;
    calls.release(b, 'shared'); // after the result: nothing to stop
    expect(signal.aborted).toBe(false);
  });

  it('ignores a give-up from a connection that never waited on the call', () => {
    const calls = new ToolCalls(() => undefined);
    let signal!: AbortSignal;
    calls.take(socket(), 'mine', (s) => { signal = s; return new Promise(() => undefined); });
    calls.release(socket(), 'mine');
    calls.release(socket(), 'unknown');
    expect(signal.aborted).toBe(false);
  });
});
