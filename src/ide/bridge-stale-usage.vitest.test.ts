/** Usage and context readings are for the chat they were read for: one that finishes after the editor moved to another chat is
 * dropped (and counted), both events say which chat they are for, and a switch does not carry the previous chat's usage onto
 * the new chat's snapshot. */
import { describe, expect, it, vi } from 'vitest';
import type Conf from 'conf';

const hoisted = vi.hoisted(() => ({
  gate: undefined as Promise<void> | undefined,
  sessions: [
    { id: 's1', route: 'native', lastUsage: { contextUsed: 1_000, contextWindow: 100_000, at: '2026-12-01T00:00:00.000Z' } },
    { id: 's2', route: 'native', lastUsage: { contextUsed: 2_000, contextWindow: 100_000, at: '2026-12-01T00:00:00.000Z' } },
  ] as Array<Record<string, unknown>>,
}));

vi.mock('../session/state/read.js', () => ({
  readState: async () => {
    if (hoisted.gate) await hoisted.gate;
    return { sessions: hoisted.sessions, accounts: [] };
  },
}));
vi.mock('../tui/slash/usage-report.js', () => ({ conversationCost: () => undefined }));
vi.mock('../harness/accounts/account-usage.js', () => ({ nativeUsageReading: async () => ({ label: '5h 42% left' }), recheckRecoveredAccounts: async () => undefined }));
vi.mock('../session/attach.js', async (original) => ({ ...(await original<typeof import('../session/attach.js')>()), claimConversation: async () => undefined, leaveConversation: async () => undefined }));
vi.mock('../session/ephemeral.js', () => ({ pinDraft: () => undefined, unpinDraft: () => undefined }));
vi.mock('../worker/registry.js', async (original) => ({ ...(await original<typeof import('../worker/registry.js')>()), readWorkerRecord: async () => undefined }));
vi.mock('../commands/ai/local-model.js', () => ({ followModelDownloadsInEditor: () => () => undefined, reconcileLocalModelLeases: async () => undefined }));

const { IdeBridge } = await import('./bridge.js');

type Sent = { type: string; sessionId?: string; usage?: unknown; context?: { used: number } };
type Inner = {
  sessionId: string | undefined; lastUsageInfo: unknown; staleReadings: { usage: number; context: number };
  refreshUsage: () => Promise<void>; emitContext: () => Promise<void>; switchTo: (id: string) => Promise<void>; leave: (id: string) => Promise<void>;
};

function setup() {
  const sent: Sent[] = [];
  const bridge = new IdeBridge({} as Conf, { send: (event: unknown) => { sent.push(event as Sent); } } as never);
  const inner = bridge as unknown as Inner;
  inner.sessionId = 's1';
  return { sent, inner };
}

function held(): () => void {
  let release = (): void => undefined;
  hoisted.gate = new Promise<void>((resolve) => { release = resolve; });
  return () => { hoisted.gate = undefined; release(); };
}

describe('usage and context for the chat shown', () => {
  it('drops a usage reading that finishes after the chat changed, and counts it', async () => {
    const { sent, inner } = setup();
    const release = held();
    const reading = inner.refreshUsage();
    inner.sessionId = 's2';
    release();
    await reading;
    expect(sent.filter((event) => event.type === 'usage')).toEqual([]);
    expect(inner.staleReadings.usage).toBe(1);
    expect(inner.lastUsageInfo).toBeUndefined();
  });

  it('drops a context reading that finishes after the chat changed, and counts it', async () => {
    const { sent, inner } = setup();
    const release = held();
    const reading = inner.emitContext();
    inner.sessionId = 's2';
    release();
    await reading;
    expect(sent.filter((event) => event.type === 'context')).toEqual([]);
    expect(inner.staleReadings.context).toBe(1);
  });

  it('says which chat a usage and a context event are for', async () => {
    const { sent, inner } = setup();
    await inner.refreshUsage();
    await inner.emitContext();
    expect(sent.find((event) => event.type === 'usage')?.sessionId).toBe('s1');
    expect(sent.find((event) => event.type === 'context')).toMatchObject({ sessionId: 's1', context: { used: 1_000 } });
    expect(inner.staleReadings).toEqual({ usage: 0, context: 0 });
  });

  it('does not put the previous chat\'s usage on the new chat\'s snapshot', async () => {
    const { sent, inner } = setup();
    inner.leave = async () => undefined;
    inner.lastUsageInfo = { label: 'other account' };
    // The new chat's own reading is held, so the snapshot is sent before it lands.
    let releaseUsage = (): void => undefined;
    const usageHeld = new Promise<void>((resolve) => { releaseUsage = resolve; });
    const refresh = inner.refreshUsage.bind(inner);
    inner.refreshUsage = async () => { await usageHeld; await refresh(); };
    await inner.switchTo('s2');
    const snapshot = sent.find((event) => event.type === 'session');
    expect(snapshot).toBeDefined();
    expect(snapshot?.usage).toBeUndefined();
    releaseUsage();
  });
});
