/** The toolbox that gives a bare machine the curl/unzip/git/bzip2 a vendor
 * installer assumes: its pinned downloads, and when a system tool counts as
 * missing. The real provisioning is exercised by the bare-container matrix. */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { allLocalHarnesses } from '@clikcode/router/ai-local-harness';
import { installStepFor } from '../harness/transport/native/install-locations.js';
import { MICROMAMBA, provisionTools, toolWorks, toolboxBinDir } from './toolbox.js';

describe('toolbox pins', () => {
  it('pins a SHA-256 for every POSIX platform and CPU', () => {
    for (const key of ['linux-x64', 'linux-arm64', 'darwin-x64', 'darwin-arm64']) {
      expect(MICROMAMBA[key]?.sha256, key).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  it('serves no Windows machine', async () => {
    await expect(provisionTools(['git'], { platform: 'win32', arch: 'x64', run: async () => ({ code: 0, output: '' }) })).rejects.toThrow(/no toolbox/);
  });

  it('puts its tools in a bin directory under the state directory', () => {
    expect(toolboxBinDir()).toMatch(/tools[\\/]box[\\/]bin$/);
  });
});

describe('toolWorks', () => {
  const found = (path?: string) => async () => path;
  it('is false when the tool is not on PATH', async () => {
    expect(await toolWorks('curl', { resolve: found() })).toBe(false);
  });
  it('is true for a tool on PATH', async () => {
    expect(await toolWorks('curl', { resolve: found('/usr/bin/curl') })).toBe(true);
  });
  it("treats macOS's /usr/bin/git stub as missing without developer tools", async () => {
    expect(await toolWorks('git', { resolve: found('/usr/bin/git'), platform: 'darwin', developerTools: async () => false })).toBe(false);
    expect(await toolWorks('git', { resolve: found('/usr/bin/git'), platform: 'darwin', developerTools: async () => true })).toBe(true);
    expect(await toolWorks('git', { resolve: found('/usr/bin/git'), platform: 'linux' })).toBe(true);
  });
});

describe('catalog installers declare what their script calls', () => {
  it('every POSIX script installer needs curl, since it is fetched with curl', () => {
    for (const harness of allLocalHarnesses()) {
      const step = installStepFor(harness.installer, 'linux');
      if (step?.kind === 'script') expect(step.needs, harness.command).toContain('curl');
    }
  });
});

describe('provisionTools', () => {
  let state = '';
  const previous = process.env.CLIKCODE_HOME;
  beforeEach(async () => { state = await mkdtemp(join(tmpdir(), 'toolbox-')); process.env.CLIKCODE_HOME = state; });
  afterEach(async () => {
    if (previous === undefined) delete process.env.CLIKCODE_HOME; else process.env.CLIKCODE_HOME = previous;
    await rm(state, { recursive: true, force: true });
  });
  it('refuses a CPU it has no pin for', async () => {
    await expect(provisionTools(['git'], { platform: 'linux', arch: 'ppc64', run: async () => ({ code: 0, output: '' }) })).rejects.toThrow(/no toolbox for linux ppc64/);
  });
});
