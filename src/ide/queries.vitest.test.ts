/** The editor's screens as data: conversation and account lists read the
 * state file the way the terminal's pickers do, and the bridge answers the
 * revision-2 requests without disturbing a running turn. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type Conf from 'conf';

const sessionCommand = vi.fn(async (id: string) => id);
const duringTurn = vi.fn(async () => ({ disposition: 'applied' }));
vi.mock('../tui/slash/handlers.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../tui/slash/handlers.js')>(),
  aiSessionCommand: sessionCommand,
}));
vi.mock('../tui/slash/queue.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../tui/slash/queue.js')>(),
  commandDuringTurn: duringTurn,
}));

const CODEX = {
  command: 'codex', displayName: 'Codex', provider: 'openai', binary: 'codex', localAuth: ['vendor-cli'], loginArgv: ['login'],
  profileEnv: 'CODEX_HOME',
};
vi.mock('../runtime/lazy-bridge.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../runtime/lazy-bridge.js')>(),
  localHarnessForProvider: (provider: string) => (provider === 'openai' ? CODEX : undefined),
  localHarnessForCommand: (command: string) => (command === 'codex' ? CODEX : undefined),
  allLocalHarnesses: () => [CODEX],
  harnessCanRunTurns: () => true,
  harnessTierRank: () => 0,
}));

const { accountList, chatSettings, conversationList, creditOf } = await import('./queries.js');
const { aiSettingsSetGlobal } = await import('../commands/ai/settings.js');
const { readState } = await import('../session/state/read.js');
const { writeState } = await import('../session/state/write.js');
const { publishAccountReading } = await import('../session/state/account-readings.js');
const { IdeBridge } = await import('./bridge.js');
const { IDE_PROTOCOL } = await import('./protocol-version.js');
const { ensureWorkersDirectory, takeConversation, writeWorkerRecord } = await import('../worker/registry.js');

const previousHome = process.env.CLIKCODE_HOME;
afterEach(() => {
  if (previousHome === undefined) delete process.env.CLIKCODE_HOME;
  else process.env.CLIKCODE_HOME = previousHome;
  sessionCommand.mockClear();
  duringTurn.mockClear();
});

const session = (id: string, extra: Record<string, unknown> = {}) => ({
  id, route: 'local', accountId: null, provider: 'openai', model: null, effort: 'medium', createdAt: '2026-09-01T00:00:00.000Z', updatedAt: '2026-09-01T00:00:00.000Z', status: 'closed', nativeHarness: 'codex', ...extra,
});

async function home(seed: { sessions?: unknown[]; accounts?: unknown[] }): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'clikcode-ide-queries-'));
  process.env.CLIKCODE_HOME = root;
  const state = await readState();
  state.accounts.push(...(seed.accounts ?? []) as typeof state.accounts);
  state.sessions.push(...(seed.sessions ?? []) as typeof state.sessions);
  await writeState(state);
  // Readings are published beside the index, as the usage probes do; writeState never stores them.
  for (const account of state.accounts) if (account.usage) await publishAccountReading(account);
}

describe('the conversation list', () => {
  it('lists each conversation once, as its latest chat, newest first, and leaves out empty and archived ones', async () => {
    await home({
      sessions: [
        session('old', { conversationId: 'root-a', updatedAt: '2026-09-02T00:00:00.000Z', messages: [{ role: 'user', content: 'fix the   login bug' }] }),
        session('handoff', { conversationId: 'root-a', parentSessionId: 'old', updatedAt: '2026-09-05T00:00:00.000Z', name: 'Login bug', messages: [{ role: 'user', content: 'fix it' }, { role: 'assistant', content: 'Done.' }] }),
        session('other', { conversationId: 'root-b', updatedAt: '2026-09-04T00:00:00.000Z', messages: [{ role: 'user', content: 'write tests for the parser' }] }),
        session('empty', { conversationId: 'root-c', updatedAt: '2026-09-06T00:00:00.000Z' }),
        session('archived', { conversationId: 'root-d', status: 'archived', updatedAt: '2026-09-07T00:00:00.000Z', messages: [{ role: 'user', content: 'x' }] }),
      ],
    });
    const rows = await conversationList(await readState(), 'other');
    // Both are older than 24 hours, so Past by recency: handoff (Sep 5) then other (Sep 4).
    expect(rows.map((row) => row.id)).toEqual(['handoff', 'other']);
    expect(rows[0]).toMatchObject({ title: 'Login bug', messages: 2, preview: 'fix it', current: false });
    // No name: the one title rule takes the first message's first words (session/title.ts), not the whole line.
    expect(rows[1]).toMatchObject({ current: true, activity: 'idle', title: 'write tests for the', provider: 'Codex' });
  });

  it('puts generating first, then Active (24h), then Past', async () => {
    const now = Date.now();
    await home({
      sessions: [
        session('past', {
          conversationId: 'p', status: 'active',
          updatedAt: new Date(now - 48 * 60 * 60 * 1000).toISOString(),
          messages: [{ role: 'user', content: 'old' }],
        }),
        session('active', {
          conversationId: 'a', status: 'active',
          updatedAt: new Date(now - 60 * 60 * 1000).toISOString(),
          messages: [{ role: 'user', content: 'recent' }],
        }),
      ],
    });
    const rows = await conversationList(await readState(), undefined);
    expect(rows.map((row) => row.id)).toEqual(['active', 'past']);
  });

  it('marks generating only from the transcript turn of a chat with a live worker', async () => {
    const now = new Date().toISOString();
    const turn = { prompt: 'fix the static', startedAt: now, updatedAt: now, outputStarted: true };
    const text = { messages: [{ role: 'user', content: 'go' }] };
    await home({
      sessions: [
        session('running', { conversationId: 'r', status: 'active', updatedAt: now, ...text, pendingTurn: turn }),
        session('crashed', { conversationId: 'c', status: 'active', updatedAt: now, ...text, pendingTurn: turn }),
        // An older build's index copy of a finished turn: ignored, not scrubbed.
        session('stale', { conversationId: 's', status: 'active', updatedAt: now, ...text, listTurn: { startedAt: now, prompt: 'go' } }),
      ],
    });
    await ensureWorkersDirectory();
    // Only the worker's own mark says a turn executes now: `stale` has a live worker and none.
    for (const id of ['running', 'stale']) {
      await writeWorkerRecord({ sessionId: id, pid: process.pid, socketPath: join(process.env.CLIKCODE_HOME!, `${id}.sock`), token: 't', installationId: 'install', build: 'test', startedAt: now, ...(id === 'running' ? { runningTurn: { since: now } } : {}) });
      await takeConversation(id, 'worker');
    }
    const rows = await conversationList(await readState({ transcripts: [] }), undefined);
    const by = new Map(rows.map((row) => [row.id, row.activity]));
    expect(by.get('running')).toBe('working');
    expect(by.get('stale')).toBe('idle');
    expect(by.get('crashed')).toBeUndefined();
    expect(rows[0]?.id).toBe('running');
    // What the row's state is read from: the turn, not a pace word.
    expect(rows[0]).toMatchObject({ turn: { startedAt: now, activeAt: now } });
    // Its request joins the messages only when the turn ends: until then the row still says it as the last thing asked.
    expect(rows[0]?.preview).toBe('fix the static');
    expect(rows[0]).not.toHaveProperty('needsYou');
  });

  it('says a conversation needs you while its worker records an approval waiting', async () => {
    const now = new Date().toISOString();
    await home({
      sessions: [session('asking', {
        conversationId: 'q', status: 'active', updatedAt: now, messages: [{ role: 'user', content: 'deploy it' }],
        pendingTurn: { prompt: 'deploy it', startedAt: now, updatedAt: now, outputStarted: true },
      })],
    });
    await ensureWorkersDirectory();
    await writeWorkerRecord({
      sessionId: 'asking', pid: process.pid, socketPath: join(process.env.CLIKCODE_HOME!, 'asking.sock'), token: 't', installationId: 'install', build: 'test', startedAt: now,
      awaitingApproval: { title: 'Run make release', since: now },
    });
    await takeConversation('asking', 'worker');
    const rows = await conversationList(await readState(), undefined);
    expect(rows[0]).toMatchObject({ id: 'asking', needsYou: true, preview: 'deploy it' });
    expect(rows[0]).not.toHaveProperty('model');
  });
});

describe('the account list', () => {
  it('shows usage the account last published while it still holds, and what is wrong with an account', async () => {
    const future = new Date(Date.now() + 3_600_000).toISOString();
    await home({
      accounts: [
        { id: 'work', provider: 'openai', label: 'work@example.com', authKind: 'vendor-cli', models: [], status: 'ready', credentialRef: 'native:codex',
          usage: { at: new Date().toISOString(), label: '5h 40% left', windows: [{ name: '5h', usedPct: 60, resetsAt: future }] } },
        { id: 'home', provider: 'openai', label: 'home@example.com', authKind: 'vendor-cli', models: [], status: 'needs_login', credentialRef: 'native:codex' },
      ],
      sessions: [session('s1', { accountId: 'work', status: 'active' })],
    });
    const state = await readState();
    const list = await accountList(state, state.sessions[0], false);
    const work = list.accounts.find((account) => account.id === 'work')!;
    expect(work).toMatchObject({ current: true, providerName: 'Codex', usage: { label: '5h 40% left', windows: [{ name: '5h', usedPct: 60 }] } });
    expect(list.accounts.find((account) => account.id === 'home')).toMatchObject({ problem: 'reauth', current: false });
    expect(list.accounts.find((account) => account.id === 'home')!.actions).toContain('reauthenticate');
    expect(list.addable.some((item) => item.provider === 'codex')).toBe(true);
  });

  it('names the provider the chat runs on, which the menu titles, lists and adds to', async () => {
    // The account still points at another provider's account: the chat's own
    // harness decides, so Add account cannot target a provider the title
    // does not name.
    await home({
      accounts: [{ id: 'g', provider: 'xai', label: 'me@example.com', authKind: 'vendor-cli', models: [], status: 'ready', credentialRef: 'native:grok' }],
      sessions: [session('s1', { accountId: 'g' }), session('s2', { route: 'gateway', nativeHarness: undefined })],
    });
    const state = await readState();
    expect((await accountList(state, state.sessions.find((item) => item.id === 's1'), false)).chat).toEqual({ provider: 'codex', name: 'Codex' });
    expect((await accountList(state, state.sessions.find((item) => item.id === 's2'), false)).chat).toBeUndefined();
  });
});

describe('the Gateway credit', () => {
  it('reads the balance in whichever unit the Gateway states it', () => {
    expect(creditOf({ unlimited: true })).toEqual({ unlimited: true });
    expect(creditOf({ unlimited: false, allowed: true, balanceMicroUsd: '12500000' })).toEqual({ unlimited: false, allowed: true, balanceUsd: 12.5 });
    expect(creditOf({ balanceCents: 250, autoTopUpEnabled: true })).toEqual({ unlimited: false, balanceUsd: 2.5, autoTopUp: true });
    expect(creditOf({ unlimited: false, balance_micro_usd: '12450000', auto_top_up: { enabled: true } })).toEqual({ unlimited: false, balanceUsd: 12.45, autoTopUp: true });
  });
});

describe('the bridge\'s revision-2 requests', () => {
  const bridgeFor = () => {
    const sent: Array<Record<string, unknown>> = [];
    const bridge = new IdeBridge({} as Conf, { send: (message) => { sent.push(message as unknown as Record<string, unknown>); } });
    const inner = bridge as unknown as { sessionId?: string; workerTurnRunning: boolean; emitSession(): Promise<void>; work: Promise<void> };
    inner.emitSession = async () => undefined;
    const result = async (requestId: string) => {
      for (let i = 0; i < 50 && !sent.some((item) => item.requestId === requestId); i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
      return sent.find((item) => item.requestId === requestId);
    };
    return { bridge, inner, sent, result };
  };

  it('announces its revision, and refuses a query it does not know rather than answering another', async () => {
    const { bridge, sent, result } = bridgeFor();
    bridge.start();
    for (const timer of (bridge as unknown as { timers: NodeJS.Timeout[] }).timers) clearInterval(timer);
    expect(sent[0]).toMatchObject({ type: 'ready', revision: IDE_PROTOCOL.revision });
    bridge.handle({ type: 'query', requestId: 'q', query: 'nonsense' as never });
    expect(await result('q')).toMatchObject({ ok: false, error: 'unknown query "nonsense"' });
  });

  it('applies a setting with the command the picker ends in, and mid-turn as a typed one would be', async () => {
    const { bridge, inner, result } = bridgeFor();
    inner.sessionId = 's1';
    bridge.handle({ type: 'choose', requestId: 'a', choice: { kind: 'effort', value: 'high' } });
    expect(await result('a')).toMatchObject({ ok: true });
    expect(sessionCommand).toHaveBeenCalledWith('s1', '/effort high');
    inner.workerTurnRunning = true;
    bridge.handle({ type: 'choose', requestId: 'b', choice: { kind: 'permissions', value: 'auto' } });
    expect(await result('b')).toMatchObject({ ok: true });
    expect(duringTurn).toHaveBeenCalledWith('s1', '/permissions auto');
    expect(bridge.quietOutput).toBe(0);
  });

  it('sets the global send mode with /send, the terminal control, mid-turn too', async () => {
    const { bridge, inner, result } = bridgeFor();
    inner.sessionId = 's1';
    inner.workerTurnRunning = true;
    bridge.handle({ type: 'choose', requestId: 'c', choice: { kind: 'send', mode: 'queue' } });
    expect(await result('c')).toMatchObject({ ok: true });
    expect(duringTurn).toHaveBeenCalledWith('s1', '/send queue');
  });

  it('answers this computer\'s send mode and sets it with no chat open: an editor choosing its own for a chat on another machine', async () => {
    const root = await mkdtemp(join(tmpdir(), 'clikcode-ide-send-'));
    const before = process.env.CLIKCODE_HOME;
    process.env.CLIKCODE_HOME = root;
    try {
      const { bridge, result } = bridgeFor();
      bridge.handle({ type: 'query', requestId: 'q1', query: 'send-mode' });
      expect(await result('q1')).toMatchObject({ ok: true, data: 'steer' });
      bridge.handle({ type: 'choose', requestId: 'c1', choice: { kind: 'send', mode: 'queue' } });
      expect(await result('c1')).toMatchObject({ ok: true });
      // No chat was open: nothing went through one.
      expect(duringTurn).not.toHaveBeenCalledWith(expect.anything(), '/send queue');
      bridge.handle({ type: 'query', requestId: 'q2', query: 'send-mode' });
      expect(await result('q2')).toMatchObject({ ok: true, data: 'queue' });
    } finally {
      if (before === undefined) delete process.env.CLIKCODE_HOME; else process.env.CLIKCODE_HOME = before;
      await rm(root, { recursive: true, force: true });
    }
  });

  it('says nothing in the chat about a rename made in the conversations list', async () => {
    const { bridge, inner, result } = bridgeFor();
    inner.sessionId = 's1';
    let quietWhileRenaming = 0;
    sessionCommand.mockImplementationOnce(async (id: string) => { quietWhileRenaming = bridge.quietOutput; return id; });
    bridge.handle({ type: 'choose', requestId: 'r', choice: { kind: 'conversation', action: 'rename', sessionId: 's2', name: 'Plans' } });
    expect(await result('r')).toMatchObject({ ok: true });
    expect(sessionCommand).toHaveBeenCalledWith('s2', '/rename Plans');
    expect(quietWhileRenaming, 'its "Renamed to" confirmation is the list itself').toBe(1);
    expect(bridge.quietOutput).toBe(0);
  });

  it('tells an open conversations list when the state changes, and stops when the last one closes', async () => {
    const { bridge, sent } = bridgeFor();
    const root = await mkdtemp(join(tmpdir(), 'clikcode-ide-watch-'));
    process.env.CLIKCODE_HOME = root;
    await mkdir(join(root, 'sessions'));
    const changes = () => sent.filter((item) => item.type === 'conversations-changed').length;
    const waitFor = async (ok: () => boolean) => {
      for (let i = 0; i < 200 && !ok(); i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
      return ok();
    };
    bridge.handle({ type: 'watch-conversations', on: true });
    bridge.handle({ type: 'watch-conversations', on: true });
    await writeFile(join(root, 'sessions', 's1.json'), '{}');
    expect(await waitFor(() => changes() > 0)).toBe(true);
    bridge.handle({ type: 'watch-conversations', on: false });
    expect((bridge as unknown as { listWatch?: unknown }).listWatch).toBeDefined();
    bridge.handle({ type: 'watch-conversations', on: false });
    expect((bridge as unknown as { listWatch?: unknown }).listWatch).toBeUndefined();
    const after = changes();
    await writeFile(join(root, 'index.json'), '{}');
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(changes()).toBe(after);
  });

  it('offers the editor no terminal-only command, and says so when one is typed', async () => {
    await home({ sessions: [session('s1', { status: 'active' })] });
    const { bridge, inner, sent, result } = bridgeFor();
    inner.sessionId = 's1';
    bridge.handle({ type: 'query', requestId: 'c', query: 'slash-commands' });
    const commands = ((await result('c'))!.data as Array<{ command: string }>).map((row) => row.command);
    expect(commands).toContain('/copy');
    for (const name of ['/select', '/redraw', '/exit']) expect(commands).not.toContain(name);
    bridge.handle({ type: 'send', text: '/select' });
    for (let i = 0; i < 100 && !sent.some((item) => item.type === 'notice'); i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
    expect(sent.find((item) => item.type === 'notice')).toMatchObject({ message: expect.stringContaining('/select is for the terminal') });
  });

  it('lists ClikCode\'s own commands with no chat open, without opening one', async () => {
    await home({ sessions: [] });
    const { bridge, inner, result } = bridgeFor();
    bridge.handle({ type: 'query', requestId: 'c', query: 'slash-commands' });
    const answer = (await result('c'))!;
    expect(answer.ok).toBe(true);
    const commands = (answer.data as Array<{ command: string }>).map((row) => row.command);
    expect(commands).toContain('/copy');
    expect(commands).not.toContain('/exit');
    expect(inner.sessionId).toBeUndefined();
  });

  it('copies on the editor\'s clipboard when the editor says it can', async () => {
    await home({ sessions: [session('s1', { status: 'active', messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'the answer' }] })] });
    const { bridge, inner, sent } = bridgeFor();
    inner.sessionId = 's1';
    (inner as unknown as { features: ReadonlySet<string> }).features = new Set(['copy']);
    bridge.handle({ type: 'send', text: '/copy' });
    for (let i = 0; i < 100 && !sent.some((item) => item.type === 'copy'); i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
    expect(sent.find((item) => item.type === 'copy')).toEqual({ type: 'copy', text: 'the answer' });
  });

  it('walks /search mention by mention with the editor\'s keys', async () => {
    const { bridge, inner, sent } = bridgeFor();
    inner.sessionId = 's1';
    const screen = (bridge as unknown as { searchScreen(): import('../tui/slash/search-browse.js').MentionScreen }).searchScreen();
    screen.showMention({ id: 's1' } as never, { messageIndex: 3, occurrence: 1, words: ['parser'], status: 'mention 2 of 4' });
    const key = screen.mentionKey();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(sent.find((item) => item.type === 'search')).toEqual({ type: 'search', focus: { sessionId: 's1', messageIndex: 3, occurrence: 1, words: ['parser'], status: 'mention 2 of 4' } });
    bridge.handle({ type: 'search-key', key: 'previous' });
    expect(await key).toBe('previous');
    screen.endMention();
    expect(sent.at(-1)).toEqual({ type: 'search' });
  });

  it('records a provider change while a turn is running', async () => {
    await home({ sessions: [] });
    const { bridge, inner, result } = bridgeFor();
    inner.sessionId = 's1';
    inner.workerTurnRunning = true;
    bridge.handle({ type: 'choose', requestId: 'p', choice: { kind: 'provider', provider: 'codex' } });
    const answer = await result('p');
    expect(answer?.error ?? '').not.toMatch(/turn is running/);
    expect(answer).toMatchObject({ ok: false, error: expect.stringContaining('was not found') });
  });

  it('applies an account change while a turn is running', async () => {
    const { bridge, inner, result } = bridgeFor();
    inner.sessionId = 's1';
    inner.workerTurnRunning = true;
    bridge.handle({ type: 'choose', requestId: 'k', choice: { kind: 'account', accountId: 'acct-2' } });
    expect(await result('k')).toMatchObject({ ok: true });
    expect(duringTurn).toHaveBeenCalledWith('s1', '/accounts use acct-2');
  });
});

describe('the send setting the editor shows', () => {
  it('is the global one /send sets: steer on a fresh install, then whatever the terminal chose', async () => {
    await home({ sessions: [session('s1')] });
    const read = async () => {
      const state = await readState();
      return (await chatSettings(state, state.sessions.find((item) => item.id === 's1')!)).send;
    };
    expect(await read()).toBe('steer');
    await aiSettingsSetGlobal('send', 'queue', false);
    expect(await read()).toBe('queue');
    await aiSettingsSetGlobal('send', 'steer', false);
    expect(await read()).toBe('steer');
  });
});
