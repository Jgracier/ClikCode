/** A scripted send reaches the conversation through its worker when one is
 * running, and holds the conversation when it runs the turn itself.
 *
 * Real spawned workers on real sockets, running ClikCode's own agent against
 * a local HTTP server that speaks the Gateway's chat protocol. */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import Conf from 'conf';
import { readState } from '../session/state/read.js';
import { writeState } from '../session/state/write.js';
import type { HarnessSession } from '../session/model.js';
import { WorkerClient } from './client.js';
import { readWorkerRecord } from './registry.js';
import type { WorkerEvent } from './protocol.js';
import { EventEmitter } from 'node:events';
import { answerSinceLastPrompt, sendScriptedTurn } from './scripted-send.js';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const distEntry = join(repoRoot, 'dist', 'index.js');
const ENV_KEYS = ['HOME', 'CLIKCODE_HOME', 'CLIKCODE_WORKER_ENTRY', 'XDG_CONFIG_HOME', 'CLIKCODE_GATEWAY_URL_OVERRIDE'] as const;
const savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

let root: string | undefined;
let server: Server | undefined;
const clients: WorkerClient[] = [];
const workerPids: number[] = [];
/** Model requests in arrival order: the last user message, and how to answer. */
const requests: { prompt: string; answer: (text: string) => void }[] = [];
const arrived: (() => void)[] = [];

beforeAll(async () => {
  process.env.CLIKCODE_WORKER_ENTRY = distEntry;
}, 30_000);

afterAll(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const client of clients.splice(0)) client.close();
  // Waited out before the directory goes: a worker shutting down still
  // writes its state, and would recreate the directory in /tmp.
  for (const pid of workerPids.splice(0)) {
    try { process.kill(pid, 'SIGTERM'); } catch { continue; }
    for (let waited = 0; waited < 5_000; waited += 50) {
      try { process.kill(pid, 0); } catch { break; }
      await new Promise((resolveWait) => setTimeout(resolveWait, 50));
    }
  }
  server?.closeAllConnections();
  await new Promise((resolveClose) => (server ? server.close(resolveClose) : resolveClose(undefined)));
  server = undefined;
  requests.splice(0);
  if (root) await rm(root, { recursive: true, force: true });
  root = undefined;
});

function answer(res: ServerResponse, text: string): void {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const frame of [
    { choices: [{ index: 0, delta: { content: text }, finish_reason: null }] },
    { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
  ]) res.write(`data: ${JSON.stringify(frame)}\n\n`);
  res.end();
}

/** The request after `count` have arrived. */
async function request(count: number, timeoutMs = 20_000): Promise<(typeof requests)[number]> {
  const deadline = Date.now() + timeoutMs;
  while (requests.length < count) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for model request ${count}`);
    await new Promise<void>((resolveWait) => { arrived.push(resolveWait); setTimeout(resolveWait, 50); });
  }
  return requests[count - 1]!;
}

async function gatewaySession(): Promise<HarnessSession> {
  root = await mkdtemp(join(tmpdir(), 'clikcode-scripted-send-'));
  process.env.HOME = join(root, 'user');
  process.env.CLIKCODE_HOME = join(root, 'home');
  process.env.XDG_CONFIG_HOME = join(root, 'config');
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      if (req.method !== 'POST' || req.url !== '/v1/chat/completions') { res.writeHead(404).end('{}'); return; }
      const body = JSON.parse(raw) as { messages: { role: string; content?: unknown }[] };
      const last = body.messages.filter((message) => message.role === 'user').at(-1);
      requests.push({ prompt: JSON.stringify(last?.content ?? ''), answer: (text) => answer(res, text) });
      for (const wake of arrived.splice(0)) wake();
    });
  });
  await new Promise<void>((resolveListen) => server!.listen(0, '127.0.0.1', resolveListen));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  process.env.CLIKCODE_GATEWAY_URL_OVERRIDE = url;
  await mkdir(join(root, 'user'), { recursive: true });
  await mkdir(join(root, 'config', 'clikcode'), { recursive: true });
  await writeFile(join(root, 'config', 'clikcode', 'auth.json'), JSON.stringify({ apiUrl: url, apiKey: 'test-key' }));
  const workspace = join(root, 'work');
  await mkdir(workspace, { recursive: true });
  const state = await readState();
  const now = new Date().toISOString();
  const session = {
    id: randomUUID(), conversationId: randomUUID(), route: 'gateway', accountId: null, provider: 'gateway', model: null,
    effort: 'platform-managed', permissionMode: 'bypass', createdAt: now, updatedAt: now, status: 'active',
    workspace, title: 'test conversation', nameSource: 'user', gatewayConfirmed: true,
  } as HarnessSession;
  state.sessions.push(session);
  await writeState(state);
  return session;
}

const config = (): Conf => new Conf({ projectName: 'clikcode', configFileMode: 0o600 });
const stored = async (id: string): Promise<HarnessSession> => (await readState()).sessions.find((item) => item.id === id)!;

describe('a scripted send', () => {
  it('goes through a running worker, queued behind the turn a window is running', async () => {
    const session = await gatewaySession();
    const window = await WorkerClient.attach(session.id);
    clients.push(window);
    workerPids.push((await readWorkerRecord(session.id))!.pid);
    const windowTurnEnded = new Promise<void>((resolveEnd) => {
      window.on('event', (event: WorkerEvent) => { if (event.type === 'waiting-stop') resolveEnd(); });
    });
    window.send({ type: 'submit', text: 'the window asks first', echo: true });
    const first = await request(1);

    const printed: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => { printed.push(String(chunk)); return true; });
    const scripted = sendScriptedTurn(config(), session.id, 'the script asks second');
    // Queued durably, and nothing sent into the running turn.
    for (let tries = 0; !(await stored(session.id)).queuedTurns?.length; tries++) {
      if (tries > 200) throw new Error('the scripted message was never queued');
      await new Promise((resolveWait) => setTimeout(resolveWait, 25));
    }
    expect((await stored(session.id)).queuedTurns?.map((item) => item.text)).toEqual(['the script asks second']);
    expect(requests).toHaveLength(1);

    first.answer('first answer');
    await windowTurnEnded;
    const second = await request(2);
    expect(second.prompt).toContain('the script asks second');
    second.answer('second answer');
    await scripted;

    const saved = await stored(session.id);
    expect(saved.pendingTurn).toBeUndefined();
    expect(saved.queuedTurns ?? []).toEqual([]);
    expect(saved.messages?.map((message) => message.content)).toEqual([
      'the window asks first', 'first answer', 'the script asks second', 'second answer',
    ]);
    expect(printed.join('')).toContain('second answer');
  }, 60_000);

  it('with no worker, starts one and runs through it, so what the turn leaves running has an owner', async () => {
    const session = await gatewaySession();
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const warned: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => { warned.push(String(chunk)); return true; });
    const scripted = sendScriptedTurn(config(), session.id, 'nobody else is here');
    const asked = await request(1);
    const worker = await readWorkerRecord(session.id);
    expect(worker, 'a worker runs it').toBeDefined();
    expect(worker!.pid).not.toBe(process.pid);
    // Ended and waited out in afterEach: a worker still exiting writes its compile cache into the
    // test home while it is removed (ENOTEMPTY).
    workerPids.push(worker!.pid);
    asked.answer('done here');
    await scripted;
    expect((await stored(session.id)).messages?.map((message) => message.content)).toEqual(['nobody else is here', 'done here']);
    // This Gateway serves no /mcp: the turn runs without its tools and says
    // nothing about it, on stderr or anywhere else (the lifecycle log has it).
    expect(warned.join('')).not.toMatch(/MCP server/);
  }, 60_000);

  it('follows the vendor background turn that answers it, and prints both answers', async () => {
    const session = await gatewaySession();
    const fake = Object.assign(new EventEmitter(), {
      initialEvent: undefined, sent: [] as unknown[],
      send(message: unknown) { this.sent.push(message); }, close() { fake.emit('close'); },
    });
    vi.spyOn(WorkerClient, 'attachExisting').mockResolvedValue(fake as unknown as WorkerClient);
    const printed: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => { printed.push(String(chunk)); return true; });
    let ended = false;
    const scripted = sendScriptedTurn(config(), session.id, 'run the agents').then(() => { ended = true; });
    await new Promise((resolveWait) => setTimeout(resolveWait, 20));
    fake.emit('event', { type: 'waiting-start', message: 'working', prompt: 'run the agents', turn: { turnId: 'own', sendId: (fake.sent.find((m) => (m as {type: string}).type === 'submit') as {sendId: string}).sendId } });
    const saved = await readState();
    saved.sessions.find((item) => item.id === session.id)!.messages = [
      { turnId: 'own', role: 'user', content: 'run the agents' }, { turnId: 'own', role: 'assistant', content: 'six agents launched' },
    ];
    await writeState(saved);
    fake.emit('event', { type: 'waiting-stop' });
    // The worker starts the background turn in the same tick it ends this one.
    fake.emit('event', { type: 'waiting-start', message: 'background', vendorWork: true, turn: { turnId: 'own' } });
    await new Promise((resolveWait) => setTimeout(resolveWait, 600));
    expect(ended, 'still following the background turn').toBe(false);
    const later = await readState();
    const held = later.sessions.find((item) => item.id === session.id)!;
    held.messages = [...(held.messages ?? []), { turnId: 'own', role: 'assistant', content: 'COLLECTED 24' }];
    await writeState(later);
    fake.emit('event', { type: 'waiting-stop' });
    await scripted;
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
    expect(printed.join('')).toContain('six agents launched');
    expect(printed.join('')).toContain('COLLECTED 24');
    expect(printed.filter((line) => line.includes('"session"')), 'one answer printed').toHaveLength(1);
  }, 30_000);

  it('finishes its background answer when a newer foreground turn takes over', async () => {
    const session = await gatewaySession();
    const sent: Array<{ type: string; sendId?: string }> = [];
    const fake = Object.assign(new EventEmitter(), { initialEvent: undefined, send(message: { type: string; sendId?: string }) { sent.push(message); }, close() {} });
    vi.spyOn(WorkerClient, 'attachExisting').mockResolvedValue(fake as unknown as WorkerClient);
    const printed: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => { printed.push(String(chunk)); return true; });
    const running = sendScriptedTurn(config(), session.id, 'own');
    await vi.waitFor(() => expect(sent.some((message) => message.type === 'submit')).toBe(true));
    const sendId = sent.find((message) => message.type === 'submit')!.sendId!;
    fake.emit('event', { type: 'waiting-start', message: 'working', turn: { turnId: 'own', sendId } });
    const state = await readState({ transcripts: [session.id] });
    state.sessions.find((s) => s.id === session.id)!.messages = [
      { role: 'user', content: 'own', id: sendId, turnId: 'own' },
      { role: 'assistant', content: 'own answer', turnId: 'own' },
    ];
    await writeState(state);
    fake.emit('event', { type: 'waiting-stop', turn: { turnId: 'own', sendId } });
    fake.emit('event', { type: 'waiting-start', message: 'background', vendorWork: true, turn: { turnId: 'own' } });
    fake.emit('event', { type: 'waiting-start', message: 'working', turn: { turnId: 'foreign', sendId: 'other' } });
    await running;
    expect((JSON.parse(printed.join('')) as { text: string }).text).toBe('own answer');
  });

  it('ends when no background turn follows', async () => {
    const session = await gatewaySession();
    const fake = Object.assign(new EventEmitter(), { initialEvent: undefined, send() {}, close() { fake.emit('close'); } });
    vi.spyOn(WorkerClient, 'attachExisting').mockResolvedValue(fake as unknown as WorkerClient);
    const printed: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => { printed.push(String(chunk)); return true; });
    const scripted = sendScriptedTurn(config(), session.id, 'hello');
    await new Promise((resolveWait) => setTimeout(resolveWait, 20));
    fake.emit('event', { type: 'waiting-start', message: 'working', prompt: 'hello' });
    fake.emit('event', { type: 'waiting-stop' });
    await scripted;
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
    expect(printed.filter((line) => line.includes('"session"')), 'one answer printed').toHaveLength(1);
  }, 30_000);

  it('follows its turn on a new connection when the worker lets its window go, instead of saying the worker exited', async () => {
    const session = await gatewaySession();
    const fake = () => { const sent: unknown[] = []; const emitter: EventEmitter & { initialEvent?: unknown; sent: unknown[]; send(message: unknown): void; close(): void } = Object.assign(new EventEmitter(), { initialEvent: undefined as unknown, sent, send(message: unknown) { sent.push(message); }, close() { emitter.emit('close'); } }); return emitter; };
    const first = fake();
    const second = fake();
    second.initialEvent = { type: 'snapshot', session: { id: session.id }, live: { prompt: 'long task', text: '', waitingLabel: '', activities: [], plan: [] } };
    const attach = vi.spyOn(WorkerClient, 'attachExisting').mockResolvedValueOnce(first as unknown as WorkerClient).mockResolvedValueOnce(second as unknown as WorkerClient);
    const printed: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => { printed.push(String(chunk)); return true; });
    let failure: unknown;
    const scripted = sendScriptedTurn(config(), session.id, 'long task').catch((error: unknown) => { failure = error; });
    await new Promise((resolveWait) => setTimeout(resolveWait, 20));
    first.emit('event', { type: 'waiting-start', message: 'working', prompt: 'long task' });
    // The worker destroys the window's socket: a close with no shutdown event and no reason.
    first.emit('close');
    await new Promise((resolveWait) => setTimeout(resolveWait, 50));
    expect(failure, 'not reported as the worker exiting').toBeUndefined();
    expect(attach).toHaveBeenCalledTimes(2);
    const saved = await readState();
    saved.sessions.find((item) => item.id === session.id)!.messages = [{ role: 'user', content: 'long task' }, { role: 'assistant', content: 'done at last' }];
    await writeState(saved);
    second.emit('event', { type: 'waiting-stop' });
    await scripted;
    expect(failure).toBeUndefined();
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
    expect(printed.join('')).toContain('done at last');
    expect(second.sent.filter((message) => (message as { type: string }).type === 'detach')).toHaveLength(1);
  }, 30_000);

  /** A fake attached client that records what the send gives the worker. */
  const recording = (initialEvent?: unknown) => {
    const sent: Array<{ type: string; sendId?: string; origin?: unknown }> = [];
    const client: EventEmitter & { initialEvent?: unknown; send(message: unknown): void; close(): void } = Object.assign(new EventEmitter(), {
      initialEvent,
      send(message: unknown) { sent.push(message as never); },
      close() { client.emit('close'); },
    });
    return { client, sent, submitted: () => sent.find((m) => m.type === 'submit') };
  };
  const tick = (ms = 30) => new Promise((resolveWait) => setTimeout(resolveWait, ms));

  it('ends when its own turn and its follow window are over, though a later turn with the same words runs', async () => {
    const session = await gatewaySession();
    const { client, submitted } = recording();
    vi.spyOn(WorkerClient, 'attachExisting').mockResolvedValue(client as unknown as WorkerClient);
    let ended = false;
    const scripted = sendScriptedTurn(config(), session.id, 'check the release').then(() => { ended = true; });
    await tick();
    const sendId = submitted()!.sendId!;
    expect(sendId).toBeTruthy();
    client.emit('event', { type: 'waiting-start', message: 'working', prompt: 'check the release', turn: { sendId } });
    client.emit('event', { type: 'waiting-stop' });
    client.emit('event', { type: 'waiting-start', message: 'working', prompt: 'check the release', turn: { turnId: 'later', sendId: 'other' } });
    await scripted;
    expect(ended).toBe(true);
  }, 30_000);

  it('does not take another turn with the same words as its own: no cancel on abort, and no end by it', async () => {
    const session = await gatewaySession();
    const { client, sent } = recording();
    vi.spyOn(WorkerClient, 'attachExisting').mockResolvedValue(client as unknown as WorkerClient);
    const abort = new AbortController();
    let failure: unknown;
    const scripted = sendScriptedTurn(config(), session.id, 'check the release', abort.signal).catch((error: unknown) => { failure = error; });
    await tick();
    // Another sender's turn with the very same words (the worker names it by its own ids).
    client.emit('event', { type: 'waiting-start', message: 'working', prompt: 'check the release', turn: { sendId: 'someone-else' } });
    await tick();
    abort.abort();
    await tick();
    expect(sent.some((m) => m.type === 'cancel'), 'a send only ever cancels its own turn').toBe(false);
    // The send ends on its own abort, with the other turn left running.
    await scripted;
    expect(failure).toBeDefined();
    expect(sent.some((m) => m.type === 'cancel')).toBe(false);
  }, 30_000);

  it('cancels its own turn on abort', async () => {
    const session = await gatewaySession();
    const { client, sent, submitted } = recording();
    vi.spyOn(WorkerClient, 'attachExisting').mockResolvedValue(client as unknown as WorkerClient);
    const abort = new AbortController();
    const scripted = sendScriptedTurn(config(), session.id, 'check the release', abort.signal).catch(() => undefined);
    await tick();
    client.emit('event', { type: 'waiting-start', message: 'working', prompt: 'check the release', turn: { turnId: 'owned-turn', sendId: submitted()!.sendId } });
    abort.abort();
    await tick();
    expect(sent.find((m) => m.type === 'cancel')).toMatchObject({ target: { turnId: 'owned-turn', sendId: submitted()!.sendId } });
    client.emit('event', { type: 'waiting-stop', stopped: true });
    await scripted;
  }, 30_000);

  it('returns this turn rather than a newer prompt and answer saved before the result is read', async () => {
    const session = await gatewaySession();
    const { client, submitted } = recording();
    vi.spyOn(WorkerClient, 'attachExisting').mockResolvedValue(client as unknown as WorkerClient);
    const printed: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => { printed.push(String(chunk)); return true; });
    const scripted = sendScriptedTurn(config(), session.id, 'own request');
    await tick();
    const sendId = submitted()!.sendId!;
    client.emit('event', { type: 'waiting-start', message: 'working', prompt: 'own request', turn: { turnId: 'own', sendId } });
    const saved = await readState({ transcripts: [session.id] });
    saved.sessions.find((s) => s.id === session.id)!.messages = [
      { id: sendId, turnId: 'own', role: 'user', content: 'own request' },
      { turnId: 'own', role: 'assistant', content: 'OWN ANSWER' },
      { turnId: 'foreign', role: 'user', content: 'a later request' },
      { turnId: 'foreign', role: 'assistant', content: 'FOREIGN ANSWER' },
    ];
    await writeState(saved);
    client.emit('event', { type: 'waiting-stop', turn: { turnId: 'own', sendId } });
    client.emit('event', { type: 'waiting-start', message: 'working', turn: { turnId: 'foreign', sendId: 'other' } });
    await scripted;
    const result = JSON.parse(printed.join('')) as { text: string };
    expect(result.text).toBe('OWN ANSWER');
  });

  it('settles a rejection before waiting-start, by the submit id', async () => {
    const session = await gatewaySession();
    const { client, submitted } = recording();
    vi.spyOn(WorkerClient, 'attachExisting').mockResolvedValue(client as unknown as WorkerClient);
    const scripted = sendScriptedTurn(config(), session.id, 'reject me').catch((error: unknown) => error);
    await tick();
    client.emit('event', { type: 'submit-rejected', message: 'Cannot accept', sendId: submitted()!.sendId });
    expect(await scripted).toMatchObject({ message: 'Cannot accept' });
  });

  it('reattaches to a foreign turn without keeping cancellation ownership', async () => {
    const session = await gatewaySession();
    const first = recording();
    const second = recording({ type: 'snapshot', session, live: { text: '', waitingLabel: 'working', turn: { turnId: 'foreign', sendId: 'someone-else' } } });
    vi.spyOn(WorkerClient, 'attachExisting').mockResolvedValueOnce(first.client as unknown as WorkerClient).mockResolvedValue(second.client as unknown as WorkerClient);
    const abort = new AbortController();
    const scripted = sendScriptedTurn(config(), session.id, 'own task', abort.signal).catch(() => undefined);
    await tick();
    first.client.emit('event', { type: 'waiting-start', message: 'working', prompt: 'own task', turn: { turnId: 'own', sendId: first.submitted()!.sendId } });
    first.client.emit('close');
    await tick();
    abort.abort();
    await scripted;
    expect(second.sent.some((m) => m.type === 'cancel')).toBe(false);
  });

  it('on a worker that does not name turns, takes the first turn with its words and not a later one', async () => {
    const session = await gatewaySession();
    const { client, sent } = recording();
    vi.spyOn(WorkerClient, 'attachExisting').mockResolvedValue(client as unknown as WorkerClient);
    const abort = new AbortController();
    const scripted = sendScriptedTurn(config(), session.id, 'check the release', abort.signal).catch(() => undefined);
    await tick();
    client.emit('event', { type: 'waiting-start', message: 'working', prompt: 'check the release' });
    client.emit('event', { type: 'waiting-stop' });
    await scripted;
    expect(sent.some((m) => m.type === 'cancel')).toBe(false);
  }, 30_000);

  it('still says so when the worker really is gone: it cannot be reached again', async () => {
    const session = await gatewaySession();
    const first = Object.assign(new EventEmitter(), { initialEvent: undefined, send() {}, close() { first.emit('close'); } });
    vi.spyOn(WorkerClient, 'attachExisting').mockResolvedValueOnce(first as unknown as WorkerClient).mockResolvedValue(undefined);
    let failure: unknown;
    const scripted = sendScriptedTurn(config(), session.id, 'long task').catch((error: unknown) => { failure = error; });
    await new Promise((resolveWait) => setTimeout(resolveWait, 20));
    first.emit('event', { type: 'waiting-start', message: 'working', prompt: 'long task' });
    first.emit('close');
    await scripted;
    expect(String((failure as Error).message)).toContain('worker could not be reached');
    expect(String((failure as Error).message)).not.toContain('worker exited');
  }, 30_000);

  it('answers with every assistant message after the last prompt', () => {
    expect(answerSinceLastPrompt([
      { role: 'user', content: 'a' }, { role: 'assistant', content: 'old' }, { role: 'user', content: 'b' },
      { role: 'assistant', content: 'one' }, { role: 'assistant', content: ' ' }, { role: 'assistant', content: 'two' },
    ])).toBe('one\n\ntwo');
    expect(answerSinceLastPrompt([{ role: 'user', content: 'b' }])).toBe('');
  });
});


it('returns its durable answer when the worker shuts down after saving but before waiting-stop', async () => {
  const session = await gatewaySession();
  const sent: Array<{ type: string; sendId?: string }> = [];
  const client = Object.assign(new EventEmitter(), { initialEvent: undefined, send(message: { type: string; sendId?: string }) { sent.push(message); }, close() {} });
  vi.spyOn(WorkerClient, 'attachExisting').mockResolvedValue(client as unknown as WorkerClient);
  const printed: string[] = [];
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => { printed.push(String(chunk)); return true; });
  const running = sendScriptedTurn(config(), session.id, 'own shutdown request');
  await vi.waitFor(() => expect(sent.some((message) => message.type === 'submit')).toBe(true));
  const sendId = sent.find((message) => message.type === 'submit')!.sendId!;
  client.emit('event', { type: 'waiting-start', message: 'working', turn: { turnId: 'saved-own', sendId } });
  const state = await readState({ transcripts: [session.id] });
  state.sessions.find((s) => s.id === session.id)!.messages = [
    { role: 'user', id: sendId, turnId: 'saved-own', content: 'own shutdown request' },
    { role: 'assistant', turnId: 'saved-own', content: 'durable answer' },
  ];
  await writeState(state);
  client.emit('event', { type: 'shutdown', reason: 'new build' });
  await running;
  expect((JSON.parse(printed.join('')) as { text: string }).text).toBe('durable answer');
});
