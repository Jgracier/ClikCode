import { describe, expect, it, vi } from 'vitest';
import { agentRoute } from './route.js';

vi.mock('../../turn/account-routing.js', async original => {
  const actual = await original<typeof import('../../turn/account-routing.js')>();
  return { ...actual, nextUsableFailoverAccount: vi.fn(actual.nextUsableFailoverAccount) };
});


describe('the route a headless agent runs on', () => {
  const account = (id: string, provider: string, env: string, quotaState: 'available' | 'exhausted' = 'available'): import('../../harness/definition.js').AiHarnessAccount => ({ id, provider, label: `${id}@example.com`, authKind: 'vendor-cli', credentialRef: id, status: 'ready', quotaState, ...(quotaState === 'exhausted' ? { quotaExhaustedAt: new Date().toISOString(), quotaRetryAt: new Date(Date.now() + 3_600_000).toISOString() } : {}), nativeProfile: { env, path: `/tmp/${id}` } } as never);
  const chat = (updatedAt: string, nativeHarness: string, accountId: string, model?: string) => ({ id: updatedAt, route: 'local', nativeHarness, accountId, updatedAt, ...(model ? { model } : {}) }) as never;
  const accounts = [account('claude-a', 'anthropic', 'CLAUDE_CONFIG_DIR'), account('codex-b', 'openai', 'CODEX_HOME')];

  it('uses the initiating account and explicitly selected model', () => {
    expect(agentRoute({ accounts, sessions: [chat('older', 'codex', 'codex-b', 'large'), chat('newer', 'claude', 'claude-a')] }, { sessionId: 'older', model: 'small' })).toMatchObject({ harness: 'codex', model: 'small', account: { id: 'codex-b' } });
  });
  it.each(['copilot', 'gemini', 'opencode', 'custom-acp'])('accepts %s without a provider allowlist', harness => {
    expect(agentRoute({ accounts, sessions: [chat('now', harness, 'claude-a', 'available')] }, {})).toMatchObject({ harness, model: 'available' });
  });
  it('does not substitute another chat when the bound chat is missing', () => {
    expect(agentRoute({ accounts, sessions: [chat('now', 'claude', 'claude-a')] }, { sessionId: 'missing' })).toEqual({ error: expect.stringContaining('no other chat') });
  });
  it('keeps the account a bound chat last ran on natively while the chat is on a gateway model', () => {
    const gatewayChat = { id: 'bound', route: 'gateway', provider: 'gateway', model: 'glm-5', updatedAt: 'z', previousNativeThread: { harness: 'claude', id: 't', accountId: 'claude-a' } } as never;
    expect(agentRoute({ accounts, sessions: [chat('other', 'codex', 'codex-b'), gatewayChat] }, { sessionId: 'bound' })).toMatchObject({ harness: 'claude', account: { id: 'claude-a' } });
  });
  it('says why a bound chat that never ran natively names no account', () => {
    const gatewayChat = { id: 'bound', route: 'gateway', provider: 'gateway', model: 'glm-5', updatedAt: 'z' } as never;
    expect(agentRoute({ accounts, sessions: [chat('other', 'codex', 'codex-b'), gatewayChat] }, { sessionId: 'bound' })).toEqual({ error: expect.stringContaining('never run on a signed-in native harness') });
  });
  it('an agent bound to an account runs on it with no chat, whatever chats exist or which model they are on', () => {
    const gatewayChat = { id: 'g', route: 'gateway', provider: 'gateway', model: 'glm-5', updatedAt: 'z' } as never;
    const route = agentRoute({ accounts, sessions: [gatewayChat] }, { accountId: 'codex-b' });
    expect(route).toMatchObject({ harness: 'codex', account: { id: 'codex-b' } });
    expect(route).not.toHaveProperty('sessionId');
    expect(agentRoute({ accounts, sessions: [] }, { accountId: 'claude-a', sessionId: 'ignored' })).toMatchObject({ harness: 'claude', account: { id: 'claude-a' } });
  });
  it('an account-bound agent says which account is unusable and moves only within its own vendor', () => {
    expect(agentRoute({ accounts, sessions: [] }, { accountId: 'nope' })).toEqual({ error: expect.stringContaining('is not on this computer') });
    const spent = [account('a', 'openai', 'CODEX_HOME', 'exhausted'), account('b', 'openai', 'CODEX_HOME'), account('c', 'anthropic', 'CLAUDE_CONFIG_DIR')];
    expect(agentRoute({ accounts: spent, sessions: [] }, { accountId: 'a' })).toMatchObject({ account: { id: 'b' }, movedFrom: expect.any(String) });
    expect(agentRoute({ accounts: [spent[0]!, spent[2]!], sessions: [] }, { accountId: 'a' })).toEqual({ error: expect.stringContaining('has no usage left') });
  });
  it('moves to another account of the same vendor on quota exhaustion', () => {
    const accounts = [account('a', 'openai', 'CODEX_HOME', 'exhausted'), account('b', 'openai', 'CODEX_HOME')];
    expect(agentRoute({ accounts, sessions: [chat('now', 'codex', 'a')] }, { model: 'small' })).toMatchObject({ account: { id: 'b' }, model: 'small' });
  });
  it('does not move into another harness when quota is exhausted', () => {
    const spent = [account('a', 'openai', 'CODEX_HOME', 'exhausted'), account('b', 'anthropic', 'CLAUDE_CONFIG_DIR')];
    expect(agentRoute({ accounts: spent, sessions: [chat('z', 'codex', 'a'), chat('a', 'claude', 'b')] }, {})).toEqual({ error: expect.stringContaining('has no usage left') });
  });
  it('does not retry an already attempted account', () => {
    expect(agentRoute({ accounts, sessions: [chat('now', 'codex', 'codex-b')] }, { attempted: new Map([['codex-b', Date.now()]]) })).toEqual({ error: expect.stringContaining('has no usage left') });
  });
});
