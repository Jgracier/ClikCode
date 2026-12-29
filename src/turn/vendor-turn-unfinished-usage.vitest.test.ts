/** A vendor turn that does not complete still spent what its transport reported: the usage goes
 * into the invocation log once, with why the turn ended. Before, only a completed turn recorded
 * it, so a stopped or failed turn's tokens were lost. The vendor attempt is stubbed; the turn
 * driver, the accounts and the state store are real. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AiHarnessAccount } from '../harness/definition.js';
import type { HarnessSession } from '../session/model.js';
import { turnCancelledError } from '../agent/cancellation.js';
import { parkNativeThread } from '../session/native-thread.js';
import { readState } from '../session/state/read.js';
import { writeState } from '../session/state/write.js';

const attempt = vi.hoisted(() => ({ run: vi.fn() }));
const harness = vi.hoisted(() => ({ command: 'fakecli', provider: 'fake', displayName: 'Fake', transport: 'acp' as const, acp: { argv: [] } }));
const continuity = vi.hoisted(() => ({ coverage: vi.fn<() => { kind: 'unknown' } | { kind: 'behind'; missed: number }>(() => ({ kind: 'unknown' })) }));
vi.mock('../runtime/lazy-bridge.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../runtime/lazy-bridge.js')>(),
  localHarnessForProvider: () => harness,
  localHarnessForCommand: () => harness,
  harnessCanRunTurns: () => true,
  harnessSupportsImages: () => false,
  harnessLoginArgvForModel: () => undefined,
  harnessReplyError: () => undefined,
}));
vi.mock('../harness/transport/native/inspect.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../harness/transport/native/inspect.js')>(),
  ensureNativeHarness: async () => undefined,
}));
vi.mock('../session/discovery/cli-listing.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../session/discovery/cli-listing.js')>(), adoptListedNativeId: async () => false,
}));
vi.mock('../harness/transport/select.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../harness/transport/select.js')>(), sessionTurnTransport: () => 'acp',
}));
vi.mock('./turn-environment.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('./turn-environment.js')>(), turnEnvironment: () => ({}),
}));
vi.mock('./vendor-session-attempt.js', () => ({ runVendorSessionAttempt: attempt.run }));
vi.mock('./native-thread-continuity.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('./native-thread-continuity.js')>(),
  nativeThreadHoldsConversation: async () => true,
  nativeThreadCoverage: () => continuity.coverage(),
}));

const { sendVendorTurn } = await import('./vendor-turn.js');

const account: AiHarnessAccount = { id: 'acct-1', provider: 'fake', label: 'me', status: 'ready', models: [] } as unknown as AiHarnessAccount;

describe('a vendor turn that does not complete', () => {
  const previousHome = process.env.CLIKCODE_HOME;
  let home: string;
  beforeEach(async () => {
    continuity.coverage.mockReturnValue({ kind: 'unknown' });
    home = mkdtempSync(join(tmpdir(), 'cc-vendor-unfinished-'));
    process.env.CLIKCODE_HOME = home;
    const state = await readState();
    state.accounts.push(account);
    state.sessions.push({
      id: 's1', conversationId: 's1', route: 'local', accountId: 'acct-1', provider: 'fake', model: 'm1', effort: 'medium',
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', status: 'active', workspace: home,
      title: 'named', name: 'named', nameSource: 'user',
    } as HarnessSession);
    await writeState(state);
  });
  afterEach(() => {
    attempt.run.mockReset();
    if (previousHome === undefined) delete process.env.CLIKCODE_HOME;
    else process.env.CLIKCODE_HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
  });

  const turn = async (failure: Error): Promise<HarnessSession['id']> => {
    attempt.run.mockImplementation(async (input: { sharedObserver: { onUsage: (usage: object) => void } }) => {
      input.sharedObserver.onUsage({ input: 500, output: 10 });
      input.sharedObserver.onUsage({ input: 900, output: 25 });
      throw failure;
    });
    const state = await readState({ transcripts: ['s1'] });
    const session = state.sessions.find((item) => item.id === 's1')!;
    await expect(sendVendorTurn({
      state, session, account: state.accounts.find((item) => item.id === 'acct-1')!, model: 'm1', text: 'go',
      prepared: { images: [], textContext: '' } as never, turnText: 'go', startedAt: Date.now(), run: {},
    })).rejects.toThrow(failure.message);
    return session.id;
  };

  it('records a failed turn once, as an error, on the account it ran on', async () => {
    await turn(new Error('the vendor fell over'));
    const recorded = (await readState()).invocations.filter((item) => item.sessionId === 's1');
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({ accountId: 'acct-1', inputTokens: 900, outputTokens: 25, stopReason: 'error' });
  });

  it('records a stopped turn once, as stopped', async () => {
    await turn(turnCancelledError());
    const recorded = (await readState()).invocations.filter((item) => item.sessionId === 's1');
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({ accountId: 'acct-1', inputTokens: 900, outputTokens: 25, stopReason: 'stopped' });
  });

  it('does not commit the final answer while a shared private tool is pending', async () => {
    attempt.run.mockResolvedValue({ text: 'The model has finished speaking.' });
    const state = await readState({ transcripts: ['s1'] });
    const session = state.sessions.find((item) => item.id === 's1')!;
    let finishTool!: () => void;
    let reachedWait!: () => void;
    const waiting = new Promise<void>(resolve => { reachedWait = resolve; });
    const tool = new Promise<void>(resolve => { finishTool = resolve; });
    const prompter = new Proxy({
      waitForComputerTools: () => { reachedWait(); return tool; },
    }, { get: (target, key) => key in target ? target[key as keyof typeof target] : () => undefined });
    let ended = false;
    const completion = sendVendorTurn({
      state, session, account: state.accounts.find((item) => item.id === 'acct-1')!, model: 'm1', text: 'go',
      prepared: { images: [], textContext: '' } as never, turnText: 'go', startedAt: Date.now(),
      run: { prompter: prompter as never },
    }).then(() => { ended = true; });
    await waiting;
    expect(ended).toBe(false);
    expect(session.pendingTurn).toBeDefined();
    finishTool();
    await completion;
    expect(ended).toBe(true);
    expect(session.pendingTurn).toBeUndefined();
    expect(session.messages?.some(message => message.role === 'assistant' && message.content === 'The model has finished speaking.')).toBe(true);
  });

  it('takes up saved CLI history on ACP without asking the retired store to resume', async () => {
    const state = await readState({ transcripts: ['s1'] });
    const session = state.sessions.find((item) => item.id === 's1')!;
    session.nativeHarness = 'fakecli';
    session.nativeSessionId = 'retired-cli-thread';
    session.nativeThreadAccountId = 'acct-1';
    session.nativeTransport = 'structured-cli';
    session.messages = [
      { role: 'user', content: 'earlier prompt to keep' },
      { role: 'assistant', content: 'earlier answer to keep' },
    ];
    attempt.run.mockImplementationOnce(async (input: { turnText: string; session: HarnessSession }) => {
      expect(input.session.nativeSessionId).toBeUndefined();
      expect(input.turnText).toContain('earlier prompt to keep');
      expect(input.turnText).toContain('earlier answer to keep');
      return { isError: false, text: 'continued' };
    });
    await sendVendorTurn({
      state, session, account, model: 'm1', text: 'new request',
      prepared: { images: [], textContext: '' } as never, turnText: 'new request', startedAt: Date.now(), run: {},
    });
    expect(session.messages?.map((message) => message.content)).toEqual(expect.arrayContaining(['earlier prompt to keep', 'earlier answer to keep', 'continued']));
    expect(session.ownedThreads).toContain('fakecli:retired-cli-thread');
  });

  it('resumes the parked thread and appends every missed turn without replaying its existing prefix', async () => {
    const state = await readState({ transcripts: ['s1'] });
    const session = state.sessions.find((item) => item.id === 's1')!;
    session.nativeHarness = 'fakecli';
    session.nativeSessionId = 'parked-thread';
    session.nativeThreadAccountId = 'acct-1';
    session.nativeTransport = 'acp';
    session.messages = [
      { role: 'user', content: 'before the move' },
      { role: 'assistant', content: 'short answer before the move' },
    ];
    parkNativeThread(session);
    session.messages!.push(
      { role: 'user', content: 'the other provider request' },
      { role: 'assistant', content: 'large answer '.repeat(100) },
    );
    continuity.coverage.mockReturnValue({ kind: 'behind', missed: 2 });
    let prompt = '';
    let resumedThread: string | undefined;
    attempt.run.mockImplementation(async (input: { turnText: string; session: HarnessSession }) => {
      prompt = input.turnText;
      resumedThread = input.session.nativeSessionId;
      return { isError: false, text: 'continued' };
    });

    await sendVendorTurn({
      state, session, account: state.accounts.find((item) => item.id === 'acct-1')!, model: 'm1', text: 'continue the work',
      prepared: { images: [], textContext: '' } as never, turnText: 'continue the work', startedAt: Date.now(), run: {},
    });

    expect(resumedThread).toBe('parked-thread');
    expect(prompt).toContain('continue the work');
    expect(prompt).toContain('the other provider request');
    expect(prompt).toContain('large answer '.repeat(100));
    expect(prompt).not.toContain('before the move');
  });

});
