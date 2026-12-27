import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const h = vi.hoisted(() => ({ connections: [] as Array<{ url: string; key: string }>, envSeen: [] as Array<NodeJS.ProcessEnv> }));
vi.mock('./session.js', async (original) => ({
  ...await original<typeof import('./session.js')>(),
  CLIKDEPLOY_CHAT_ENV: 'CLIKCODE_CLIKDEPLOY_CHAT',
  clikDeployConnectionCandidates: (env: NodeJS.ProcessEnv) => { h.envSeen.push(env); return h.connections; },
}));

import { forgetHeldAccountSecrets, listAccountSecrets, pullVault, pushVault, readAccountSecret, removeAccountSecret } from './vault.js';
import { CredentialError, allSavedLogins, lockCredentialVault, readNamedSecret, readVaultRecords, saveLoginFields, saveNamedSecret, writeVaultRecord } from '../../agent/computer/credential-vault.js';

const calls: Array<{ url: string; method: string; auth: string; body: any }> = [];
const answer = (status: number, data?: unknown) => new Response(JSON.stringify(status < 300 ? { data } : { error: { message: 'no' } }), { status, headers: { 'content-type': 'application/json' } });
let responder: (url: string, method: string, key: string) => Response = () => answer(200, {});
let dir = '';

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'clikcode-account-vault-'));
  h.connections = [{ url: 'https://deploy.example', key: 'cd_live_machine' }];
  h.envSeen = [];
  calls.length = 0;
  forgetHeldAccountSecrets();
  delete process.env.CLIKCODE_NO_ACCOUNT_VAULT;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    const auth = String((init.headers as Record<string, string>).authorization);
    calls.push({ url, method: String(init.method), auth, body: init.body ? JSON.parse(String(init.body)) : undefined });
    return responder(url, String(init.method), auth);
  }));
});
afterEach(async () => { vi.unstubAllGlobals(); lockCredentialVault(dir); await rm(dir, { recursive: true, force: true }); });

describe('pushing to the account vault', () => {
  it('sends the saved secrets with what is known about them, one way, and reports counts only', async () => {
    await saveNamedSecret(dir, 'me@example.com@acme/key', 'sk-one', { vendor: 'acme', owner: 'me@example.com', url: 'https://acme.com' });
    await saveNamedSecret(dir, 'other/token', 'sk-two', { url: 'https://other.com' });
    responder = () => answer(200, { added: 2, updated: 0, same: 0, older: [] });
    const result = await pushVault(dir);
    expect(result).toMatchObject({ sent: 2, added: 2, account: 'deploy.example' });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ url: 'https://deploy.example/api/user/vault', method: 'PUT', auth: 'Bearer cd_live_machine' });
    const sent = calls[0]!.body.entries as Array<{ name: string; value: string; vendor?: string }>;
    expect(sent.map((entry) => entry.name).sort()).toEqual(['me@example.com@acme/key', 'other/token']);
    expect(sent.find((entry) => entry.name === 'other/token')!.value).toBe('sk-two');
    expect(JSON.stringify(result)).not.toMatch(/sk-one|sk-two/);
  });

  it('sends only the names asked for, and names one that is not saved', async () => {
    await saveNamedSecret(dir, 'acme/key', 'a', { url: 'https://acme.com' });
    await saveNamedSecret(dir, 'beta/key', 'b', { url: 'https://beta.com' });
    responder = () => answer(200, { added: 1, updated: 0, same: 0, older: [] });
    await pushVault(dir, { only: ['acme/key'] });
    expect(calls[0]!.body.entries.map((entry: { name: string }) => entry.name)).toEqual(['acme/key']);
    await expect(pushVault(dir, { only: ['nope/key'] })).rejects.toThrow(/nope\/key/);
  });

  it('never uses the key a canvas turn handed a chat: it asks for this machine\'s own sign-ins', async () => {
    await saveNamedSecret(dir, 'acme/key', 'a', { url: 'https://acme.com' });
    process.env.CLIKCODE_CLIKDEPLOY_CHAT = 'chat-1';
    responder = () => answer(200, { added: 1, updated: 0, same: 0, older: [] });
    try { await pushVault(dir); } finally { delete process.env.CLIKCODE_CLIKDEPLOY_CHAT; }
    expect(h.envSeen.at(-1)!.CLIKCODE_CLIKDEPLOY_CHAT).toBeUndefined();
  });

  it('moves to the next sign-in when one is refused, and says so in words when all are', async () => {
    await saveNamedSecret(dir, 'acme/key', 'a', { url: 'https://acme.com' });
    h.connections = [{ url: 'https://deploy.example', key: 'cd_live_gateway' }, { url: 'https://deploy.example', key: 'cd_live_cli' }];
    responder = (_url, _method, auth) => (auth.endsWith('cd_live_cli') ? answer(200, { added: 1, updated: 0, same: 0, older: [] }) : answer(403));
    expect((await pushVault(dir)).added).toBe(1);
    responder = () => answer(403);
    await expect(pushVault(dir)).rejects.toThrow(/does not reach the account vault/);
  });

  it('says to sign in when the computer is not', async () => {
    h.connections = [];
    await expect(listAccountSecrets()).rejects.toThrow(/clikdeploy login/);
  });
});

describe('reading back from the account', () => {
  it('a name missing here is read from the account; the local copy wins when there is one', async () => {
    responder = (url) => (url.includes('name=remote%2Fkey') ? answer(200, { value: 'from-account' }) : answer(404));
    expect(await readNamedSecret(dir, 'remote/key')).toBe('from-account');
    await saveNamedSecret(dir, 'local/key', 'from-here', { url: 'https://local.com' });
    calls.length = 0;
    expect(await readNamedSecret(dir, 'local/key')).toBe('from-here');
    expect(calls).toHaveLength(0);
  });

  it('is kept in memory for a minute, and a miss is not asked again at once', async () => {
    responder = () => answer(200, { value: 'v' });
    await readAccountSecret('a/key'); await readAccountSecret('a/key');
    expect(calls).toHaveLength(1);
    responder = () => answer(404);
    expect(await readAccountSecret('b/key')).toBeUndefined();
    expect(await readAccountSecret('b/key')).toBeUndefined();
    expect(calls).toHaveLength(2);
  });

  it('a name in neither place is the usual error, and an unreachable or refusing account is a miss, not a crash', async () => {
    responder = () => answer(404);
    await expect(readNamedSecret(dir, 'none/key')).rejects.toBeInstanceOf(CredentialError);
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline'); }));
    expect(await readAccountSecret('down/key')).toBeUndefined();
  });

  it('a push reads this computer only, and CLIKCODE_NO_ACCOUNT_VAULT=1 turns the read-through off', async () => {
    process.env.CLIKCODE_NO_ACCOUNT_VAULT = '1';
    expect(await readAccountSecret('x/key')).toBeUndefined();
    expect(calls).toHaveLength(0);
    delete process.env.CLIKCODE_NO_ACCOUNT_VAULT;
    await expect(readNamedSecret(dir, 'x/key', { local: true })).rejects.toBeInstanceOf(CredentialError);
    expect(calls).toHaveLength(0);
  });
});

describe('the account side of the command', () => {
  it('lists names and removes one from the account', async () => {
    responder = (_url, method) => (method === 'GET' ? answer(200, { entries: [{ name: 'a/key', createdAt: '2026-12-01', pushedAt: '2026-12-02' }] }) : answer(200, { removed: true }));
    expect((await listAccountSecrets()).map((entry) => entry.name)).toEqual(['a/key']);
    expect(await removeAccountSecret('a/key')).toBe(true);
    expect(calls.at(-1)).toMatchObject({ method: 'DELETE', url: 'https://deploy.example/api/user/vault?name=a%2Fkey' });
  });
});

describe('logins and records', () => {
  const RECORD = '0a1b2c3d-0000-4000-8000-000000000002';

  it('a push sends saved logins and records as typed entries, counted, and --only sends neither', async () => {
    await saveNamedSecret(dir, 'acme/key', 'sk-one', { url: 'https://acme.com' });
    const loginId = await saveLoginFields(dir, 'https://site.example', { email: 'me@example.com', password: 'pw-secret' });
    await writeVaultRecord(dir, 'profiles', RECORD, { name: 'work' });
    responder = () => answer(200, { added: 1, updated: 0, same: 0, older: [] });
    const result = await pushVault(dir);
    expect(result).toMatchObject({ sent: 3, logins: 1, records: 1 });
    expect(JSON.stringify(result)).not.toMatch(/pw-secret|sk-one/);
    const sent = calls.flatMap((call) => call.body.entries as Array<{ type?: string; name: string }>);
    expect(sent.find((entry) => entry.type === 'login')?.name).toBe(loginId);
    expect(sent.find((entry) => entry.type === 'record')?.name).toBe(`profiles/${RECORD}`);
    calls.length = 0;
    await pushVault(dir, { only: ['acme/key'] });
    expect(calls.flatMap((call) => call.body.entries as Array<{ type?: string }>).every((entry) => !entry.type)).toBe(true);
  });

  it('a pull adds the account\'s missing secret, login and record here, replaces nothing here, and prints no value', async () => {
    const loginId = '0a1b2c3d-0000-4000-8000-000000000001';
    await saveNamedSecret(dir, 'mine/key', 'local-keeps', { url: 'https://mine.com' });
    responder = (url) => {
      if (url.endsWith('/api/user/vault')) return answer(200, { entries: [
        { name: 'acme/key', createdAt: '2026-12-01T00:00:00.000Z', pushedAt: '2026-12-02', vendor: 'acme', url: 'https://acme.com' },
        { type: 'login', name: loginId, createdAt: '2026-12-01T00:00:00.000Z', pushedAt: '2026-12-02' },
        { type: 'record', name: `profiles/${RECORD}`, createdAt: '2026-12-01T00:00:00.000Z', pushedAt: '2026-12-02' },
      ] });
      if (url.includes('type=login')) return answer(200, { value: JSON.stringify({ origin: 'https://site.example', fields: { password: 'pw-acct' } }) });
      if (url.includes('type=record')) return answer(200, { value: JSON.stringify({ name: 'work' }) });
      return answer(200, { value: 'sk-from-account' });
    };
    const result = await pullVault(dir);
    expect(result).toMatchObject({ added: 3, account: 'deploy.example' });
    expect(JSON.stringify(result)).not.toMatch(/pw-acct|sk-from-account/);
    expect(await readNamedSecret(dir, 'acme/key', { local: true })).toBe('sk-from-account');
    expect(await readNamedSecret(dir, 'mine/key', { local: true })).toBe('local-keeps');
    expect((await allSavedLogins(dir)).length).toBe(1);
    expect((await readVaultRecords<{ name: string }>(dir, 'profiles')).map((record) => record.value.name)).toEqual(['work']);
    expect((await pullVault(dir)).added).toBe(0);
  });
});
