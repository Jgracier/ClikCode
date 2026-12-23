/** One policy for every per-harness cache: what is derived from the vendor's
 * binary or files is remembered for exactly as long as they are unchanged --
 * no clock -- and an update invalidates it the moment it lands.
 *
 * Proved against a real executable on a real PATH rather than a mock, since
 * the whole point is what a stat of the actual file says. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chmod, mkdir, mkdtemp, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspectNativeHarness, inspectNativeHarnessForPicker } from './transport/native/inspect.js';
import { nativeModelCatalog, nativeModelLabel, nativeModelCatalogForPicker, resetModelCatalogMemo } from './accounts/model-catalog.js';
import { harnessNeedsLogin } from '../commands/account.js';
import type { AiHarnessAccount, AiLocalHarnessDefinition } from './definition.js';
import { readFile } from 'node:fs/promises';

let dir: string;
const previousPath = process.env.PATH;
let tick = 1_800_000_000;

/** Rewrite the fake CLI and move its mtime forward: what an update does. */
async function install(name: string, version: string, extra = ''): Promise<void> {
  const path = join(dir, name);
  await writeFile(path, `#!/bin/sh\n# ${extra}\necho "${name} ${version}"\n`);
  await chmod(path, 0o755);
  tick += 60;
  await utimes(path, tick, tick);
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'clikcode-cache-policy-'));
  process.env.PATH = `${dir}:${previousPath}`;
});

afterAll(async () => {
  process.env.PATH = previousPath;
  await rm(dir, { recursive: true, force: true });
});

describe('install and version', () => {
  const spec = { command: 'fakecli', binary: 'fakecli', displayName: 'Fake CLI' };

  it('sees an update at once, not a minute later', async () => {
    await install('fakecli', '1.0.0');
    expect((await inspectNativeHarness(spec)).version).toContain('1.0.0');
    await install('fakecli', '2.0.0');
    // The 60-second clock this replaced would have answered 1.0.0 here.
    expect((await inspectNativeHarness(spec)).version).toContain('2.0.0');
  });

  it('sees an install at once, where it had said "not installed"', async () => {
    const later = { command: 'latecli', binary: 'latecli', displayName: 'Late CLI' };
    expect((await inspectNativeHarnessForPicker(later)).installed).toBe(false);
    await install('latecli', '1.0.0');
    expect((await inspectNativeHarnessForPicker(later)).installed).toBe(true);
  });
});

describe('Claude\'s models', () => {
  /** The catalog Claude Code keeps in its config directory (claude-models.ts), as the model-selector service served it. */
  const catalog = async (profile: string, opus: string, name: string, fetchedAt: number): Promise<void> => {
    const directory = join(profile, 'cache', 'model-catalog');
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, 'u-o-cc.json'), JSON.stringify({ version: 2, fetchedAt, catalog: { surface: 'cc', config: {
      id: 'cc', models: [{ id: opus, name }, { id: 'claude-sonnet-5', name: 'Sonnet 5' }],
      provider_alias_targets: { opus: { default: opus }, sonnet: { default: 'claude-sonnet-5' } },
    } } }));
  };

  it('follows the catalog Claude Code fetched across an update, with no clock involved', async () => {
    const profile = await mkdtemp(join(tmpdir(), 'clikcode-claude-profile-'));
    const harness = { command: 'claude', modelStrategy: 'claude-table', binary: 'claude', displayName: 'Claude Code', modelCatalogFiles: ['settings.json'] } as unknown as AiLocalHarnessDefinition;
    const account = { id: 'a', provider: 'anthropic', label: 'work', models: [], status: 'ready', nativeProfile: { env: 'CLAUDE_CONFIG_DIR', path: profile } } as unknown as AiHarnessAccount;
    try {
      await install('claude', '2.1.357', 'no table in this bundle');
      await catalog(profile, 'claude-opus-5', 'Opus 5', 1);
      const before = await nativeModelCatalog(harness, account);
      expect(before.labels?.opus).toBe('Opus 5');
      expect(nativeModelLabel('claude', 'opus')).toBe('Opus 5');

      await catalog(profile, 'claude-opus-5-5', 'Opus 5.5 with a longer name', 2);
      const after = await nativeModelCatalog(harness, account);
      expect(after.labels?.opus).toBe('Opus 5.5 with a longer name');
      expect(nativeModelLabel('claude', 'opus')).toBe('Opus 5.5 with a longer name');
      expect(after.models).toEqual(expect.arrayContaining(['opus', 'sonnet']));

      // Changing the vendor's own setting is a change too.
      await writeFile(join(profile, 'settings.json'), JSON.stringify({ model: 'sonnet' }));
      expect((await nativeModelCatalog(harness, account)).configured).toBe('sonnet');
    } finally {
      await rm(profile, { recursive: true, force: true });
    }
  });
});

describe('model catalog persistence and stale-while-revalidate', () => {
  it('persists discovered models to disk and reloads on fresh memory state', async () => {
    const stateHome = await mkdtemp(join(tmpdir(), 'clikcode-test-state-'));
    process.env.CLIKCODE_HOME = stateHome;
    const profile = await mkdtemp(join(tmpdir(), 'clikcode-test-profile-'));
    const harness = { command: 'claude', modelStrategy: 'claude-table', binary: 'claude', displayName: 'Claude Code', modelCatalogFiles: ['settings.json'] } as unknown as AiLocalHarnessDefinition;
    const account = { id: 'test-account', provider: 'anthropic', label: 'test', models: [], status: 'ready', nativeProfile: { env: 'CLAUDE_CONFIG_DIR', path: profile } } as unknown as AiHarnessAccount;

    try {
      await install('claude', '2.1.285', '{id:"claude-sonnet-5",family:"sonnet",display_name:"Sonnet 5",provider_ids:{}}');
      resetModelCatalogMemo();

      const first = await nativeModelCatalog(harness, account);
      expect(first.models).toContain('sonnet');

      // Verify model-catalog.json was written to disk
      const memoFile = join(stateHome, 'model-catalog.json');
      const raw = await readFile(memoFile, 'utf8');
      expect(raw).toContain('claude:');

      // Clear in-memory cache to simulate fresh process
      resetModelCatalogMemo();

      // Read again - should hit disk memo and match
      const second = await nativeModelCatalog(harness, account);
      expect(second.models).toContain('sonnet');

      // Test picker with stale-while-revalidate
      const pickerResult = await nativeModelCatalogForPicker(harness, account);
      expect(pickerResult.models).toContain('sonnet');
    } finally {
      delete process.env.CLIKCODE_HOME;
      resetModelCatalogMemo();
      // The picker's discovery keeps running after it returns, by design, and
      // can still be writing its memo into stateHome here. Retrying the rm is
      // Node's own answer to exactly that ENOTEMPTY race.
      await rm(stateHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
      await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
    }
  });

  it('decides harnessNeedsLogin from the credential on disk, never by running the vendor', async () => {
    // A status command that would be run here (and could start a sign-in) leaves a mark.
    const root = await mkdtemp(join(tmpdir(), 'needs-login-'));
    const marker = join(root, 'ran');
    const binary = join(root, 'vendor');
    await writeFile(binary, `#!/bin/sh\ntouch ${marker}\necho '{"loggedIn":true}'\n`, { mode: 0o755 });
    const harness = {
      command: 'needs-login-fake', binary, statusArgv: ['status'], loginArgv: ['login'],
      authFiles: [{ path: '${FAKE_PROFILE}/auth.json' }],
    } as unknown as AiLocalHarnessDefinition;
    expect(await harnessNeedsLogin(harness, { FAKE_PROFILE: root })).toBe(true);
    await writeFile(join(root, 'auth.json'), '{"token":"t"}');
    expect(await harnessNeedsLogin(harness, { FAKE_PROFILE: root })).toBe(false);
    // A key in the profile's environment is a sign-in of its own.
    expect(await harnessNeedsLogin({ ...harness, authEnv: ['FAKE_KEY'] } as AiLocalHarnessDefinition, { FAKE_PROFILE: join(root, 'none'), FAKE_KEY: 'k' })).toBe(false);
    await expect(stat(marker)).rejects.toThrow();
    await rm(root, { recursive: true, force: true });
  });
});

