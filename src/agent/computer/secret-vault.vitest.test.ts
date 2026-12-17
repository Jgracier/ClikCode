import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { lockCredentialVault, namedSecretInfo, namedSecretRecord, namedSecretNames, readNamedSecret, saveNamedSecret } from './credential-vault.js';

let dir = '';
afterEach(async () => { if (dir) { lockCredentialVault(dir); await rm(dir, { recursive: true, force: true }); dir = ''; } });

it('saves a secret encrypted, reads it back, and lists only names', async () => {
  dir = await mkdtemp(join(tmpdir(), 'clikcode-secret-'));
  await saveNamedSecret(dir, 'salad/api-key', 'salad_key_0123456789', { url: 'https://example.com' });
  expect(await readNamedSecret(dir, 'salad/api-key')).toBe('salad_key_0123456789');
  expect(await readNamedSecret(dir, 'SALAD/api-key')).toBe('salad_key_0123456789');
  expect(await namedSecretNames(dir)).toEqual(['salad/api-key']);
  const files = await readdir(join(dir, 'computer', 'vault', 'secrets'));
  expect(files).toHaveLength(1);
  const raw = await readFile(join(dir, 'computer', 'vault', 'secrets', files[0]!), 'utf8');
  expect(raw).not.toContain('salad_key');
  expect(raw).not.toContain('salad/api-key');
});

it('overwrites a secret of the same name and refuses bad names, empty values and missing secrets', async () => {
  dir = await mkdtemp(join(tmpdir(), 'clikcode-secret-'));
  await saveNamedSecret(dir, 'a', 'first-value-1', { url: 'https://example.com' });
  await saveNamedSecret(dir, 'a', 'second-value-2', { url: 'https://example.com' });
  expect(await readNamedSecret(dir, 'a')).toBe('second-value-2');
  await expect(saveNamedSecret(dir, '../x', 'v', { url: 'https://example.com' })).rejects.toThrow('secret name');
  await expect(saveNamedSecret(dir, 'b', '', { url: 'https://example.com' })).rejects.toThrow('empty');
  await expect(readNamedSecret(dir, 'nope')).rejects.toThrow('No secret named');
});

it('lists from an in-memory index that follows each file, and looks one name up from its own file', async () => {
  dir = await mkdtemp(join(tmpdir(), 'clikcode-secret-'));
  await saveNamedSecret(dir, 'a/key', 'first-value-1', { url: 'https://example.com' });
  await saveNamedSecret(dir, 'b/key', 'other-value-2', { url: 'https://example.org' });
  expect((await namedSecretInfo(dir)).map(item => item.name)).toEqual(['a/key', 'b/key']);
  expect((await namedSecretRecord(dir, 'b/key'))?.meta?.url).toBe('https://example.org');
  expect(await namedSecretRecord(dir, 'nope')).toBeUndefined();
  await saveNamedSecret(dir, 'c/key', 'third-value-3', { url: 'https://example.net' });
  await saveNamedSecret(dir, 'a/key', 'rotated-value-4', { url: 'https://example.com/new' });
  const again = await namedSecretInfo(dir);
  expect(again.map(item => item.name)).toEqual(['a/key', 'b/key', 'c/key']);
  expect(again[0]!.meta?.rotatedAt).toBeTruthy();
  expect(JSON.stringify(again)).not.toContain('value-');
});
