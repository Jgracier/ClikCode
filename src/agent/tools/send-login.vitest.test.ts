import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { lockCredentialVault, readNamedSecret, saveLoginFields, setLoginRejected } from '../computer/credential-vault.js';
import { addDestination } from '../computer/secret-destinations.js';
import { forgetSecrets } from '../computer/secret-scrubber.js';
import { sendLogin } from './send-login.js';

const PASSWORD = 'Gen-Pw-7hQ2mN9pR4sT6v';
let dir = '';
const oldPath = process.env.PATH;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'clikcode-sendlogin-'));
  const bin = join(dir, 'bin');
  await mkdir(bin);
  process.env.PATH = `${bin}:${oldPath}`;
  // A destination of the user's own: basic auth as JSON on stdin, and a password-only one.
  await writeFile(join(bin, 'sink'), `#!/bin/sh\nprintf '%s\\n' "$@" > "${dir}/argv-$1"; cat > "${dir}/stdin-$1"; echo stored\n`);
  await chmod(join(bin, 'sink'), 0o755);
  await addDestination(dir, 'test-basic', { run: ['sink', 'basic', '{{integration}}'], stdin: '{"username":"{{username}}","password":"{{secret|json}}"}' });
  await addDestination(dir, 'test-key', { run: ['sink', 'key'], stdin: '{{secret}}' });
});
afterEach(async () => { process.env.PATH = oldPath; forgetSecrets(); lockCredentialVault(dir); await rm(dir, { recursive: true, force: true }); });
const ctx = () => ({ stateDir: dir });

it('sends the saved username and password to a basic destination, on stdin, and shows neither', async () => {
  await saveLoginFields(dir, 'https://app.acme.com/signup', { username: 'bot@example.com', password: PASSWORD });
  const result = await sendLogin({ site: 'app.acme.com', to: 'test-basic', with: { integration: 'acme' } }, ctx());
  expect(result.isError).toBeUndefined();
  expect(result.output).toContain('SENT - test-basic (acme): stored');
  expect(result.output).not.toContain(PASSWORD);
  expect(result.output).not.toContain('bot@example.com');
  expect(result.structuredContent).toMatchObject({ kind: 'delivery', deliveries: [{ ok: true }] });
  expect(JSON.stringify(result.structuredContent)).not.toContain(PASSWORD);
  expect(JSON.stringify(result.structuredContent)).not.toContain('bot@example.com');
  expect(JSON.parse(await readFile(join(dir, 'stdin-basic'), 'utf8'))).toEqual({ username: 'bot@example.com', password: PASSWORD });
  expect(await readFile(join(dir, 'argv-basic'), 'utf8')).not.toContain(PASSWORD);
});

it('keeps the password under a secret name, alone or while sending, says when a destination takes no username, and keeps a given username', async () => {
  await saveLoginFields(dir, 'https://acme.com', { email: 'bot@example.com', password: PASSWORD });
  const alone = await sendLogin({ site: 'acme.com', secret_name: 'acme-42/password' }, ctx());
  expect(alone.output).toContain('saved as the secret "acme-42/password"');
  expect(alone.output).not.toContain(PASSWORD);
  expect(await readNamedSecret(dir, 'acme-42/password')).toBe(PASSWORD);
  const followed: string[] = [];
  const result = await sendLogin({ site: 'https://acme.com', secret_name: 'acme-43/password', follow: async name => { followed.push(name); }, send_to: [{ to: 'test-key' }, { to: 'test-basic', with: { integration: 'acme', username: 'other-user' } }] }, ctx());
  expect(result.isError).toBeUndefined();
  expect(followed).toEqual(['acme-43/password']);
  expect(await readNamedSecret(dir, 'acme-43/password')).toBe(PASSWORD);
  expect(await readFile(join(dir, 'stdin-key'), 'utf8')).toBe(PASSWORD);
  expect(JSON.parse(await readFile(join(dir, 'stdin-basic'), 'utf8'))).toEqual({ username: 'other-user', password: PASSWORD });
  expect(result.output).toContain('test-key takes no username');
});

it('refuses with the real reason: no login, several logins, a refused login, an unknown username, an unknown destination', async () => {
  expect((await sendLogin({ site: 'none.example.com', to: 'test-key' }, ctx())).output).toContain('No login is saved for none.example.com');
  const one = await saveLoginFields(dir, 'https://two.example.com', { username: 'a@example.com', password: 'pw-a-123456' });
  await saveLoginFields(dir, 'https://two.example.com', { username: 'b@example.com', password: 'pw-b-123456' });
  expect((await sendLogin({ site: 'two.example.com', to: 'test-key' }, ctx())).output).toContain('2 saved logins; say which with label');
  expect((await sendLogin({ site: 'two.example.com', label: 'b@example.com', to: 'test-key' }, ctx())).isError).toBeUndefined();
  await setLoginRejected(dir, 'https://two.example.com', one, true);
  expect((await sendLogin({ site: 'two.example.com', label: 'a@example.com', to: 'test-key' }, ctx())).output).toContain('was refused by the site earlier');
  await saveLoginFields(dir, 'https://early.example.com', { username: '(email not captured)', password: 'pw-c-123456' });
  const missing = await sendLogin({ site: 'early.example.com', to: 'test-basic', with: { integration: 'x' } }, ctx());
  expect(missing.output).toContain('has no username or email yet');
  expect(missing.structuredContent).toEqual({ kind: 'delivery', deliveries: [], cause: 'username-missing' });
  expect((await sendLogin({ site: 'two.example.com', label: 'b@example.com', to: 'nowhere' }, ctx())).output).toContain('no destination named "nowhere"');
});

it('types missing accounts and selects only password logins', async () => {
  expect((await sendLogin({ site: 'absent.example', to: 'test-key' }, ctx())).structuredContent).toMatchObject({ cause: 'login-missing' });
  await saveLoginFields(dir, 'https://mixed.example', { email: 'password@example.com', password: PASSWORD });
  await saveLoginFields(dir, 'https://mixed.example', { email: 'provider@example.com' }, undefined, { method: 'google' });
  expect((await sendLogin({ site: 'mixed.example', to: 'test-key' }, ctx())).isError).toBeUndefined();
  expect((await sendLogin({ site: 'mixed.example', label: 'provider@example.com', to: 'test-key' }, ctx())).structuredContent).toMatchObject({ cause: 'login-password-missing' });
  expect((await sendLogin({ site: 'mixed.example', label: 'unknown@example.com', to: 'test-key' }, ctx())).structuredContent).toMatchObject({ cause: 'login-account-missing' });
});
