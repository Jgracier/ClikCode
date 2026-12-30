import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { readState } from '../session/state/read.js';
import { writeState } from '../session/state/write.js';
import type { AiHarnessAccount } from '../harness/definition.js';
import type { HarnessSession } from '../session/model.js';
import { COMPACT_REQUEST } from './compaction.js';
import { runSessionTurn } from './session-turn.js';

const codex = vi.hoisted(() => ({ run: vi.fn() }));
vi.mock('../commands/account.js', async (original) => ({ ...await original<typeof import('../commands/account.js')>(), accountSignedOutOnDisk: async () => false }));
vi.mock('../harness/transport/native/inspect.js', async (original) => ({
  ...await original<typeof import('../harness/transport/native/inspect.js')>(),
  ensureNativeHarness: async () => undefined,
  inspectNativeHarness: async () => ({ version: 'untested build' }),
}));
vi.mock('./vendor-session-attempt.js', async (original) => ({ ...await original<typeof import('./vendor-session-attempt.js')>(), runVendorSessionAttempt: codex.run }));

const id = 'codex-overflow';
const thread = 'old-codex-thread';
const overflow = new Error("Codex ran out of room in the model's context window. Start a new thread or clear earlier history before retrying.");
const old = 'oversized old answer '.repeat(30_000);
let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'cc-codex-overflow-'));
  vi.stubEnv('CLIKCODE_HOME', root);
  codex.run.mockReset();
  const state = await readState();
  state.accounts.push({ id: 'codex-test', provider: 'openai', label: 'Codex test', authKind: 'vendor-cli', models: ['test-model'], status: 'ready' } as AiHarnessAccount);
  const now = new Date().toISOString();
  state.sessions.push({
    id, conversationId: id, route: 'local', accountId: 'codex-test', provider: 'openai', model: 'test-model',
    nativeHarness: 'codex', nativeSessionId: thread, nativeThreadAccountId: 'codex-test', workspace: root,
    lastUsage: { contextUsed: 10_000, contextWindow: 258_400, at: now },
    createdAt: now, updatedAt: now, status: 'active', name: 'Test',
    messages: [
      { role: 'user', content: 'older request' }, { role: 'assistant', content: old },
      { role: 'user', content: 'recent request' }, { role: 'assistant', content: 'recent answer' },
    ],
  } as HarnessSession);
  await writeState(state);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

const stored = async () => (await readState({ transcripts: [id] })).sessions.find((s) => s.id === id)!;
const send = (prompt: string) => runSessionTurn({} as never, id, prompt);
function finishOnFreshThread() {
  codex.run.mockImplementationOnce(async ({ session, turnText, finalText, textReady, onSessionId }) => {
    await textReady;
    expect(session.nativeSessionId).toBeUndefined();
    const prompt = finalText?.() ?? turnText;
    expect(prompt).toContain('recent request');
    expect(prompt).toContain('next request');
    expect(prompt).not.toContain(old);
    await onSessionId('new-codex-thread');
    return { text: 'Recovered', nativeSessionId: 'new-codex-thread' };
  });
}

it('retries a context overflow on a fresh thread once, leaving the entire history intact', async () => {
  codex.run.mockImplementationOnce(async ({ session }) => {
    expect(session.nativeSessionId).toBe(thread);
    throw overflow;
  });
  finishOnFreshThread();
  await send('next request');
  expect(codex.run).toHaveBeenCalledTimes(2);
  const session = await stored();
  expect(session.nativeSessionId).toBe('new-codex-thread');
  expect(session.ownedThreads).toContain(`codex:${thread}`);
  expect(session.messages?.map(({ content }) => content)).toEqual(['older request', old, 'recent request', 'recent answer', 'next request', 'Recovered']);
});

it('falls back to a bounded rewrite when Codex cannot compact its native thread', async () => {
  codex.run.mockImplementationOnce(async ({ run, session }) => {
    expect(run.compaction).toBe(true);
    expect(session.nativeSessionId).toBe(thread);
    throw new Error(`Error running remote compact task: ${overflow.message}`);
  });
  await send(COMPACT_REQUEST);
  const compacted = await stored();
  expect(compacted.compaction?.rewrite).toBe(true);
  expect(compacted.pendingTurn).toBeUndefined();
  expect(compacted.messages?.[1]?.content).toBe(old);
  finishOnFreshThread();
  await send('next request');
  expect(codex.run).toHaveBeenCalledTimes(2);
  expect((await stored()).nativeSessionId).toBe('new-codex-thread');
});

it('does not loop when a fresh thread also overflows', async () => {
  codex.run.mockRejectedValue(overflow);
  await expect(send('next request')).rejects.toThrow(overflow.message);
  expect(codex.run).toHaveBeenCalledTimes(2);
});
