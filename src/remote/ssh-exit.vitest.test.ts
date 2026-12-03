import { describe, expect, it } from 'vitest';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { reportingExit, scriptResult, SSH_PIPE } from './ssh.js';

describe("a script's exit status, however the other side's ssh reports it", () => {
  it('is what the script exited with, said on stderr: Tailscale SSH to a Mac says 0 for everything', () => {
    // As that ssh does: the command runs, its status is dropped.
    const run = spawnSync('sh', ['-c', `${reportingExit('echo out; echo err >&2; exit 6')}; exit 0`], { encoding: 'utf8' });
    expect(run.status).toBe(0);
    expect(scriptResult(run.status!, run.stdout, run.stderr)).toEqual({ code: 6, stdout: 'out\n', stderr: 'err\n' });
  });

  it('runs under sh whatever the login shell is, and a script that ends well is 0', () => {
    const out = execFileSync('sh', ['-c', reportingExit("printf '%s' \"it's\"")], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    expect(out).toBe("it's");
    const run = spawnSync('sh', ['-c', reportingExit('true')], { encoding: 'utf8' });
    expect(scriptResult(run.status!, run.stdout, run.stderr).code).toBe(0);
  });

  it("keeps ssh's own failure, and a script cut off is not a success", () => {
    expect(scriptResult(255, '', 'ssh: connect to host x: Connection refused\n')).toMatchObject({ code: 255 });
    expect(scriptResult(0, 'half', '')).toMatchObject({ code: 1, stderr: 'the command did not finish on the other machine' });
  });
});

describe('the pipes ssh and scp are started with', () => {
  it('are overlapped: Windows OpenSSH never exits after writing into a plain Node pipe', () => {
    const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory()
      ? files(join(dir, entry.name)) : /\.ts$/.test(entry.name) && !/test\.ts$/.test(entry.name) ? [join(dir, entry.name)] : []));
    const plain = files('src').flatMap((file) => [...readFileSync(file, 'utf8').matchAll(/spawn\w*\(\s*'(?:ssh|scp)'[^;]*?stdio:\s*\[[^\]]*'pipe'/g)]
      .map(() => file));
    expect(plain).toEqual([]);
  });

  it('read like any pipe here (async spawn only: spawnSync aborts on an overlapped pipe)', async () => {
    const child = spawn('sh', ['-c', 'echo out; echo err >&2'], { stdio: ['ignore', SSH_PIPE, SSH_PIPE] });
    let stdout = '';
    let stderr = '';
    child.stdout!.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr!.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
    const code = await new Promise((resolve) => child.once('close', resolve));
    expect([code, stdout, stderr]).toEqual([0, 'out\n', 'err\n']);
  });
});
