import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { updateHarness, updateHarnessWhenQuiet } from './install.js';
import { harnessNamed } from './update-command.js';

let dir: string;
const previousPath = process.env.PATH;
const previousHome = process.env.CLIKCODE_HOME;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'harness-update-')); process.env.CLIKCODE_HOME = join(dir, 'home'); });
afterEach(() => {
  process.env.PATH = previousPath;
  if (previousHome === undefined) delete process.env.CLIKCODE_HOME; else process.env.CLIKCODE_HOME = previousHome;
  rmSync(dir, { recursive: true, force: true });
});

/** A stand-in vendor CLI: `fake-cli update` writes a marker and exits with `code`. */
function fakeCli(code: number): { spec: Parameters<typeof updateHarness>[0]; marker: string } {
  const marker = join(dir, 'updated');
  writeFileSync(join(dir, 'fake-cli'), `#!/bin/sh\n[ "$1" = update ] || exit 9\necho "now at 9.9.9"\n${code === 0 ? `touch ${marker}` : 'echo boom >&2'}\nexit ${code}\n`);
  chmodSync(join(dir, 'fake-cli'), 0o755);
  process.env.PATH = `${dir}:${previousPath}`;
  return { spec: { command: 'fake', binary: 'fake-cli', displayName: 'Fake CLI', updateArgv: ['update'] }, marker };
}

describe('updating a harness by its own command', () => {
  it('runs the vendor\'s update command and says it is up to date', async () => {
    const { spec, marker } = fakeCli(0);
    const outcome = await updateHarness(spec);
    expect(outcome).toMatchObject({ harness: 'fake', ok: true });
    expect(outcome.text).toContain('Fake CLI is up to date');
    expect(existsSync(marker)).toBe(true);
  });

  it('sets CODEX_HOME to the standalone install behind the launcher symlink', async () => {
    const { spec } = fakeCli(0);
    const installHome = join(dir, 'codex-home');
    const bin = join(installHome, 'packages', 'standalone', 'releases', '1.0.0', 'bin');
    mkdirSync(bin, { recursive: true });
    const executable = join(bin, 'codex');
    writeFileSync(join(dir, 'expected-home'), installHome);
    writeFileSync(executable, '#!/bin/sh\n[ "$1" = update ] && [ "$CODEX_HOME" = "$(cat "$(dirname "$0")/expected-home")" ]\n');
    chmodSync(executable, 0o755);
    symlinkSync(executable, join(dir, 'codex'));
    expect(await updateHarness({ ...spec, command: 'codex', binary: 'codex' })).toMatchObject({ ok: true });
  });

  it('says why when the vendor\'s command fails, and never throws', async () => {
    const { spec } = fakeCli(3);
    const outcome = await updateHarness(spec);
    expect(outcome.ok).toBe(false);
    expect(outcome.text).toContain('Could not update Fake CLI');
    expect(outcome.text).toContain('boom');
  });

  it('does not install a harness that is not there', async () => {
    const outcome = await updateHarness({ command: 'fake', binary: 'no-such-cli-here', displayName: 'Fake CLI', updateArgv: ['update'] });
    expect(outcome).toMatchObject({ ok: false });
    expect(outcome.text).toContain('not installed');
  });
});

describe('the update that waits for a moment', () => {
  it('runs once a day a machine, not on every quiet moment, and tries again the next day', async () => {
    let now = 1_000_000;
    let runs = 0;
    const update = async () => { runs++; return { harness: 'fake', ok: false, text: 'x' }; };
    const options = { now: () => now, directory: join(dir, 'tools'), update };
    const spec = { command: 'fake', binary: 'fake-cli', displayName: 'Fake CLI', updateArgv: ['update'] } as const;
    expect(await updateHarnessWhenQuiet(spec, options)).toBeDefined();
    expect(await updateHarnessWhenQuiet(spec, options)).toBeUndefined();
    now += 23 * 60 * 60_000;
    expect(await updateHarnessWhenQuiet(spec, options)).toBeUndefined();
    now += 2 * 60 * 60_000;
    expect(await updateHarnessWhenQuiet(spec, options)).toBeDefined();
    expect(runs).toBe(2);
  });
});

describe('/update <harness>', () => {
  const harnesses = [{ command: 'claude', displayName: 'Claude Code', binary: 'claude' }, { command: 'codex', displayName: 'Codex', binary: 'codex' }] as never;
  it('maps a command, a display name with or without its space, to that harness', () => {
    expect(harnessNamed('codex', harnesses)).toMatchObject({ command: 'codex' });
    expect(harnessNamed('claude code', harnesses)).toMatchObject({ command: 'claude' });
    expect(harnessNamed('ClaudeCode', harnesses)).toMatchObject({ command: 'claude' });
    expect(harnessNamed('all', harnesses)).toBe('all');
  });
  it('leaves nothing, a commit and clikcode to ClikCode\'s own update, and refuses a name it does not know', () => {
    expect(harnessNamed('', harnesses)).toBeUndefined();
    expect(harnessNamed('abc1234', harnesses)).toBeUndefined();
    expect(harnessNamed('clikcode', harnesses)).toBeUndefined();
    expect(() => harnessNamed('nope', harnesses)).toThrow(/7 to 40 hex characters.*not "nope"/);
  });
});
