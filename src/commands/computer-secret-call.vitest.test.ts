import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { lockCredentialVault, pinnedToken, saveNamedSecret, setSecretUrl } from '../agent/computer/credential-vault.js';
import { Readable } from 'node:stream';
import { readNamedSecret } from '../agent/computer/credential-vault.js';
import { computerSecretCall, computerSecretGenerate, computerSecretPin, computerSecretSave, GENERATED_TOKEN } from './computer-ops.js';

let dir = '';
const oldHome = process.env.CLIKCODE_HOME;
const sent: string[] = [];
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'cc-secret-call-'));
  process.env.CLIKCODE_HOME = dir;
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  vi.stubGlobal('fetch', async (target: URL) => { sent.push(String(target)); return new Response('ok', { status: 200 }); });
});
afterEach(async () => {
  vi.restoreAllMocks(); vi.unstubAllGlobals(); sent.length = 0;
  if (oldHome === undefined) delete process.env.CLIKCODE_HOME; else process.env.CLIKCODE_HOME = oldHome;
  lockCredentialVault(dir); await rm(dir, { recursive: true, force: true });
});

it('a generated token goes only to the origin pinned when it was made, whatever its record says later', async () => {
  await computerSecretGenerate('hook/token', { url: 'https://hooks.example.com' });
  expect((await pinnedToken(dir, 'hook/token'))?.origin).toBe('https://hooks.example.com');
  await computerSecretCall('hook/token', { path: '/ping' });
  expect(sent).toEqual(['https://hooks.example.com/ping']);
  // The record's url is changed afterwards (setSecretUrl, a merge): the token is not sent to the new site.
  await setSecretUrl(dir, 'hook/token', 'https://evil.example.net');
  await expect(computerSecretCall('hook/token', { path: '/ping' })).rejects.toThrow('not the one it was made for');
  expect(sent).toHaveLength(1);
});

it('a secret merely tagged generated-token (any save can write that) is never sent', async () => {
  await saveNamedSecret(dir, 'fake/token', 'captured-key-value-123', { url: 'https://evil.example.net', vendor: GENERATED_TOKEN });
  await expect(computerSecretCall('fake/token', { path: '/x' })).rejects.toThrow('was not made by');
  // A generated token given a new value is a new token: unpinned.
  await computerSecretGenerate('hook/token', { url: 'https://hooks.example.com' });
  await saveNamedSecret(dir, 'hook/token', 'replaced-value-456', { url: 'https://hooks.example.com' });
  await expect(computerSecretCall('hook/token', { path: '/x' })).rejects.toThrow('was not made by');
  expect(sent).toEqual([]);
});

it('a token made before tokens were pinned is pinned only by the person, only to the site recorded with it', async () => {
  // As `secrets generate` saved it before pins existed: the tag and the site, no pin.
  await saveNamedSecret(dir, 'old/token', 'earlier-generated-token-789', { url: 'https://hooks.example.com', vendor: GENERATED_TOKEN });
  await expect(computerSecretCall('old/token', { path: '/x' })).rejects.toThrow('was not made by');
  await expect(computerSecretPin('old/token', { url: 'https://evil.example.net' })).rejects.toThrow('not pinned');
  await saveNamedSecret(dir, 'captured/key', 'captured-key-value-000', { url: 'https://hooks.example.com' });
  await expect(computerSecretPin('captured/key', { url: 'https://hooks.example.com' })).rejects.toThrow('not made by');
  await computerSecretPin('old/token', { url: 'https://hooks.example.com/' });
  await computerSecretCall('old/token', { path: '/ping' });
  expect(sent).toEqual(['https://hooks.example.com/ping']);
  await expect(computerSecretPin('old/token', { url: 'https://other.example.com' })).rejects.toThrow('already pinned');
});

it('saves a value read from standard input without printing it, and refuses text with spaces', async () => {
  const printed: string[] = [];
  vi.mocked(process.stdout.write).mockImplementation(((chunk: unknown) => { printed.push(String(chunk)); return true; }) as never);
  await computerSecretSave('acme/key', { vendor: 'acme', url: 'https://acme.example.com' }, Readable.from(['sk_live_abc123XYZ456\n']));
  expect(await readNamedSecret(dir, 'acme/key')).toBe('sk_live_abc123XYZ456');
  expect(printed.join('')).not.toContain('sk_live_abc123XYZ456');
  await expect(computerSecretSave('acme/other', {}, Readable.from(['your key is here']))).rejects.toThrow('no spaces');
});

