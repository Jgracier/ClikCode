import { build } from 'esbuild';
import { spawn, spawnSync } from 'node:child_process';
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const WORDY = ['made', 'up', 'value', '0987'].join('');
let dir: string;
let guard: string;
beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'cc-output-guard-'));
  guard = join(dir, 'output-guard.cjs');
  await build({ entryPoints: [join(__dirname, 'output-guard-entry.ts')], bundle: true, platform: 'node', format: 'cjs', outfile: guard, logLevel: 'silent' });
});
afterAll(() => { rmSync(dir, { recursive: true, force: true }); });

/** A command the way Claude Code runs one: stdout and stderr on one file, appended. */
async function run(command: string, act?: (pid: number) => void): Promise<{ code: number | null; text: string; ms: number; file: string }> {
  const file = join(dir, `out-${Math.random()}`);
  const fd = openSync(file, 'a');
  const at = Date.now();
  const child = spawn(process.execPath, [guard, 'shell', '/bin/bash', '-c', command], { stdio: ['ignore', fd, fd], detached: true });
  act?.(child.pid!);
  const code = await new Promise<number | null>((resolve) => child.once('exit', resolve));
  closeSync(fd);
  return { code, text: readFileSync(file, 'utf8'), ms: Date.now() - at, file };
}

describe.skipIf(process.platform === 'win32')('the masking shell', () => {
  it('masks a command that fails as it does one that succeeds, and keeps its exit code', async () => {
    const out = await run(`echo DB_PASSWORD=${WORDY}; echo API_TOKEN=${WORDY} >&2; exit 3`);
    expect(out).toMatchObject({ code: 3, text: 'DB_PASSWORD=[secret hidden by ClikCode]\nAPI_TOKEN=[secret hidden by ClikCode]\n' });
  });

  it('gives the command the real value, and the output in full and in order', async () => {
    const out = await run(`export DB_PASSWORD=${WORDY}; [ "$DB_PASSWORD" = ${WORDY} ] && echo same; for i in $(seq 1 20000); do echo line $i; done; printf 'no newline é'`);
    expect(out.code).toBe(0);
    expect(out.text).toBe(`same\n${Array.from({ length: 20_000 }, (_, i) => `line ${i + 1}`).join('\n')}\nno newline é`);
  });

  it('does not wait for what the command leaves running, nor end it', async () => {
    const mark = join(dir, 'still-ran');
    const out = await run(`(sleep 1; echo late; echo yes > ${mark}) & echo started`);
    expect(out.text).toBe('started\n');
    expect(out.ms).toBeLessThan(900);
    await new Promise((resolve) => setTimeout(resolve, 1_300));
    expect(readFileSync(mark, 'utf8')).toBe('yes\n');
  });

  it('ends with the command when it is stopped, with what it had said', async () => {
    const out = await run('echo begun; sleep 30', (pid) => { setTimeout(() => process.kill(pid, 'SIGTERM'), 400); });
    expect(out).toMatchObject({ code: 143, text: 'begun\n' });
    expect(out.ms).toBeLessThan(5_000);
  });

  it('the hook answers only when there is something to mask', () => {
    const hook = (tool_response: unknown) => spawnSync(process.execPath, [guard, 'hook'], { input: JSON.stringify({ hook_event_name: 'PostToolUse', tool_response }), encoding: 'utf8' }).stdout;
    expect(hook({ file: { content: 'const token = getToken();' } })).toBe('');
    expect(JSON.parse(hook({ file: { content: `DB_PASSWORD=${WORDY}` } }))).toEqual({ hookSpecificOutput: { hookEventName: 'PostToolUse', updatedToolOutput: { file: { content: 'DB_PASSWORD=[secret hidden by ClikCode]' } } } });
  });
});
