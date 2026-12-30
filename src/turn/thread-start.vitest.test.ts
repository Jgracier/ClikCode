/** The one start path: a native-thread writer where there is one that takes
 * the installed vendor build, the transfer everywhere else. */
import { describe, expect, it } from 'vitest';
import { BYTES_PER_TOKEN } from '../agent/token-measure.js';
import type { AiLocalHarnessDefinition } from '../harness/definition.js';
import type { HarnessSession } from '../session/model.js';
import { canonicalRecord } from '../session/canonical.js';
import type { NativeThreadWriteContext, NativeThreadWriter } from '../session/discovery/stores.js';
import { newestTurnsThatFit, rememberStatelessRoute, startConversationThread, unfittedThread, type ThreadStartInput } from './thread-start.js';
import { failoverPromptRequest } from './failover-prompt.js';
import { historyBudget } from './transfer.js';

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
    expect(wide.kind === 'transfer' && wide.budget).toBe(1_000_000 * 0.5 * BYTES_PER_TOKEN);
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
    expect(historyBudget({ contextWindow: 100_000 })).toBe(100_000 * 0.5 * BYTES_PER_TOKEN);
    expect(historyBudget({})).toBe(400 * 1024);
  });

  it('never carries more than the compaction threshold: min(threshold, half the window)', () => {
    expect(historyBudget({ contextWindow: 1_000_000, capTokens: 150_000 })).toBe(150_000 * BYTES_PER_TOKEN);
    expect(historyBudget({ contextWindow: 200_000, capTokens: 150_000 })).toBe(200_000 * 0.5 * BYTES_PER_TOKEN);
    expect(historyBudget({ capTokens: 50_000 })).toBe(50_000 * BYTES_PER_TOKEN);
  });

  // 200 turns of ~2 KB: 400 KB, past what a 40K-token window takes (50 KB).
  const wide = canonicalRecord({
    id: 's3', route: 'local', accountId: null, provider: 'anthropic', model: 'opus', nativeHarness: 'claude', effort: 'high',
createdAt: now, updatedAt: now, status: 'active', workspace: '/w',
    messages: Array.from({ length: 200 }, (_, index) => [
      { role: 'user' as const, content: `request ${index}` }, { role: 'assistant' as const, content: 'x'.repeat(2000) },
    ]).flat(),
  } as HarnessSession);
  const bytes = (turns: typeof long.turns) => turns.reduce((sum, turn) => sum + Buffer.byteLength(turn.user, 'utf8') + Buffer.byteLength(JSON.stringify(turn.parts), 'utf8'), 0);
  const allText = (turns: typeof long.turns) => JSON.stringify(turns);

  it('keeps the newest whole turns that fit, with nothing added and nothing said of the rest', () => {
    for (const budget of [3_000, 5_000, 9_000]) {
      const fitted = newestTurnsThatFit(long, budget);
      expect(fitted.omitted).toBeGreaterThan(0);
      expect(fitted.omitted + fitted.record.turns.length).toBe(20);
      expect(fitted.record.turns).toEqual(long.turns.slice(fitted.omitted));
      expect(bytes(fitted.record.turns), `budget ${budget}`).toBeLessThanOrEqual(budget);
      expect(allText(fitted.record.turns)).not.toMatch(/ClikCode|not in this thread|hindsight|earlier turn/);
    }
  });

  it('carries the whole record when it fits, and nothing when not even the newest turn does', () => {
    expect(newestTurnsThatFit(long, 10_000_000)).toEqual({ record: long, omitted: 0 });
    expect(newestTurnsThatFit(long, 1)).toEqual({ record: { ...long, turns: [] }, omitted: long.turns.length });
  });

  it('writes a thread that fits the receiving model, not the whole record', async () => {
    let carried: typeof long | undefined;
    const writer: NativeThreadWriter = { testedVersions: ['1.2.3'], versionOk: () => true, write: async (written) => { carried = written; return { nativeId: 'n' }; } };
    const start = await startConversationThread(input({ record: wide, writer, contextWindow: 40_000 }));
    expect(start.kind).toBe('native');
    expect(start.omitted).toBeGreaterThan(0);
    expect(carried!.turns.length + start.omitted).toBe(wide.turns.length);
    expect(carried!.turns.at(-1)).toEqual(wide.turns.at(-1));
    expect(bytes(carried!.turns)).toBeLessThanOrEqual(historyBudget({ contextWindow: 40_000 }));
    expect(allText(carried!.turns)).not.toMatch(/ClikCode|not in this thread|hindsight/);
    expect(start.prompt).toBe('now run the tests');
    expect(wide.turns[0]!.user).toBe('request 0');
  });

  it('never writes more than the compaction threshold, however large the window', async () => {
    const turns = Array.from({ length: 1_500 }, (_, index) => ({ ...long.turns[0]!, user: `request ${index}`, parts: [{ type: 'text' as const, text: 'z'.repeat(40_000) }] }));
    const big = { ...long, turns };
    let carried: typeof long | undefined;
    const writer: NativeThreadWriter = { testedVersions: ['1.2.3'], versionOk: () => true, write: async (written) => { carried = written; return { nativeId: 'n' }; } };
    await startConversationThread(input({ record: big, writer, contextWindow: 1_000_000, capTokens: 400_000 }));
    expect(bytes(carried!.turns) / BYTES_PER_TOKEN).toBeLessThanOrEqual(400_000);
    expect(carried!.turns.at(-1)).toEqual(big.turns.at(-1));
  });

  it('writes the whole conversation, untouched, when it fits', async () => {
    let carried: typeof long | undefined;
    const writer: NativeThreadWriter = { testedVersions: ['1.2.3'], versionOk: () => true, write: async (written) => { carried = written; return { nativeId: 'n' }; } };
    const start = await startConversationThread(input({ record: long, writer, contextWindow: 1_000_000 }));
    expect(start.omitted).toBe(0);
    expect(carried).toBe(long);
  });

  it('fits a transfer to the model the same way, ending in the request', async () => {
    const transfer = await startConversationThread(input({ record: wide, contextWindow: 40_000 }));
    expect(transfer).toMatchObject({ kind: 'transfer', omitted: expect.any(Number) });
    expect(transfer.omitted).toBeGreaterThan(0);
    expect(transfer.prompt).toContain('request 199');
    expect(transfer.prompt).not.toContain('request 0');
    expect(transfer.prompt).not.toMatch(/not in this thread|hindsight/);
    expect(Buffer.byteLength(transfer.prompt, 'utf8')).toBeLessThanOrEqual((transfer as { budget: number }).budget);
    expect(failoverPromptRequest(transfer.prompt)).toBe('now run the tests');
  });

  it('transfers the request alone when not even the newest turn fits, rather than refusing', async () => {
    const huge = { ...long, turns: long.turns.map((turn) => ({ ...turn, parts: [{ type: 'text' as const, text: 'y'.repeat(100_000) }] })) };
    const start = await startConversationThread(input({ record: huge, contextWindow: 40_000 }));
    expect(start).toMatchObject({ kind: 'transfer', omitted: huge.turns.length });
    expect(start.prompt).toBe('now run the tests');
  });

  it('fits history to the model for Codex too, keeping the request inside its input limit', async () => {
    const last = { ...long.turns.at(-1)!, parts: [{ type: 'text' as const, text: 'large prior answer '.repeat(150_000) }], assistant: 'large prior answer '.repeat(150_000) };
    const recordWithLargeLastTurn = { ...long, turns: [...long.turns.slice(0, -1), last] };
    let carried: typeof long | undefined;
    const writer: NativeThreadWriter = { testedVersions: ['1.2.3'], versionOk: () => true, write: async (written) => { carried = written; return { nativeId: 'n' }; } };
    const start = await startConversationThread(input({ record: recordWithLargeLastTurn, writer, contextWindow: 1_000_000, promptLimitBytes: 1_048_576, promptHeadroomBytes: 16 * 1024 }));
    // The newest turn alone is past the window, so no thread is written: the request goes alone.
    expect(carried).toBeUndefined();
    expect(start).toMatchObject({ kind: 'transfer', prompt: 'now run the tests' });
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

describe('an unfitted thread', () => {
  const wide = canonicalRecord({
    id: 's4', route: 'local', accountId: null, provider: 'anthropic', model: 'opus', nativeHarness: 'claude', effort: 'high',
createdAt: now, updatedAt: now, status: 'active', workspace: '/w',
    messages: Array.from({ length: 200 }, (_, index) => [
      { role: 'user' as const, content: `request ${index}` }, { role: 'assistant' as const, content: 'x'.repeat(2000) },
    ]).flat(),
  } as HarnessSession);
  const written = { nativeSessionId: 'n1', lastUsage: { contextWindow: 40_000, at: now } };

  it('is a thread nothing has measured, no fitting take-up wrote, and the record outgrows the window', () => {
    expect(unfittedThread(written, () => wide)).toBe(true);
  });

  it('is not one a fitting take-up wrote, one that was measured, or one the window holds', () => {
    expect(unfittedThread({ ...written, nativeThreadFitted: true }, () => wide)).toBe(false);
    expect(unfittedThread({ ...written, lastUsage: { ...written.lastUsage, contextUsed: 12_000 } }, () => wide)).toBe(false);
    expect(unfittedThread({ ...written, lastUsage: { ...written.lastUsage, contextWindow: 1_000_000 } }, () => wide)).toBe(false);
  });

  it('is a thread back from another provider, with no reading and no window, whose record is large', () => {
    const huge = { ...wide, turns: [...wide.turns, ...wide.turns, ...wide.turns] };
    expect(unfittedThread({ nativeSessionId: 'n1' }, () => huge)).toBe(true);
    expect(unfittedThread({ nativeSessionId: 'n1' }, () => record)).toBe(false);
  });

  it('is not judged without a thread, and never reads the record then', () => {
    const never = () => { throw new Error('read'); };
    expect(unfittedThread({ lastUsage: written.lastUsage }, never)).toBe(false);
    expect(unfittedThread({ nativeSessionId: 'n1', nativeSessionPreallocated: true, lastUsage: written.lastUsage }, never)).toBe(false);
  });
});
