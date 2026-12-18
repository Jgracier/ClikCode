import { describe, expect, it } from 'vitest';
import type { AiHarnessAccount } from '../../harness/definition.js';
import type { HarnessSession, HarnessState } from '../../session/model.js';
import { conversationCost, usageDays, usagePeriodText, usageReport, usageReportAll } from './usage-report.js';
import { capInvocations, STATE_ROLLUPS } from '../../session/state/invocations.js';

const NOW = Date.parse('2026-09-21T12:00:00');
const LATER = new Date(NOW + 3_600_000).toISOString();

function account(id: string, extra: Partial<AiHarnessAccount> = {}): AiHarnessAccount {
  return { id, provider: 'anthropic', label: id, authKind: 'vendor-cli', models: [], status: 'ready', credentialRef: id, ...extra };
}

function session(accountId: string): HarnessSession {
  return {
    id: 'chat', route: 'local', accountId, provider: 'anthropic', nativeHarness: 'claude', model: null,
    effort: 'medium', createdAt: '', updatedAt: '', status: 'active',
  };
}

function state(accounts: AiHarnessAccount[], invocations: HarnessState['invocations'] = []): HarnessState {
  return {
    version: 1, installationId: 't', localApiToken: 't', devicePrivateKeyPem: '', devicePublicKey: {},
    accounts, sessions: [], invocations, globalSettings: { effort: 'medium', permissionMode: 'ask' },
    providerSettings: {},
  };
}

describe('/usage report', () => {
  it('lists each account allowance and adds the provider and the conversation', () => {
    const full = account('full', {
      usage: { at: new Date(NOW).toISOString(), label: '5h 80% left', windows: [{ name: '5h', usedPct: 20, resetsAt: LATER }] } as AiHarnessAccount['usage'],
    });
    const empty = account('empty', {
      quotaState: 'exhausted',
      usage: { at: new Date(NOW).toISOString(), label: '5h 0% left', windows: [{ name: '5h', usedPct: 100, resetsAt: LATER }] } as AiHarnessAccount['usage'],
    });
    const invocations: HarnessState['invocations'] = [
      { id: 'a', accountId: 'full', provider: 'anthropic', sessionId: 'chat', at: new Date(NOW).toISOString(), inputTokens: 100, outputTokens: 40, cacheReadTokens: 10, costUsd: 0.01, latencyMs: 1 },
      { id: 'b', accountId: 'empty', provider: 'anthropic', sessionId: 'other', at: new Date(NOW).toISOString(), inputTokens: 50, outputTokens: 10, latencyMs: 1 },
    ];
    const report = usageReport(state([full, empty, account('other', { provider: 'openai' })], invocations), session('full'), { now: NOW, providerName: 'Claude Code' });
    expect(report.text).toContain('Claude Code');
    expect(report.text).toContain('full · current');
    expect(report.text).toContain('5h 80% left');
    expect(report.text).toContain('5h 1% left');
    expect(report.text).not.toContain('other');
    expect(report.totals.accounts).toBe(2);
    expect(report.totals.inputTokens).toBe(150);
    expect(report.totals.outputTokens).toBe(50);
    expect(report.totals.costUsd).toBeCloseTo(0.01);
    expect(report.text).toContain('This chat');
    expect(report.text).toContain('$0.01');
  });

  it('follows the harness the chat is on, even when the session has no provider id', () => {
    const grok = account('grok-login', { provider: 'xai', label: 'grok-login' });
    const claude = account('claude-login');
    const chat = { ...session('grok-login'), provider: null, nativeHarness: 'grok' };
    const report = usageReport(state([grok, claude]), chat, { now: NOW, providerName: 'Grok Build', providerId: 'xai' });
    expect(report.text).toContain('Grok Build');
    expect(report.text).toContain('grok-login · current');
    expect(report.text).not.toContain('claude-login');
    expect(report.totals.accounts).toBe(1);
  });
});

describe('/usage maintenance accounting', () => {
  it('includes cache refresh tokens and cost without calling them user turns', () => {
    const invocations: HarnessState['invocations'] = [
      { id: 'turn', accountId: 'full', provider: 'anthropic', sessionId: 'chat', at: new Date(NOW).toISOString(), inputTokens: 5, outputTokens: 5, totalTokens: 10, latencyMs: 1 },
      { id: 'ping', kind: 'maintenance', accountId: 'full', provider: 'anthropic', sessionId: 'chat', at: new Date(NOW).toISOString(), inputTokens: 2, outputTokens: 1, cacheReadTokens: 100, cacheWriteTokens: 200, totalTokens: 303, costUsd: 0.25, latencyMs: 1 },
    ];
    const current = state([account('full')], invocations);
    const report = usageReport(current, session('full'), { now: NOW });
    expect(report.text).toContain('This chat · 1 turn · 1 cache refresh · 313 tokens · $0.25');
    expect(report.text).toContain('200 cache written');
    expect(usageDays(current, NOW)[0]).toMatchObject({ turns: 1, maintenance: 1, tokens: 313 });
  });

  it('marks Codex cached tokens as part of its input count', () => {
    const invocation: HarnessState['invocations'][number] = {
      id: 'codex', accountId: 'codex', provider: 'openai', sessionId: 'chat', at: new Date(NOW).toISOString(),
      inputTokens: 100, cacheReadTokens: 80, outputTokens: 10, totalTokens: 110, latencyMs: 1,
    };
    const report = usageReport(state([account('codex', { provider: 'openai' })], [invocation]), { ...session('codex'), provider: 'openai', nativeHarness: 'codex' }, { now: NOW });
    expect(report.text).toContain('100 in (includes cached)');
    expect(report.text).toContain('80 cached within input');
    expect(report.totals.totalTokens).toBe(110);
  });

  it('counts Claude cache separately when its total is absent', () => {
    const invocation: HarnessState['invocations'][number] = {
      id: 'claude', accountId: 'full', provider: 'anthropic', sessionId: 'chat', at: new Date(NOW).toISOString(),
      inputTokens: 5, outputTokens: 3, cacheReadTokens: 100, cacheWriteTokens: 20, latencyMs: 1,
    };
    const report = usageReport(state([account('full')], [invocation]), session('full'), { now: NOW });
    expect(report.totals.totalTokens).toBe(128);
    expect(report.text).toContain('20 cache written');
  });

  it('retains maintenance usage and its separate count when old records roll up', () => {
    const old = new Date(NOW - 35 * 86_400_000).toISOString();
    const index = {
      invocations: [{ id: 'old-ping', kind: 'maintenance', accountId: 'full', provider: 'anthropic', sessionId: 'chat', at: old,
        inputTokens: 2, outputTokens: 1, cacheReadTokens: 100, cacheWriteTokens: 200, latencyMs: 1 }],
      invocationRollups: {},
    } as never as Parameters<typeof capInvocations>[0];
    capInvocations(index, NOW);
    expect(index.invocations).toHaveLength(0);
    expect(Object.values(index.invocationRollups)[0]).toMatchObject({ calls: 1, maintenanceCalls: 1, totalTokens: 303, cacheReadTokens: 100, cacheWriteTokens: 200 });
  });
});

describe('/usage with nothing counted', () => {
  it('leaves out token figures a vendor never reported, never a bare 0', () => {
    const invocations: HarnessState['invocations'] = [
      { id: 'a', accountId: 'full', provider: 'anthropic', sessionId: 'chat', at: new Date(NOW).toISOString(), latencyMs: 1 },
    ];
    const report = usageReport(state([account('full')], invocations), session('full'), { now: NOW, providerName: 'Claude Code' });
    expect(report.text).toContain('This chat · 1 turn');
    expect(report.text).not.toMatch(/(?:^|\s)0(?:\s|$)/m);
    expect(report.text).not.toContain('0 in');
    expect(report.text).not.toContain('\n\n\n');
  });

  it('says what a figure is', () => {
    const invocations: HarnessState['invocations'] = [
      { id: 'a', accountId: 'full', provider: 'anthropic', sessionId: 'chat', at: new Date(NOW).toISOString(), inputTokens: 1200, outputTokens: 300, latencyMs: 1 },
    ];
    const report = usageReport(state([account('full')], invocations), session('full'), { now: NOW, providerName: 'Claude Code' });
    expect(report.text).toContain('tokens');
    expect(report.text).toContain('This chat · 1 turn · ');
  });
});

describe('/usage all', () => {
  const at = (daysBack: number): string => new Date(NOW - daysBack * 86_400_000).toISOString();
  const invocations: HarnessState['invocations'] = [
    { id: 'a', accountId: 'full', provider: 'anthropic', sessionId: 'chat', at: at(0), inputTokens: 1000, outputTokens: 500, costUsd: 0.25, latencyMs: 1 },
    { id: 'b', accountId: 'g1', provider: 'xai', sessionId: 'other', at: at(0), inputTokens: 200, outputTokens: 100, latencyMs: 1 },
    { id: 'c', accountId: 'g1', provider: 'xai', sessionId: 'other', at: at(2), inputTokens: 300, outputTokens: 0, latencyMs: 1 },
    { id: 'd', accountId: 'full', provider: 'anthropic', sessionId: 'chat', at: at(9), inputTokens: 999, outputTokens: 1, costUsd: 9, latencyMs: 1 },
  ];
  const all = usageReportAll(state([account('full'), account('g1', { provider: 'xai' })], invocations), session('full'), {
    now: NOW, providerName: (provider) => ({ anthropic: 'Claude Code', xai: 'Grok Build' })[provider] ?? provider,
  });

  it('lists every provider with its accounts and totals, no cost where none was recorded', () => {
    expect(all.text).toContain('Claude Code\n  full · current\n  2 turns · 2.5k · $9.25');
    expect(all.text).toContain('Grok Build\n  g1\n  2 turns · 600\n');
    expect(all.text).not.toContain('unknown');
    expect(all.text).not.toContain('$0.00');
  });

  it('adds a table of the last seven days with use, newest first', () => {
    const week = all.text.slice(all.text.indexOf('Last 7 days')).split('\n\n')[0]!.split('\n').slice(1);
    expect(week).toHaveLength(2);
    expect(week[0]).toMatch(/^ {2}Mon Sep 21 +1.8k · 2 turns · \$0\.25\+$/);
    expect(week[1]).toMatch(/Sat Sep 19 +300 · 1 turn$/);
  });

  it('counts folded rollups as tokens of unknown cost', () => {
    const folded = state([], []);
    (folded as unknown as Record<symbol, unknown>)[STATE_ROLLUPS] = {
      k: { day: '2026-09-20', accountId: 'x', provider: 'xai', calls: 3, inputTokens: 30, outputTokens: 3, latencyMs: 0 },
    };
    const days = usageDays(folded, NOW);
    expect(days[1]).toMatchObject({ day: '2026-09-20', turns: 3, tokens: 33, unknownCostTurns: 3 });
  });
});

describe('usage period cost rates', () => {
  it('shows blended effective cost only over tokens whose calls reported cost', () => {
    const invocations: HarnessState['invocations'] = [
      { id: 'priced', accountId: 'full', provider: 'anthropic', sessionId: 'chat', at: new Date(NOW).toISOString(), inputTokens: 100, outputTokens: 0, costUsd: 0.01, latencyMs: 1 },
      { id: 'unknown', accountId: 'full', provider: 'anthropic', sessionId: 'chat', at: new Date(NOW).toISOString(), inputTokens: 900, outputTokens: 0, latencyMs: 1 },
    ];
    const text = usagePeriodText(state([account('full')], invocations), 'day', { providerName: () => 'Claude Code' });
    expect(text).toContain('$0.01+');
    expect(text).toContain('$100.0000/M blended');
    expect(text).not.toContain('$10.0000/M blended');
  });
});

describe("a conversation's cost (the editor's running figure)", () => {
  const call = (id: string, sessionId: string, costUsd?: number): HarnessState['invocations'][number] => (
    { id, accountId: 'a', provider: 'anthropic', sessionId, at: new Date(NOW).toISOString(), latencyMs: 1, ...(costUsd !== undefined ? { costUsd } : {}) });

  it("adds this chat's reported dollars, and is unknown -- not $0 -- when none was reported", () => {
    expect(conversationCost(state([], [call('1', 'chat', 0.5), call('2', 'chat'), call('3', 'chat', 0.73), call('4', 'other', 9)]), 'chat')).toBeCloseTo(1.23);
    expect(conversationCost(state([], [call('1', 'chat'), call('2', 'other', 9)]), 'chat')).toBeUndefined();
    expect(conversationCost(state([]), 'chat')).toBeUndefined();
  });
});
