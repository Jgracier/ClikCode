import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { clikDeployLineProvider } from '../../integrations/clikdeploy/lines.js';
import { codeOf, LineRegistry, NoLineMessage, setLineOrder, type LineMessage, type LineProvider, type LineQuery } from './line-provider.js';
import { emailedCode, looksLikeCodeEmail } from './email-code.js';

let dir: string;
beforeEach(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lines-')); });
afterEach(async () => { await fs.rm(dir, { recursive: true, force: true }); });

const message = (provider: string, over: Partial<LineMessage> = {}): LineMessage => ({
  id: `${provider}-1`, provider, kind: 'email', at: Date.now(), from: 'Acme <no-reply@acme.io>', mailbox: 'me@example.test', subject: 'Your Acme code', text: 'Your verification code is 482163', links: [], ...over,
});
/** A source that holds one email line and answers with `answer` (a message, or an error to throw). */
function fake(id: string, answer: LineMessage | Error, seen: LineQuery[] = []): LineProvider {
  return {
    id,
    lines: async () => [{ provider: id, kind: 'email', line: `${id}@example.test` }],
    read: async (_env, query) => { seen.push(query); if (answer instanceof Error) throw answer; return answer; },
  };
}

describe('the line registry', () => {
  it('serves a read from a provider nobody else knows, with no change to the caller', async () => {
    const registry = new LineRegistry().register(fake('brand-new', message('brand-new')));
    const got = await registry.read({ stateDir: dir }, { kind: 'email', waitMs: 100 });
    expect(got.provider).toBe('brand-new');
    // The same consumer code, unchanged: the code reader of the sign-in flow.
    expect(await emailedCode(dir, { site: 'https://acme.io', since: Date.now() - 60_000, passes: 1, passMs: 100, lines: registry })).toEqual({ code: '482163' });
  });

  it('tries the providers in the configured order, and the setting reorders them', async () => {
    const registry = new LineRegistry().register(fake('local', message('local'))).register(fake('clikdeploy', message('clikdeploy')));
    expect((await registry.read({ stateDir: dir }, { kind: 'email' })).provider).toBe('local');
    await setLineOrder(dir, ['clikdeploy', 'local']);
    expect((await registry.read({ stateDir: dir }, { kind: 'email' })).provider).toBe('clikdeploy');
    await setLineOrder(dir, ['clikdeploy']);
    expect((await registry.order({ stateDir: dir })).map(p => p.id)).toEqual(['clikdeploy']);
    await setLineOrder(dir, undefined);
    expect((await registry.order({ stateDir: dir })).map(p => p.id)).toEqual(['local', 'clikdeploy']);
  });

  it('falls to the next provider when one has nothing, or fails, and shares the wait', async () => {
    const waits: number[] = [];
    const first = fake('local', new NoLineMessage('No email matched'), []);
    const second = fake('clikdeploy', new Error('platform down'));
    const third = fake('extra', message('extra'), []);
    const registry = new LineRegistry().register({ ...first, read: async (env, q) => { waits.push(q.waitMs!); return first.read(env, q); } }).register(second).register(third);
    await setLineOrder(dir, ['local', 'clikdeploy', 'extra']);
    const got = await registry.read({ stateDir: dir }, { kind: 'email', waitMs: 30_000 });
    expect(got.provider).toBe('extra');
    expect(waits[0]).toBeLessThanOrEqual(10_000);
  });

  it('fails with the first provider\'s own error when none answers', async () => {
    const ambiguous = new Error('both fit');
    const registry = new LineRegistry().register(fake('local', ambiguous)).register(fake('clikdeploy', new NoLineMessage('nothing')));
    await expect(registry.read({ stateDir: dir }, { kind: 'email' })).rejects.toBe(ambiguous);
  });

  it('skips a provider that holds no line of the kind, or whose listing fails', async () => {
    const registry = new LineRegistry()
      .register({ id: 'local', lines: async () => { throw new Error('boom'); }, read: async () => { throw new Error('never asked'); } })
      .register({ id: 'texts', lines: async () => [{ provider: 'texts', kind: 'text', line: '+15555550101' }], read: async () => { throw new Error('never asked'); } })
      .register(fake('clikdeploy', message('clikdeploy')));
    expect((await registry.read({ stateDir: dir }, { kind: 'email' })).provider).toBe('clikdeploy');
    expect(await registry.has({ stateDir: dir }, 'text')).toBe(true);
    // `local` first, then the others as they were added: no provider's name is built into the order.
    expect((await registry.lines({ stateDir: dir })).map(l => l.provider)).toEqual(['texts', 'clikdeploy']);
  });

  it('applies the caller\'s accept to every provider, and names a missing setup', async () => {
    const registry = new LineRegistry().register(fake('local', message('local', { subject: 'Newsletter', text: 'hello' }))).register(fake('clikdeploy', message('clikdeploy')));
    expect((await registry.read({ stateDir: dir }, { kind: 'email', accept: looksLikeCodeEmail })).provider).toBe('clikdeploy');
    await expect(new LineRegistry().read({ stateDir: dir }, { kind: 'text' })).rejects.toThrow(/No phone is set up/);
  });

  it('reads a code a provider already found', () => {
    expect(codeOf({ subject: 'x', text: 'no digits', code: '777000' })).toBe('777000');
    expect(codeOf({ subject: 'x', text: 'Your code is 482163' })).toBe('482163');
  });
});

describe('the ClikDeploy provider', () => {
  const lines = { lines: [
    { line: 'agent@agents.example.test', kind: 'email', account: 'resend', can: { receiveEmail: true, sendEmail: true } },
    { line: '+15555550102', kind: 'phone', account: 'twilio', can: { receiveText: true } },
  ] };
  const inbox = (now: number) => ({ messages: [
    { kind: 'email', at: now - 1_000, from: 'no-reply@acme.test', to: 'agent@agents.example.test', id: 'm-9', subject: 'Sign in', code: '482163', links: ['https://acme.test/verify?t=1'], text: 'Use this code' },
    { kind: 'email', at: now - 500, from: 'hi@other.test', to: 'agent@agents.example.test', id: 'm-10', subject: 'Hello', text: 'x' },
    { kind: 'text', at: now - 900, from: '+15555550900', to: '+15555550102', subject: '', code: '111222', text: 'Acme code 111222' },
  ] });

  it('lists and reads through the two platform tools only, passing the stable id', async () => {
    const now = 1_800_000_000_000;
    const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
    const provider = clikDeployLineProvider({ signedIn: () => true, now: () => now, call: async (tool, args) => { calls.push({ tool, args }); return tool === 'list_lines' ? lines : inbox(now); } });
    expect((await provider.lines({ stateDir: dir })).map(l => `${l.kind}:${l.line}`)).toEqual(['email:agent@agents.example.test', 'text:+15555550102']);
    const mail = await provider.read({ stateDir: dir }, { kind: 'email', site: 'https://acme.test/signup', want: 'code', waitMs: 1_000, consume: true });
    expect(mail).toMatchObject({ id: 'm-9', provider: 'clikdeploy', code: '482163', mailbox: 'agent@agents.example.test', links: ['https://acme.test/verify?t=1'] });
    const text = await provider.read({ stateDir: dir }, { kind: 'text', site: 'https://acme.test', want: 'code', waitMs: 1_000 });
    expect(text.code).toBe('111222');
    expect([...new Set(calls.map(c => c.tool))]).toEqual(['list_lines', 'read_line_inbox']);
    expect(calls.find(c => c.tool === 'read_line_inbox')!.args).toMatchObject({ from: 'acme', waitFor: 'code' });
  });

  it('holds no line when signed out, without a call', async () => {
    const provider = clikDeployLineProvider({ signedIn: () => false, call: async () => { throw new Error('no call expected'); } });
    expect(await provider.lines({ stateDir: dir })).toEqual([]);
  });

  it('says nothing arrived when no message fits the vendor', async () => {
    let clock = 1_800_000_000_000;
    const provider = clikDeployLineProvider({ signedIn: () => true, now: () => (clock += 400), call: async () => inbox(clock) });
    await expect(provider.read({ stateDir: dir }, { kind: 'email', site: 'https://nobody.example', waitMs: 800, pollMs: 1 })).rejects.toBeInstanceOf(NoLineMessage);
  });
});
