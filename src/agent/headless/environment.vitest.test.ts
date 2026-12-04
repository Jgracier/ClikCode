import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { AiHarnessAccount } from '../../harness/definition.js';
import { isolatedHelperEnvironment } from './environment.js';
vi.mock('../../runtime/lazy-bridge.js', () => ({
  allLocalHarnesses: () => [{ authEnv: ['UNRELATED_API_KEY'] }],
  localHarnessForCommand: (command: string) => ({ signInOptional: command === 'free-fixture', authFiles: [{ path: '${HOME}/auth.json' }] }),
}));
it('links only authentication, redirects history, and removes unrelated API credentials', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'helper-profile-'));
  try {
    const source = join(dir, 'source'), scratch = join(dir, 'scratch');
    await mkdir(source); await mkdir(scratch);
    await writeFile(join(source, 'auth.json'), 'credential');
    await writeFile(join(source, 'history.json'), 'private history');
    vi.stubEnv('UNRELATED_API_KEY', 'unrelated');
    const account = { nativeProfile: { env: 'HOME', path: source } } as AiHarnessAccount;
    const env = await isolatedHelperEnvironment('fixture', account, scratch);
    expect(env.HOME).toBe(join(scratch, 'home'));
    expect(env.UNRELATED_API_KEY).toBe('');
    expect(await readFile(join(env.HOME!, 'auth.json'), 'utf8')).toBe('credential');
    await expect(readFile(join(env.HOME!, 'history.json'))).rejects.toThrow();
    await writeFile(join(env.HOME!, 'auth.json'), 'refreshed');
    expect(await readFile(join(source, 'auth.json'), 'utf8')).toBe('refreshed');
  } finally { vi.unstubAllEnvs(); await rm(dir, { recursive: true, force: true }); }
});
it('refuses missing credentials instead of using a shared login', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'helper-profile-'));
  try {
    await expect(isolatedHelperEnvironment('fixture', { nativeProfile: { env: 'HOME', path: join(dir, 'missing') } } as AiHarnessAccount, dir)).rejects.toThrow(/no declared authentication files/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
it('supports a harness whose catalog explicitly permits signed-out free models', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'helper-profile-'));
  try {
    const env = await isolatedHelperEnvironment('free-fixture', { nativeProfile: { env: 'HOME', path: join(dir, 'missing') } } as AiHarnessAccount, dir);
    expect(env.HOME).toBe(join(dir, 'home'));
  } finally { await rm(dir, { recursive: true, force: true }); }
});
