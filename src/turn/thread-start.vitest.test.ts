/** The one start path: a native-thread writer where there is one that takes
 * the installed vendor build, the transfer everywhere else. */
import { describe, expect, it } from 'vitest';
import { BYTES_PER_TOKEN } from '../agent/token-measure.js';
import type { AiLocalHarnessDefinition } from '../harness/definition.js';
import type { HarnessSession } from '../session/model.js';
import { canonicalRecord } from '../session/canonical.js';
import type { NativeThreadWriteContext, NativeThreadWriter } from '../session/discovery/stores.js';
import { nativeThreadBudget, newestTurnsThatFit, rememberStatelessRoute, startConversationThread, type ThreadStartInput } from './thread-start.js';
import { failoverPromptRequest } from './failover-prompt.js';

const harness = { command: 'fake', provider: 'fake', displayName: 'Fake' } as AiLocalHarnessDefinition;
const now = '2026-10-04T00:00:00.000Z';
const record = canonicalRecord({
  id: 's1', route: 'local', accountId: null, provider: 'anthropic', model: 'opus', nativeHarness: 'claude', effort: 'high',
createdAt: now, updatedAt: now, status: 'active', workspace: '/w',
  messages: [{ role: 'user', content: 'rename the parser' }, { role: 'assistant', content: 'Renamed it.' }],
} as HarnessSession);

function fakeWriter(behaviour: { ok?: boolean; result?: 'id' | 'none' | 'throw' } = {}) {
  const seen: NativeThreadWriteContext[] = [];
  const writer: NativeThreadWriter = {
    testedVersions: ['1.2.3'],
    versionOk: (context) => behaviour.ok ?? context.version === '1.2.3',
    write: async (_record, context) => {
      seen.push(context);
      if (behaviour.result === 'throw') throw new Error('disk full');
      return behaviour.result === 'none' ? undefined : { nativeId: 'native-1' };
    },
  };
  return { writer, seen };
}

const input = (fields: Partial<ThreadStartInput>): ThreadStartInput => ({
  record, request: 'now run the tests', interrupted: false, harness, workspace: '/w',
  environment: { HOME: '/profiles/fake-2' }, model: 'm1', version: async () => '1.2.3', ...fields,
});

describe('startConversationThread', () => {
  it('writes the native thread and sends only the request when a writer takes this build', async () => {
    const { writer, seen } = fakeWriter();
    const start = await startConversationThread(input({ writer }));
    expect(start).toEqual({ kind: 'native', written: { nativeId: 'native-1' }, prompt: 'now run the tests', omitted: 0 });
    // Written in the taking-over account's profile, for this workspace and model.
    expect(seen).toEqual([{ harness, workspace: '/w', environment: { HOME: '/profiles/fake-2' }, model: 'm1', version: '1.2.3' }]);
  });

  it('writes no provider-boundary note into the vendor thread when the conversation came from another provider', async () => {
    const written: Array<{ user: string }[]> = [];
    const writer: NativeThreadWriter = {
      testedVersions: ['1.2.3'], versionOk: () => true,
      write: async (rec) => { written.push(rec.turns); return { nativeId: 'native-1' }; },
    };
    await startConversationThread(input({ writer }));
    expect(written).toHaveLength(1);
    expect(written[0]!.some((turn) => turn.user.includes('the following turns ran on'))).toBe(false);
  });

  it('transfers when there is no writer', async () => {
    const start = await startConversationThread(input({}));
    expect(start.kind).toBe('transfer');
    expect(start.prompt).toContain('<message role="user">\nrename the parser\n</message>');
    expect(failoverPromptRequest(start.prompt)).toBe('now run the tests');
  });

  it('transfers, without writing, when the installed build is not one the writer was verified on', async () => {
    const { writer, seen } = fakeWriter();
    const reasons: string[] = [];
    const start = await startConversationThread(input({ writer, version: async () => '2.0.0', onFallback: (reason) => reasons.push(reason) }));
    expect(start.kind).toBe('transfer');
    expect(seen).toEqual([]);
    expect(reasons[0]).toContain('2.0.0');
  });

  it('carries history without invoking a writer for a retired session store', async () => {
    const { writer, seen } = fakeWriter();
    writer.transport = 'structured-cli';
    const start = await startConversationThread(input({ writer, acceptsTransport: (transport) => transport === 'acp' }));
    expect(start).toMatchObject({ kind: 'transfer', prompt: expect.stringContaining('rename the parser') });
    expect(seen).toEqual([]);
  });

  it('transfers when the writer declines or fails', async () => {
    for (const result of ['none', 'throw'] as const) {
      const { writer, seen } = fakeWriter({ result });
      const start = await startConversationThread(input({ writer }));
      expect(start.kind).toBe('transfer');
      expect(seen).toHaveLength(1);
    }
  });

  it('transfers, without writing, when the model runs behind a provider that keeps no history', async () => {
    // Goose on claude-code: its thread is forgotten after every turn, and a
    // written thread resumed there would reach a model that never sees it.
    const goose = {
      command: 'goose', provider: 'goose', displayName: 'Goose', modelProviderSeparator: '/',
      turn: { output: 'json-lines', statelessProviders: ['claude-code'] },
    } as unknown as AiLocalHarnessDefinition;
    const { writer, seen } = fakeWriter();
    const reasons: string[] = [];
    const start = await startConversationThread(input({ writer, harness: goose, model: 'claude-code/sonnet', onFallback: (reason) => reasons.push(reason) }));
    expect(start.kind).toBe('transfer');
    expect(start.prompt).toContain('<message role="user">\nrename the parser\n</message>');
    expect(seen).toEqual([]);
    expect(reasons[0]).toContain('keeps no history');
    // Another provider on the same harness keeps its history: written.
    expect((await startConversationThread(input({ writer, harness: goose, model: 'anthropic/sonnet' }))).kind).toBe('native');
  });

  it('treats OpenClaw statelessRoute providers as keeping no history', async () => {
    const claw = {
      command: 'openclaw', provider: 'openclaw', displayName: 'OpenClaw', modelProviderSeparator: '/',
      turn: { output: 'json', statelessRoute: { path: ['meta'], values: ['claude-cli'] } },
    } as unknown as AiLocalHarnessDefinition;
    const { writer, seen } = fakeWriter();
    const start = await startConversationThread(input({ writer, harness: claw, model: 'claude-cli/claude-opus-4-7' }));
    expect(start.kind).toBe('transfer');
    expect(seen).toEqual([]);
  });

  it('carries the conversation once a turn has shown the route keeps no history, whatever the model is called', async () => {
    // OpenClaw's own default: `anthropic/...`, answered through the claude program.
    const claw = {
      command: 'openclaw', provider: 'openclaw', displayName: 'OpenClaw', modelProviderSeparator: '/',
      turn: { output: 'json', statelessRoute: { path: ['meta'], values: ['claude-cli'] } },
    } as unknown as AiLocalHarnessDefinition;
    const model = 'anthropic/claude-opus-5';
    const first = fakeWriter();
    expect((await startConversationThread(input({ writer: first.writer, harness: claw, model }))).kind).toBe('native');
    const session: { statelessRoutes?: string[] } = {};
    rememberStatelessRoute(session, claw, model);
    rememberStatelessRoute(session, claw, model);
    expect(session.statelessRoutes).toEqual(['openclaw:anthropic/claude-opus-5']);
    const { writer, seen } = fakeWriter();
    const start = await startConversationThread(input({ writer, harness: claw, model, session }));
    expect(start.kind).toBe('transfer');
    expect(seen).toEqual([]);
    // Another model of the same chat is not assumed to share the route.
    expect((await startConversationThread(input({ writer: fakeWriter().writer, harness: claw, model: 'openai/gpt-6', session }))).kind).toBe('native');
  });

  it('writes nothing for a conversation with no turns', async () => {
    const { writer, seen } = fakeWriter();
    const start = await startConversationThread(input({ writer, record: { ...record, turns: [] } }));
    expect(start.kind).toBe('transfer');
    expect(seen).toEqual([]);
  });

  it('sizes the transfer to the receiving model and to argv', async () => {
    const wide = await startConversationThread(input({ contextWindow: 1_000_000 }));
    const argv = await startConversationThread(input({ contextWindow: 1_000_000, argvLimit: 96 * 1024 }));
    expect(wide.kind === 'transfer' && wide.budget).toBe(1024 * 1024);
    expect(argv.kind === 'transfer' && argv.budget).toBe(92 * 1024);
  });
});

// A whole conversation written regardless overflowed the model (365K tokens
// into a 262K window) or a free plan's whole day (Grok, 603K of 500K).
describe('a native thread sized to the model', () => {
  const long = canonicalRecord({
    id: 's2', route: 'local', accountId: null, provider: 'anthropic', model: 'opus', nativeHarness: 'claude', effort: 'high',
createdAt: now, updatedAt: now, status: 'active', workspace: '/w',
    messages: Array.from({ length: 20 }, (_, index) => [
      { role: 'user' as const, content: `request ${index}` }, { role: 'assistant' as const, content: 'x'.repeat(1000) },
    ]).flat(),
  } as HarnessSession);

  it('takes half the window, or a default when none is known', () => {
    expect(nativeThreadBudget(100_000)).toBe(100_000 * 0.5 * BYTES_PER_TOKEN);
    expect(nativeThreadBudget()).toBe(400 * 1024);
  });

  it('never carries more than the compaction threshold: min(threshold, half the window)', () => {
    expect(nativeThreadBudget(1_000_000, 150_000)).toBe(150_000 * BYTES_PER_TOKEN);
    expect(nativeThreadBudget(200_000, 150_000)).toBe(200_000 * 0.5 * BYTES_PER_TOKEN);
    expect(nativeThreadBudget(undefined, 50_000)).toBe(50_000 * BYTES_PER_TOKEN);
  });

  it('names where the rest is, the file or the hindsight tool, and nothing of what was left out', () => {
    const fitted = newestTurnsThatFit(long, 3_000, { path: '/state/records/s2.md' });
    expect(fitted.omitted).toBeGreaterThan(0);
    expect(fitted.omitted + fitted.record.turns.length).toBe(20);
    expect(fitted.record.turns.at(-1)).toEqual(long.turns.at(-1));
    const note = fitted.record.turns[0]!.user;
    expect(note).toMatch(new RegExp(`^\\[ClikCode: the ${fitted.omitted} earlier turns are not in this thread\\.`));
    expect(note).toContain('/state/records/s2.md');
    expect(note).not.toContain('request 0');
    const viaTool = newestTurnsThatFit(long, 3_000, { tool: 'hindsight' }).record.turns[0]!.user;
    expect(viaTool).toContain('is in the hindsight tool');
    expect(viaTool).not.toContain('/state/records/');
  });

  it('holds the note inside the budget, not on top of it', () => {
    const bytes = (turns: typeof long.turns) => turns.reduce((sum, turn) => sum + Buffer.byteLength(turn.user, 'utf8') + Buffer.byteLength(JSON.stringify(turn.parts), 'utf8'), 0);
    for (const budget of [3_000, 5_000, 9_000]) {
      expect(bytes(newestTurnsThatFit(long, budget, { path: '/state/records/s2.md' }).record.turns), `budget ${budget}`).toBeLessThanOrEqual(budget);
    }
  });

  it('carries the whole record when it fits and omits an oversized newest turn instead of breaking the byte limit', () => {
    expect(newestTurnsThatFit(long, 10_000_000)).toEqual({ record: long, omitted: 0 });
    expect(newestTurnsThatFit(long, 1)).toMatchObject({ record: { turns: [] }, omitted: long.turns.length, note: expect.stringContaining('not in this thread') });
  });

  it('writes every turn to the native thread even when the record exceeds the context estimate', async () => {
    let carried: typeof long | undefined;
    const writer: NativeThreadWriter = { testedVersions: ['1.2.3'], versionOk: () => true, write: async (written) => { carried = written; return { nativeId: 'n' }; } };
    const start = await startConversationThread(input({ record: long, writer, contextWindow: 2_000, recordReach: { tool: 'hindsight' } }));
    expect(start.kind).toBe('native');
    expect(start.omitted).toBe(0);
    expect(carried).toEqual(long);
  });

  it('writes the whole conversation, untouched, when it fits', async () => {
    let carried: typeof long | undefined;
    const writer: NativeThreadWriter = { testedVersions: ['1.2.3'], versionOk: () => true, write: async (written) => { carried = written; return { nativeId: 'n' }; } };
    const start = await startConversationThread(input({ record: long, writer, contextWindow: 1_000_000 }));
    expect(start.omitted).toBe(0);
    expect(carried).toBe(long);
  });

  it('bounds a compaction rewrite without changing the saved record', async () => {
    let carried: typeof long | undefined;
    const writer: NativeThreadWriter = { testedVersions: ['1.2.3'], versionOk: () => true, write: async (written) => { carried = written; return { nativeId: 'n' }; } };
    const start = await startConversationThread(input({ record: long, writer, rewrite: true, contextWindow: 2_000, recordReach: { tool: 'hindsight' } }));
    expect(start.kind).toBe('native');
    expect(start.omitted).toBeGreaterThan(0);
    expect(carried!.turns.length + start.omitted).toBe(long.turns.length);
    expect(carried!.turns[0]!.user).toContain('hindsight');
    expect(carried!.turns.at(-1)).toEqual(long.turns.at(-1));
    expect(long.turns[0]!.user).toBe('request 0');
  });

  it('can recover with no native writer or when not even the last turn fits', async () => {
    const fields = { record: long, rewrite: true, contextWindow: 2_000, recordReach: { tool: 'hindsight' } } as const;
    const transfer = await startConversationThread(input(fields));
    expect(transfer).toMatchObject({ kind: 'transfer', omitted: expect.any(Number) });
    expect(transfer.prompt).toContain('request 19');
    expect(transfer.prompt).not.toContain('request 0');
    expect(failoverPromptRequest(transfer.prompt)).toBe('now run the tests');
    const bare = await startConversationThread(input({ ...fields, capTokens: 25 }));
    expect(bare.omitted).toBe(long.turns.length);
    expect(bare.prompt).toContain('hindsight');
    expect(bare.prompt).toContain('now run the tests');
  });

  it('refuses an oversized transfer instead of silently dropping earlier turns', async () => {
    const huge = { ...long, turns: long.turns.map((turn) => ({ ...turn, parts: [{ type: 'text' as const, text: 'y'.repeat(8_000) }] })) };
    await expect(startConversationThread(input({ record: huge, contextWindow: 1_000_000, capTokens: 2_000 })))
      .rejects.toThrow('cannot accept the full conversation');
  });

  it('writes oversized conversation history natively when only the current request must fit Codex input', async () => {
    const last = { ...long.turns.at(-1)!, parts: [{ type: 'text' as const, text: 'large prior answer '.repeat(60_000) }], assistant: 'large prior answer '.repeat(60_000) };
    const recordWithLargeLastTurn = { ...long, turns: [...long.turns.slice(0, -1), last] };
    let carried: typeof long | undefined;
    const writer: NativeThreadWriter = { testedVersions: ['1.2.3'], versionOk: () => true, write: async (written) => { carried = written; return { nativeId: 'n' }; } };
    const start = await startConversationThread(input({ record: recordWithLargeLastTurn, writer, contextWindow: 1_000_000, promptLimitBytes: 1_048_576, promptHeadroomBytes: 16 * 1024 }));
    expect(start.kind).toBe('native');
    expect(start.omitted).toBe(0);
    expect(carried).toEqual(recordWithLargeLastTurn);
    expect(start.prompt).toBe('now run the tests');
  });

  it('rejects a request that cannot fit beside later Codex context', async () => {
    await expect(startConversationThread(input({ request: 'x'.repeat(1_040 * 1024), contextWindow: 1_000_000, promptLimitBytes: 1_048_576, promptHeadroomBytes: 16 * 1024 })))
      .rejects.toThrow('exceed Codex’s input limit');
  });

  it('checks the hard transport limit before writing a native thread', async () => {
    const { writer, seen } = fakeWriter();
    await expect(startConversationThread(input({ request: 'x'.repeat(1_040 * 1024), writer, promptLimitBytes: 1_048_576, promptHeadroomBytes: 16 * 1024 })))
      .rejects.toThrow('exceed Codex’s input limit');
    expect(seen).toEqual([]);
  });
});

describe("a writer's version gate", () => {
  it('trusts a release line by default, and only the proven build when exact', async () => {
    const { testedVersion } = await import('../session/discovery/vendors/thread-writer-files.js');
    expect(testedVersion(['1.74.1'])({ version: '1.74.3' })).toBe(true);
    expect(testedVersion(['1.74.1'], { exact: true })({ version: '1.74.3' })).toBe(false);
    expect(testedVersion(['1.74.1'], { exact: true })({ version: '1.74.1' })).toBe(true);
  });
});
