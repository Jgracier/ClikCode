/** A chat whose turn is over while the vendor still runs a command it started: a message typed into it starts a
 * turn, and the lists say what it waits on. A real spawned worker driving a real child that speaks ACP. */
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { readState } from '../session/state/read.js';
import { writeState } from '../session/state/write.js';
import { livePendingTurns, liveWorkers, sessionActivity } from '../session/liveness.js';
import { writeCustomAcpConfig } from '../harness/custom-acp.js';
import type { HarnessSession } from '../session/model.js';
import { WorkerClient } from './client.js';
import { listWorkerRecords, readWorkerRecord } from './registry.js';
import type { WorkerEvent } from './protocol.js';

const ENV_KEYS = ['HOME', 'CLIKCODE_HOME', 'CLIKCODE_WORKER_ENTRY', 'XDG_CONFIG_HOME'] as const;
const saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
let root: string | undefined;
const clients: WorkerClient[] = [];

/** Its first prompt starts a command that never ends and answers; every later one answers with the prompt's text. */
const AGENT = `
  const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n');
  const update = (u) => send({ method: 'session/update', params: { sessionId: 's1', update: u } });
  const say = (text) => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
  let n = 0; let buf = '';
  process.stdin.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\\n')) >= 0) { const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
    if (m.method === 'initialize') send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
    else if (m.method === 'session/new' || m.method === 'session/load') send({ id: m.id, result: { sessionId: 's1' } });
    else if (m.method === 'session/prompt') {
      if (n++ === 0) { update({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'watch the release', kind: 'execute', status: 'in_progress' }); say('STARTED'); }
      else say('GOT ' + m.params.prompt.map((part) => part.text ?? '').join(' '));
      send({ id: m.id, result: { stopReason: 'end_turn' } });
    }
    else if (m.id !== undefined && m.method) send({ id: m.id, result: {} });
  } });
`;

afterAll(() => { for (const key of ENV_KEYS) { if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key]; } });

const gone = (pid: number): boolean => { try { process.kill(pid, 0); return false; } catch { return true; } };
afterEach(async () => {
  for (const client of clients.splice(0)) client.close();
  const pids = root ? (await listWorkerRecords().catch(() => [])).map((record) => record.pid) : [];
  for (const pid of pids) { try { process.kill(pid, 'SIGTERM'); } catch { /* already gone */ } }
  await expect.poll(() => pids.every(gone), { timeout: 15_000 }).toBe(true);
  if (root) await rm(root, { recursive: true, force: true, maxRetries: 10 });
  root = undefined;
});

function until(client: WorkerClient, done: (event: WorkerEvent) => boolean): Promise<WorkerEvent[]> {
  const seen: WorkerEvent[] = [];
  return new Promise((resolve, reject) => {
    const finish = (settle: () => void): void => { clearTimeout(timer); client.off('event', onEvent); settle(); };
    const timer = setTimeout(() => finish(() => reject(new Error(`timed out; saw ${JSON.stringify(seen.map((event) => (event.type === 'turn-error' || event.type === 'note' ? event.message : event.type)))}`))), 20_000);
    const onEvent = (event: WorkerEvent): void => { seen.push(event); if (done(event)) finish(() => resolve(seen)); };
    client.on('event', onEvent);
  });
}

/** A chat whose first turn ended and left its command running, shown to the window as background work. */
async function chatLeftWaiting(): Promise<{ session: HarnessSession; client: WorkerClient }> {
  root = await mkdtemp(join(tmpdir(), 'clikcode-background-send-'));
  process.env.HOME = root;
  process.env.CLIKCODE_HOME = join(root, 'home');
  process.env.XDG_CONFIG_HOME = join(root, 'config');
  process.env.CLIKCODE_WORKER_ENTRY = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'dist', 'index.js');
  await mkdir(process.env.CLIKCODE_HOME, { recursive: true });
  const workspace = join(root, 'work');
  await mkdir(workspace);
  await writeCustomAcpConfig([{ command: 'fakeacp', binary: process.execPath, argv: ['-e', AGENT], displayName: 'Fake', provider: 'acp:fakeacp' }]);
  const state = await readState();
  const now = new Date().toISOString();
  const session = {
    id: randomUUID(), conversationId: randomUUID(), route: 'local', accountId: 'acct', provider: 'acp:fakeacp', nativeHarness: 'fakeacp', model: 'fake-model',
    effort: 'auto', permissionMode: 'bypass', createdAt: now, updatedAt: now, status: 'active', workspace, title: 'test', nameSource: 'user',
  } as unknown as HarnessSession;
  state.accounts.push({ id: 'acct', provider: 'acp:fakeacp', harness: 'fakeacp', label: 'Fake', authKind: 'vendor-cli', credentialRef: 'native:fakeacp', models: ['fake-model'], status: 'ready', createdAt: now, updatedAt: now } as unknown as (typeof state.accounts)[number]);
  state.sessions.push(session);
  await writeState(state);
  const client = await WorkerClient.attach(session.id);
  clients.push(client);
  await client.initialSnapshot;
  const waiting = until(client, (event) => event.type === 'waiting-start' && event.vendorWork === true);
  client.send({ type: 'submit', text: 'start it', echo: true });
  await waiting;
  return { session, client };
}

describe('a chat that only waits on background work', () => {
  it.each(['steer', 'queue'] as const)('starts a turn for a message typed into it (%s)', async (mode) => {
    const { session, client } = await chatLeftWaiting();
    let began = false;
    const answered = until(client, (event) => {
      began ||= event.type === 'waiting-start' && event.prompt === 'what now?';
      return began && event.type === 'waiting-stop';
    });
    client.send({ type: 'steer', text: 'what now?', id: 'm1', mode });
    expect(await answered).toContainEqual(expect.objectContaining({ type: 'submission', id: 'm1', disposition: 'queued' }));
    const stored = (await readState({ transcripts: [session.id] })).sessions.find((item) => item.id === session.id)!;
    expect(stored.queuedTurns ?? []).toEqual([]);
    expect(stored.messages?.at(-1)?.content).toContain('GOT what now?');
  }, 60_000);

  it('is recorded as background work, not as a running turn', async () => {
    const { session } = await chatLeftWaiting();
    await expect.poll(async () => (await readWorkerRecord(session.id))?.background, { timeout: 5_000 }).toBeTruthy();
    expect((await readWorkerRecord(session.id))?.runningTurn).toBeUndefined();
    const workers = await liveWorkers();
    const pending = await livePendingTurns([session], workers.isLive, workers.background, workers.runningTurn);
    expect(sessionActivity(session, workers.isLive, pending.get(session.id), workers.isOpen, workers.runningTurn, workers.background)).toBe('working');
  }, 60_000);
});
