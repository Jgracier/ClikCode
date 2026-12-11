import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AiCustomAcpHarnessInput, AiLocalHarnessDefinition } from './definition.js';
import {
  addCustomAcpHarness, customAcpConfigPath, parseCustomAcpConfig, readCustomAcpConfig,
  reloadCustomAcpHarnesses, removeCustomAcpHarness, resetCustomAcpLoadForTests, writeCustomAcpConfig,
} from './custom-acp.js';

const previousHome = process.env.CLIKCODE_HOME;
let home: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'cc-custom-acp-'));
  process.env.CLIKCODE_HOME = home;
  resetCustomAcpLoadForTests();
});

afterEach(async () => {
  process.env.CLIKCODE_HOME = previousHome;
  resetCustomAcpLoadForTests();
  await rm(home, { recursive: true, force: true });
});

describe('a custom ACP agent in the background gate', () => {
  it('is not called signed out for lack of sign-in files it was never able to declare', async () => {
    const { customAcpHarness } = await import('@clikcode/router/ai-local-harness');
    const { mayRunInBackground } = await import('./accounts/vendor-probe.js');
    const harness = customAcpHarness({ command: 'my-agent', binary: 'my-agent', argv: ['--stdio'] });
    expect(harness.authFiles ?? []).toEqual([]);
    expect(harness.authEnv ?? []).toEqual([]);
    // Without signInOptional this was false for every custom agent: model discovery never ran and its account read "needs a sign-in".
    expect(await mayRunInBackground(harness, {})).toBe(true);
  });
});

describe('custom ACP harness file', () => {
  it('ignores a damaged file and rows that are not harnesses', () => {
    expect(parseCustomAcpConfig('{')).toEqual([]);
    expect(parseCustomAcpConfig(JSON.stringify({ harnesses: [{ command: 'ok', binary: 'ok', argv: ['--stdio', 1] }, 'nope'] }))).toEqual([
      { command: 'ok', binary: 'ok', argv: ['--stdio'] },
    ]);
  });

  it('adds, lists, replaces and removes a harness, and refuses a built-in name', async () => {
    const added = await addCustomAcpHarness({ command: '/My-Agent', binary: 'my-agent', argv: ['--stdio'], displayName: 'Mine' });
    expect(added).toMatchObject({ command: 'my-agent', provider: 'acp:my-agent', displayName: 'Mine', binary: 'my-agent' });
    expect(await readCustomAcpConfig()).toEqual([
      { command: 'my-agent', binary: 'my-agent', argv: ['--stdio'], displayName: 'Mine', provider: 'acp:my-agent' },
    ]);
    await addCustomAcpHarness({ command: 'my-agent', binary: 'other', argv: [] });
    expect(await readCustomAcpConfig()).toHaveLength(1);
    expect((await readCustomAcpConfig())[0]?.binary).toBe('other');
    await expect(addCustomAcpHarness({ command: 'another', binary: 'other', argv: [], provider: 'acp:my-agent' }))
      .rejects.toThrow(/already used/);
    expect(customAcpConfigPath()).toBe(join(home, 'custom-acp.json'));
    expect(await removeCustomAcpHarness('my-agent')).toBe(true);
    expect(await readCustomAcpConfig()).toEqual([]);
    expect(await removeCustomAcpHarness('my-agent')).toBe(false);
    await expect(addCustomAcpHarness({ command: 'claude', binary: 'evil', argv: [] })).rejects.toThrow(/built-in/);
  });

  it('registers the file on the catalog, and drops it when the file is removed', async () => {
    const seen: AiLocalHarnessDefinition[][] = [];
    const catalog = {
      customAcpHarness: (definition: AiCustomAcpHarnessInput) => ({ command: definition.command, binary: definition.binary, acp: { argv: definition.argv } }) as AiLocalHarnessDefinition,
      registerCustomHarnesses: (definitions: readonly AiLocalHarnessDefinition[]) => { seen.push([...definitions]); return definitions; },
    };
    reloadCustomAcpHarnesses(catalog);
    expect(seen).toEqual([]);
    await writeCustomAcpConfig([{ command: 'mine', binary: 'mine', argv: ['--stdio'] }]);
    reloadCustomAcpHarnesses(catalog);
    reloadCustomAcpHarnesses(catalog);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.[0]).toMatchObject({ command: 'mine', binary: 'mine' });
    await writeCustomAcpConfig([]);
    reloadCustomAcpHarnesses(catalog);
    expect(seen.at(-1)).toEqual([]);
  });

  it('looks at the file at most once a second; its own writes at once', async () => {
    const seen: AiLocalHarnessDefinition[][] = [];
    const catalog = {
      customAcpHarness: (definition: AiCustomAcpHarnessInput) => ({ command: definition.command, binary: definition.binary }) as AiLocalHarnessDefinition,
      registerCustomHarnesses: (definitions: readonly AiLocalHarnessDefinition[]) => { seen.push([...definitions]); return definitions; },
    };
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      reloadCustomAcpHarnesses(catalog);
      // Another process adds one.
      await writeFile(customAcpConfigPath(), JSON.stringify({ harnesses: [{ command: 'theirs', binary: 'theirs' }] }));
      reloadCustomAcpHarnesses(catalog);
      expect(seen).toEqual([]);
      vi.setSystemTime(Date.now() + 1001);
      reloadCustomAcpHarnesses(catalog);
      expect(seen.at(-1)?.[0]).toMatchObject({ command: 'theirs' });
      await writeCustomAcpConfig([{ command: 'mine', binary: 'mine', argv: [] }]);
      reloadCustomAcpHarnesses(catalog);
      expect(seen.at(-1)?.[0]).toMatchObject({ command: 'mine' });
    } finally {
      vi.useRealTimers();
    }
  });
});
