import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AiHarnessAccount, AiLocalHarnessDefinition } from '../harness/definition.js';
import { closePersistentTransport, leavePersistentTransport, persistentTransports, persistentWorkRunning, UNREADABLE_MAX_MS, UNREADABLE_STRIKES, vendorChildKey } from './vendor-process.js';

const harness = { command: 'codex' } as AiLocalHarnessDefinition;
const account: AiHarnessAccount = {
  id: 'a', provider: 'openai', label: 'a', authKind: 'vendor-cli', models: [], status: 'ready', credentialRef: 'native:codex',
  signedInAt: '2026-09-01T00:00:00.000Z',
};

describe('vendor child reuse', () => {
  it('reuses a child only while the account holds the same sign-in', () => {
    const key = vendorChildKey(harness, account, { CODEX_HOME: '/p' }, '/w');
    expect(vendorChildKey(harness, { ...account }, { CODEX_HOME: '/p' }, '/w')).toBe(key);
    expect(vendorChildKey(harness, { ...account, signedInAt: '2026-09-02T00:00:00.000Z' }, { CODEX_HOME: '/p' }, '/w')).not.toBe(key);
    expect(vendorChildKey(harness, { ...account, signedInAt: undefined }, { CODEX_HOME: '/p' }, '/w')).not.toBe(key);
  });
});

describe('account handoff while vendor work is running', () => {
  afterEach(() => { persistentTransports.delete('work-test'); void closePersistentTransport('work-test'); });

  const fake = (running: boolean) => {
    const calls: string[] = [];
    let work = running;
    const session = {
      backgroundWorkRunning: async () => work,
      retire: async () => { calls.push('retire'); return work; },
      close: async () => { calls.push('close'); work = false; },
      retiredWork: { agents: 0, terminals: running ? 1 : 0 },
    };
    return { session, calls, finish: () => { work = false; } };
  };

  it('leaves a process with work running to it: not waited on, not closed, and still the conversation\'s work', async () => {
    const old = fake(true);
    persistentTransports.set('work-test', { key: JSON.stringify(['claude', 'acct-a']), transport: 'acp', session: old.session } as never);
    await leavePersistentTransport('work-test');
    expect(old.calls).toEqual(['retire']);
    expect(persistentTransports.has('work-test')).toBe(false);
    expect(await persistentWorkRunning('work-test')).toBe(true);
    old.finish();
    expect(await persistentWorkRunning('work-test')).toBe(false);
  });

  it('closes a process with nothing running', async () => {
    const old = fake(false);
    persistentTransports.set('work-test', { key: JSON.stringify(['claude', 'acct-a']), transport: 'acp', session: old.session } as never);
    await leavePersistentTransport('work-test');
    expect(old.calls).toEqual(['retire', 'close']);
    expect(await persistentWorkRunning('work-test')).toBe(false);
  });

  it('leaves only the process of the account named: the conversation may be on another by then', async () => {
    const current = fake(true);
    persistentTransports.set('work-test', { key: JSON.stringify(['claude', 'acct-b']), transport: 'acp', session: current.session } as never);
    await leavePersistentTransport('work-test', { accountId: 'acct-a' });
    expect(current.calls).toEqual([]);
    expect(persistentTransports.has('work-test')).toBe(true);
  });
});

describe('a vendor process whose work status cannot be read', () => {
  afterEach(() => { vi.useRealTimers(); persistentTransports.delete('unreadable-test'); void closePersistentTransport('unreadable-test'); });

  const unreadable = (reads: Array<boolean | 'fail'>) => {
    const calls: string[] = [];
    const session = {
      backgroundWorkRunning: async () => {
        const next = reads.length > 1 ? reads.shift()! : reads[0]!;
        if (next === 'fail') throw Object.assign(new Error('ps failed'), { code: 'EIO' });
        return next;
      },
      reapCommands: async (which: string, reason: string) => { calls.push(`reap:${which}:${reason}`); return []; },
      retire: async () => { calls.push('retire'); return true; },
      close: async () => { calls.push('close'); },
      retiredWork: { agents: 0, terminals: 1 },
    };
    return { session, calls };
  };

  it('is kept as running for a bounded number of unreadable checks, then reaped and closed, and forgotten', async () => {
    const vendor = unreadable(['fail']);
    persistentTransports.set('unreadable-test', { key: 'k', transport: 'acp', session: vendor.session } as never);
    for (let index = 1; index < UNREADABLE_STRIKES; index += 1) expect(await persistentWorkRunning('unreadable-test')).toBe(true);
    expect(vendor.calls).toEqual([]);
    expect(await persistentWorkRunning('unreadable-test')).toBe(false);
    expect(vendor.calls).toEqual(['reap:all:stopped: status unreadable', 'close']);
    expect(persistentTransports.has('unreadable-test')).toBe(false);
  });

  it('starts counting again when a check reads', async () => {
    const vendor = unreadable(['fail', 'fail', true, 'fail', 'fail', true]);
    persistentTransports.set('unreadable-test', { key: 'k', transport: 'acp', session: vendor.session } as never);
    for (let index = 0; index < 6; index += 1) expect(await persistentWorkRunning('unreadable-test')).toBe(true);
    expect(vendor.calls).toEqual([]);
  });

  it('is stopped past the age bound even with fewer unreadable checks', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-09T10:00:00Z'));
    const vendor = unreadable(['fail']);
    persistentTransports.set('unreadable-test', { key: 'k', transport: 'acp', session: vendor.session } as never);
    expect(await persistentWorkRunning('unreadable-test')).toBe(true);
    vi.setSystemTime(new Date(Date.parse('2026-12-09T10:00:00Z') + UNREADABLE_MAX_MS));
    expect(await persistentWorkRunning('unreadable-test')).toBe(false);
    expect(vendor.calls).toContain('close');
  });

  it('a retired one is kept, not forgotten unclosed, while unreadable; then stopped through the reap path', async () => {
    const vendor = unreadable(['fail']);
    persistentTransports.set('unreadable-test', { key: 'k', transport: 'acp', session: vendor.session } as never);
    await leavePersistentTransport('unreadable-test');
    expect(vendor.calls).toEqual(['retire']);
    for (let index = 1; index < UNREADABLE_STRIKES; index += 1) expect(await persistentWorkRunning('unreadable-test')).toBe(true);
    expect(await persistentWorkRunning('unreadable-test')).toBe(false);
    expect(vendor.calls).toEqual(['retire', 'reap:all:stopped: status unreadable', 'close']);
    // Forgotten after it is closed: a later close finds nothing of it left.
    await closePersistentTransport('unreadable-test');
    expect(vendor.calls.filter((call) => call === 'close')).toHaveLength(1);
  });
});
