import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { allSavedLogins, auditVault, markSecretRefused, migrateIdentitySecrets, migrateVaultToIdentityNames, scopedIdentity, namedSecretInfo, readNamedSecret, saveIdentitySecret, saveNamedSecret, readIdentitySecret, UNKNOWN_ACCOUNT, forgetSavedLogins, loginLabel, lockCredentialVault, removeSavedLogin, sameSite, saveLoginFields, savedLoginFields, savedLoginsForSite, setLoginRejected, siteKey } from './credential-vault.js';

let dir = '';
afterEach(async () => { if (dir) { lockCredentialVault(dir); await rm(dir, { recursive: true, force: true }); dir = ''; } });

it('generates a local key automatically, stores only encrypted records, and keeps them private to the user', async () => {
  dir = await mkdtemp(join(tmpdir(), 'clikcode-vault-'));
  const secret = 'website-only-secret';
  const id = await saveLoginFields(dir, 'https://signin.aws.amazon.com/login', { accountId: 'account-123', username: 'private@example.com', password: secret });
  expect(await savedLoginsForSite(dir, 'https://signin.aws.amazon.com/elsewhere')).toEqual([{ id, label: 'account-123 · private@example.com', rejected: false, usable: true }]);
  expect(await savedLoginsForSite(dir, 'https://other.example/login')).toEqual([]);
  const vaultDir = join(dir, 'computer', 'vault');
  const items = await readdir(join(vaultDir, 'items'));
  expect(items).toEqual([`${id}.json`]);
  const record = await readFile(join(vaultDir, 'items', items[0]), 'utf8');
  for (const value of [secret, 'private@example.com', 'account-123', 'signin.aws.amazon.com']) expect(record).not.toContain(value);
  expect((await readFile(join(vaultDir, 'vault.key'))).length).toBe(32);
  expect((await stat(join(vaultDir, 'vault.key'))).mode & 0o777).toBe(0o600);
  expect((await stat(join(vaultDir, 'items', items[0]))).mode & 0o777).toBe(0o600);
  lockCredentialVault(dir);
  expect((await savedLoginFields(dir, 'https://signin.aws.amazon.com/login', id)).password).toBe(secret);
  await expect(savedLoginFields(dir, 'https://evil.example/login', id)).rejects.toThrow('does not match');
});

it('lists every account saved for a site by username, in order, and never by password', async () => {
  dir = await mkdtemp(join(tmpdir(), 'clikcode-vault-accounts-'));
  await saveLoginFields(dir, 'https://accounts.google.com/', { username: 'two@example.com', password: 'private-password' });
  await saveLoginFields(dir, 'https://accounts.google.com/', { username: 'one@example.com', password: 'other-password' });
  await saveLoginFields(dir, 'https://example.com/', { username: 'elsewhere@example.com', password: 'x' });
  const logins = await savedLoginsForSite(dir, 'https://accounts.google.com/login');
  expect(logins.map(login => login.label)).toEqual(['one@example.com', 'two@example.com']);
  expect(JSON.stringify(logins)).not.toMatch(/password/);
});

it('labels a login by its non-secret fields only', () => {
  expect(loginLabel({ accountId: '123456789012', username: 'admin', password: 'secret' })).toBe('123456789012 · admin');
  expect(loginLabel({ email: 'a@example.com', username: 'a@example.com', password: 'secret' })).toBe('a@example.com');
  expect(loginLabel({ password: 'secret' })).toBe('Saved login');
});

it('matches a saved login by registrable domain (eTLD+1): any host of the company, never another company or hosting customer', async () => {
  expect(siteKey('https://us-east-2.signin.aws.amazon.com/oauth')).toBe('https://amazon.com');
  expect(siteKey('https://www.example.co.uk/login')).toBe('https://example.co.uk');
  expect(sameSite('https://eu-west-1.signin.aws.amazon.com', 'https://signin.aws.amazon.com/signin')).toBe(true);
  expect(sameSite('https://ca-test.adyen.com/ca/ca/login.shtml', 'https://authn-test.adyen.com/authn/ui/login')).toBe(true);
  expect(sameSite('https://accounts.google.com', 'https://mail.google.com')).toBe(true);
  expect(sameSite('https://www.example.com', 'https://example.com')).toBe(true);
  expect(sameSite('https://acme.vercel.app', 'https://other.vercel.app')).toBe(false);
  expect(sameSite('https://acme.github.io', 'https://other.github.io')).toBe(false);
  expect(sameSite('https://acme.clikdeploy.app', 'https://other.clikdeploy.app')).toBe(false);
  expect(sameSite('https://shop.acme.co.uk', 'https://shop.other.co.uk')).toBe(false);
  expect(sameSite('https://signin.aws.amazon.com', 'https://signin.aws.amazon.com.evil.example')).toBe(false);
  expect(sameSite('https://us-east-2.evil.example', 'https://amazon.com')).toBe(false);
  expect(sameSite('https://adyen.com.evil.example', 'https://adyen.com')).toBe(false);
  expect(sameSite('http://signin.aws.amazon.com', 'https://signin.aws.amazon.com')).toBe(false);
  expect(sameSite('https://app.example.com:8443', 'https://app.example.com')).toBe(false);
  dir = await mkdtemp(join(tmpdir(), 'clikcode-vault-region-'));
  const id = await saveLoginFields(dir, 'https://us-east-2.signin.aws.amazon.com/signin', { accountId: '123456789012', username: 'admin', password: 'x' });
  expect((await savedLoginsForSite(dir, 'https://us-west-2.signin.aws.amazon.com/oauth')).map(login => login.id)).toEqual([id]);
  const adyen = await saveLoginFields(dir, 'https://ca-test.adyen.com/ca/ca/login.shtml', { username: 'admin', password: 'y' });
  expect((await savedLoginsForSite(dir, 'https://authn-test.adyen.com/authn/ui/login')).map(login => login.id)).toEqual([adyen]);
  expect(await savedLoginFields(dir, 'https://authn-test.adyen.com/authn/ui/login', adyen)).toMatchObject({ username: 'admin' });
  expect(await savedLoginsForSite(dir, 'https://adyen.example.com/')).toEqual([]);
});

it('lists saved logins across sites for the user and removes only the one named', async () => {
  dir = await mkdtemp(join(tmpdir(), 'clikcode-vault-manage-'));
  const google = await saveLoginFields(dir, 'https://accounts.google.com/', { username: 'one@example.com', password: 'a' });
  const aws = await saveLoginFields(dir, 'https://signin.aws.amazon.com/', { username: 'admin', password: 'b' });
  expect(await allSavedLogins(dir)).toEqual([
    { id: google, site: 'accounts.google.com', label: 'one@example.com', name: 'Google', baseUrl: 'https://accounts.google.com', method: 'password', complete: true },
    { id: aws, site: 'signin.aws.amazon.com', label: 'admin', name: 'Amazon', baseUrl: 'https://signin.aws.amazon.com', method: 'password', complete: true },
  ].sort((a, b) => a.site.localeCompare(b.site)));
  expect(await removeSavedLogin(dir, google)).toBe(true);
  expect(await removeSavedLogin(dir, google)).toBe(false);
  expect((await allSavedLogins(dir)).map(login => login.id)).toEqual([aws]);
  await expect(removeSavedLogin(dir, '../../etc/passwd')).rejects.toThrow('Invalid');
});

it('remembers a refused password, and a new save clears it', async () => {
  dir = await mkdtemp(join(tmpdir(), 'clikcode-vault-refused-'));
  const url = 'https://accounts.google.com/';
  const id = await saveLoginFields(dir, url, { username: 'one@example.com', password: 'old' });
  await setLoginRejected(dir, url, id, true);
  expect((await savedLoginsForSite(dir, url))[0]!.rejected).toBe(true);
  await saveLoginFields(dir, url, { password: 'new' }, id);
  expect((await savedLoginsForSite(dir, url))[0]!.rejected).toBe(false);
  expect((await savedLoginFields(dir, url, id)).password).toBe('new');
});

it('marks a key its vendor refused, keeps the mark while the value stays, and clears it on rotation', async () => {
  dir = await mkdtemp(join(tmpdir(), 'clikcode-vault-key-refused-'));
  const refused = async (): Promise<string | undefined> => (await namedSecretInfo(dir)).find(item => item.name === 'acme/key')?.meta?.refusedAt;
  expect(await markSecretRefused(dir, 'acme/key')).toBe(false);
  await saveNamedSecret(dir, 'acme/key', 'value-one', { url: 'https://acme.example' });
  expect(await markSecretRefused(dir, 'acme/key')).toBe(true);
  expect(await refused()).toBeTruthy();
  await saveNamedSecret(dir, 'acme/key', 'value-one', { owner: 'ops' });
  expect(await refused()).toBeTruthy();
  await saveNamedSecret(dir, 'acme/key', 'value-two');
  expect(await refused()).toBeUndefined();
});

it('keeps one entry for an account saved again, with its newest password', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'clikcode-vault-same-'));
  try {
    await saveLoginFields(dir, 'https://app.example.com/login', { username: 'Me@Example.com', password: 'first-pass-1' });
    await saveLoginFields(dir, 'https://app.example.com/login', { username: 'me@example.com', password: 'second-pass-2' });
    await saveLoginFields(dir, 'https://app.example.com/login', { username: 'other@example.com', password: 'other-pass-3' });
    const logins = await savedLoginsForSite(dir, 'https://app.example.com/');
    expect(logins).toHaveLength(2);
    const mine = logins.find(login => login.label.toLowerCase() === 'me@example.com')!;
    expect((await savedLoginFields(dir, 'https://app.example.com/', mine.id)).password).toBe('second-pass-2');
  } finally { lockCredentialVault(dir); await rm(dir, { recursive: true, force: true }); }
});

it('a sign-up placeholder that learns an email already saved for the site becomes that one entry, keeping the older password', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'clikcode-vault-merge-'));
  try {
    const existing = await saveLoginFields(dir, 'https://app.example.com/login', { username: 'me@example.com', password: 'old-pass-1' });
    const held = await saveLoginFields(dir, 'https://app.example.com/signup', { username: UNKNOWN_ACCOUNT, password: 'new-pass-2' });
    expect(await savedLoginsForSite(dir, 'https://app.example.com/')).toHaveLength(2);
    expect(await saveLoginFields(dir, 'https://app.example.com/signup', { username: 'me@example.com', password: 'new-pass-2' }, held)).toBe(held);
    const logins = await savedLoginsForSite(dir, 'https://app.example.com/');
    expect(logins.map(login => login.id)).toEqual([held]);
    expect(logins.map(login => login.id)).not.toContain(existing);
    const fields = await savedLoginFields(dir, 'https://app.example.com/', held);
    expect(fields.password).toBe('new-pass-2');
    expect(fields.previous_password).toBe('old-pass-1');
  } finally { lockCredentialVault(dir); await rm(dir, { recursive: true, force: true }); }
});

it('forgets the saved logins of one site, or one account of it, and reports only a count', async () => {
  dir = await mkdtemp(join(tmpdir(), 'clikcode-vault-forget-'));
  await saveLoginFields(dir, 'https://www.wordnik.com/', { username: 'one@example.com', password: 'a' });
  await saveLoginFields(dir, 'https://www.wordnik.com/', { username: 'two@example.com', password: 'b' });
  const other = await saveLoginFields(dir, 'https://example.com/', { username: 'one@example.com', password: 'c' });
  expect(await forgetSavedLogins(dir, 'wordnik.com', 'ONE@example.com')).toBe(1);
  expect(await forgetSavedLogins(dir, 'wordnik.com', 'nobody@example.com')).toBe(0);
  expect(await forgetSavedLogins(dir, 'https://wordnik.com/login')).toBe(1);
  expect((await allSavedLogins(dir)).map(login => login.id)).toEqual([other]);
  await expect(forgetSavedLogins(dir, '')).rejects.toThrow('Name the site');
});

describe('vault writes and reads that survive each other', () => {
  it('two saves of one account at once leave one entry: the read-modify-write is locked', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'clikcode-vault-race-'));
    try {
      await Promise.all([
        saveLoginFields(dir, 'https://race.example.com/login', { username: 'ada@example.com', password: 'first-pass-1' }),
        saveLoginFields(dir, 'https://race.example.com/login', { username: 'ada@example.com', password: 'second-pass-2' }),
      ]);
      expect(await savedLoginsForSite(dir, 'https://race.example.com/')).toHaveLength(1);
    } finally { lockCredentialVault(dir); await rm(dir, { recursive: true, force: true }); }
  });

  it('one damaged login does not break every lookup: it is skipped and reported by the audit', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'clikcode-vault-bad-'));
    try {
      await saveLoginFields(dir, 'https://good.example.com/login', { username: 'ada@example.com', password: 'pass-good-1' });
      const bad = '0f0f0f0f-0000-4000-8000-000000000000';
      await writeFile(join(dir, 'computer', 'vault', 'items', `${bad}.json`), 'not-a-sealed-item', { mode: 0o600 });
      expect(await savedLoginsForSite(dir, 'https://good.example.com/')).toHaveLength(1);
      expect((await auditVault(dir)).unreadableLogins).toEqual([bad]);
    } finally { lockCredentialVault(dir); await rm(dir, { recursive: true, force: true }); }
  });

  it('a saved secret that cannot be opened is never "not saved" (nor marked as no such secret)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'clikcode-vault-damaged-'));
    try {
      await saveNamedSecret(dir, 'acme/key', 'value-one', { url: 'https://acme.example.com' });
      const [file] = await readdir(join(dir, 'computer', 'vault', 'secrets'));
      await writeFile(join(dir, 'computer', 'vault', 'secrets', file!), 'not-a-sealed-secret', { mode: 0o600 });
      await expect(readNamedSecret(dir, 'acme/key')).rejects.toThrow(/saved but could not be opened/);
      await expect(markSecretRefused(dir, 'acme/key')).rejects.toThrow();
      await expect(readNamedSecret(dir, 'other/key')).rejects.toThrow(/No secret named/);
    } finally { lockCredentialVault(dir); await rm(dir, { recursive: true, force: true }); }
  });

  it('writes leave no partial or temporary files behind', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'clikcode-vault-atomic-'));
    try {
      await saveNamedSecret(dir, 'acme/key', 'value-atomic-1', { url: 'https://acme.example.com' });
      await saveNamedSecret(dir, 'acme/key', 'value-atomic-2', { url: 'https://acme.example.com' });
      expect((await readdir(join(dir, 'computer', 'vault', 'secrets'))).every(name => /^[0-9a-f]{32}\.json$/.test(name))).toBe(true);
      expect(await readNamedSecret(dir, 'acme/key')).toBe('value-atomic-2');
    } finally { lockCredentialVault(dir); await rm(dir, { recursive: true, force: true }); }
  });

  it('sign-ups whose email is not known yet each keep their own entry, and take the email once it is seen', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'clikcode-vault-unknown-'));
    try {
      const first = await saveLoginFields(dir, 'https://site.example.com/signup', { username: UNKNOWN_ACCOUNT, password: 'pw-first-111' });
      const second = await saveLoginFields(dir, 'https://site.example.com/signup', { username: UNKNOWN_ACCOUNT, password: 'pw-second-222' });
      expect(second).not.toBe(first);
      expect(await savedLoginsForSite(dir, 'https://site.example.com/')).toHaveLength(2);
      expect((await savedLoginFields(dir, 'https://site.example.com/', first)).password).toBe('pw-first-111');
      await saveLoginFields(dir, 'https://site.example.com/signup', { username: 'ada@example.com' }, first);
      expect((await savedLoginsForSite(dir, 'https://site.example.com/')).map(login => login.label).sort()).toEqual([UNKNOWN_ACCOUNT, 'ada@example.com']);
    } finally { lockCredentialVault(dir); await rm(dir, { recursive: true, force: true }); }
  });
});

describe('a secret is named by the identity it belongs to', () => {
  it('saves the same identity and kind twice as one entry holding the newer value', async () => {
    dir = await mkdtemp(join(tmpdir(), 'clikcode-vault-'));
    await saveNamedSecret(dir, 'owner@example.com/api-key', 'first-value', { vendor: 'acme', url: 'https://acme.example.com' });
    await saveNamedSecret(dir, 'Owner@Example.com/API-KEY', 'second-value', { vendor: 'acme', url: 'https://acme.example.com' });
    const names = await namedSecretInfo(dir);
    expect(names.map((entry) => entry.name.toLowerCase()).filter((name) => name === 'owner@example.com/api-key')).toEqual(['owner@example.com/api-key']);
    expect(await readNamedSecret(dir, 'owner@example.com/api-key')).toBe('second-value');
    // One file, not a twin: the name is the identity, so a second save is a rotation.
    expect(await readdir(join(dir, 'computer/vault/secrets'))).toHaveLength(1);
  });

  it('saveIdentitySecret twice leaves one entry with the newer value', async () => {
    dir = await mkdtemp(join(tmpdir(), 'clikcode-vault-'));
    await saveIdentitySecret(dir, 'owner@example.com', 'api-key', 'first-value', { vendor: 'acme', url: 'https://acme.example.com' });
    await saveIdentitySecret(dir, 'Owner@Example.com', 'api-key', 'second-value', { vendor: 'acme', url: 'https://acme.example.com' });
    expect((await namedSecretInfo(dir)).map((entry) => entry.name)).toEqual(['owner@example.com/api-key']);
    expect(await readIdentitySecret(dir, 'owner@example.com', 'api-key')).toBe('second-value');
    expect(await readdir(join(dir, 'computer/vault/secrets'))).toHaveLength(1);
  });

  it('takes an email address or a phone number as the identity, and names the kind', async () => {
    dir = await mkdtemp(join(tmpdir(), 'clikcode-vault-'));
    await saveNamedSecret(dir, '+15555550101/auth-token', 'token-value', { vendor: 'acme', url: 'https://acme.example.com' });
    await saveNamedSecret(dir, '+15555550101/api-key', 'key-value', { vendor: 'acme', url: 'https://acme.example.com' });
    expect((await namedSecretInfo(dir)).map((entry) => entry.name).sort()).toEqual(['+15555550101/api-key', '+15555550101/auth-token']);
  });
});


  it('scopes the same owner per vendor so different vendors do not collide', async () => {
    dir = await mkdtemp(join(tmpdir(), 'clikcode-vault-'));
    expect(scopedIdentity('owner@example.com', { vendor: 'twilio' }, 'twilio/key')).toBe('owner@example.com@twilio');
    await saveNamedSecret(dir, 'owner@example.com@twilio/api-key', 'twilio-value', { vendor: 'twilio', url: 'https://twilio.com', owner: 'owner@example.com' });
    await saveNamedSecret(dir, 'owner@example.com@groq/api-key', 'groq-value', { vendor: 'groq', url: 'https://groq.com', owner: 'owner@example.com' });
    expect(await readNamedSecret(dir, 'owner@example.com@twilio/api-key')).toBe('twilio-value');
    expect(await readNamedSecret(dir, 'owner@example.com@groq/api-key')).toBe('groq-value');
    expect((await namedSecretInfo(dir)).map((e) => e.name).sort()).toEqual(['owner@example.com@groq/api-key', 'owner@example.com@twilio/api-key']);
  });

  it('default migration keeps different vendors separate and folds only matching copies', async () => {
    dir = await mkdtemp(join(tmpdir(), 'clikcode-vault-'));
    const twilio = { vendor: 'twilio', url: 'https://twilio.com', owner: 'owner@example.com' };
    const groq = { vendor: 'groq', url: 'https://groq.com', owner: 'owner@example.com' };
    await saveNamedSecret(dir, 'twilio/key', 'twilio-value', twilio);
    await saveNamedSecret(dir, 'twilio-twilio-voice-v1/key', 'twilio-value', twilio);
    await saveNamedSecret(dir, 'groq/key', 'groq-value', groq);
    const result = await migrateVaultToIdentityNames(dir, {});
    expect(result.conflicting).toEqual([]);
    expect(await readNamedSecret(dir, 'owner@example.com@twilio/api-key')).toBe('twilio-value');
    expect(await readNamedSecret(dir, 'owner@example.com@groq/api-key')).toBe('groq-value');
    expect(await readNamedSecret(dir, 'twilio/key')).toBe('twilio-value');
    expect(await readNamedSecret(dir, 'groq/key')).toBe('groq-value');
    expect(JSON.stringify(result)).not.toContain('twilio-value');
    expect(JSON.stringify(result)).not.toContain('groq-value');
  });

describe('migrating vendor-named copies to identity names', () => {
  const say = {
    identityOf: (entry: { name: string; meta?: { owner?: string } }) => entry.meta?.owner,
    kindOf: () => 'api-key' as const,
  };
  it('keeps one entry per identity+kind when the copies agree, retires the aliases, and never reports a value', async () => {
    dir = await mkdtemp(join(tmpdir(), 'clikcode-vault-'));
    const meta = { vendor: 'twilio', url: 'https://twilio.com', owner: 'owner@example.com' };
    await saveNamedSecret(dir, 'twilio/key', 'same-value-123', meta);
    await saveNamedSecret(dir, 'twilio-twilio-voice-v1/key', 'same-value-123', meta);
    await saveNamedSecret(dir, 'twilio-twilio-messaging-v1/key', 'same-value-123', meta);
    const result = await migrateIdentitySecrets(dir, say);
    // Every vendor copy is merged (the one whose value was kept included: its value now lives under the identity name).
    expect(result.kept.map((entry) => entry.alias).sort()).toEqual(['twilio-twilio-messaging-v1/key', 'twilio-twilio-voice-v1/key', 'twilio/key']);
    expect(result.conflicting).toEqual([]);
    expect(await readNamedSecret(dir, 'owner@example.com/api-key')).toBe('same-value-123');
    // Retired vendor names still resolve through the recorded alias, without recreating copies.
    expect(await readNamedSecret(dir, 'twilio/key')).toBe('same-value-123');
    expect(await readIdentitySecret(dir, 'owner@example.com', 'api-key')).toBe('same-value-123');
    const names = (await namedSecretInfo(dir)).map((entry) => entry.name);
    expect(names.filter((name) => !name.includes('/api-key') || name.startsWith('owner@'))).toEqual(['owner@example.com/api-key']);
    // Nothing it returns carries a value.
    expect(JSON.stringify(result)).not.toContain('same-value-123');
  });

  it('keeps the newest and reports a copy that disagrees instead of retiring it', async () => {
    dir = await mkdtemp(join(tmpdir(), 'clikcode-vault-'));
    const meta = { vendor: 'twilio', url: 'https://twilio.com', owner: 'owner@example.com' };
    await saveNamedSecret(dir, 'twilio/key', 'older-value', meta);
    await saveNamedSecret(dir, 'twilio-voice/key', 'newer-value', meta);
    const result = await migrateIdentitySecrets(dir, say);
    expect(result.conflicting.map((entry) => entry.alias)).toEqual(['twilio/key']);
    expect(await readNamedSecret(dir, 'owner@example.com/api-key')).toBe('newer-value');
    // The disagreeing copy is still there: nothing was lost.
    expect(await readNamedSecret(dir, 'twilio/key')).toBe('older-value');
  });

  it('changes nothing in a dry run', async () => {
    dir = await mkdtemp(join(tmpdir(), 'clikcode-vault-'));
    const meta = { vendor: 'twilio', url: 'https://twilio.com', owner: 'owner@example.com' };
    await saveNamedSecret(dir, 'twilio/key', 'same-value', meta);
    const before = (await namedSecretInfo(dir)).map((entry) => entry.name);
    const result = await migrateIdentitySecrets(dir, say, { dryRun: true });
    expect(result.renamed.length).toBe(1);
    expect((await namedSecretInfo(dir)).map((entry) => entry.name)).toEqual(before);
  });
});
