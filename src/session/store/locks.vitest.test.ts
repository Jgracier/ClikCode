import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { readlinkSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { LOCK_TUNING, breakStaleLock, lockLooksStale, pidIsAlive, withFileLock, writeOwnerFile } from './locks.js';
import { spawn } from 'node:child_process';
import { lifecycle } from '../../runtime/lifecycle-log.js';
import { runChild } from '../state/testing/concurrency.js';

vi.mock('../../runtime/lifecycle-log.js', () => ({
  fallback: (_area: string, value: unknown) => () => value, lifecycle: vi.fn(), quiet: () => () => undefined, swallowed: () => undefined }));

let root: string | undefined;
const defaults = { ...LOCK_TUNING };

afterEach(async () => {
  Object.assign(LOCK_TUNING, defaults);
  vi.mocked(lifecycle).mockClear();
  if (root) await rm(root, { recursive: true, force: true });
  root = undefined;
});

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
const ourPidns = (() => { try { return readlinkSync('/proc/self/ns/pid'); } catch { return undefined; } })();
const owner = (extra: Record<string, unknown>) => JSON.stringify({ pid: 2 ** 22 + 7, host: hostname(), nonce: 'n', at: new Date().toISOString(), ...extra });
const age = async (path: string, ms: number) => { const then = new Date(Date.now() - ms); await utimes(path, then, then); };

describe('withFileLock', () => {
  it('a promise started inside a locked section, and left running, waits for the section to release', async () => {
    root = await mkdtemp(join(tmpdir(), 'clikcode-locks-'));
    const path = join(root, 'a.lock');
    const order: string[] = [];
    let detached: Promise<void> | undefined;
    await withFileLock(path, async () => {
      order.push('outer-start');
      detached = withFileLock(path, async () => { order.push('detached'); });
      await tick(20);
      order.push('outer-end');
    });
    await detached;
    expect(order).toEqual(['outer-start', 'outer-end', 'detached']);
  });

  it('serializes sibling tasks of one chain against each other', async () => {
    root = await mkdtemp(join(tmpdir(), 'clikcode-locks-'));
    const path = join(root, 'b.lock');
    const order: string[] = [];
    const task = (name: string, holdMs: number) => withFileLock(path, async () => {
      order.push(`${name}-start`);
      await tick(holdMs);
      order.push(`${name}-end`);
    });
    await Promise.all([task('a', 20), task('b', 0)]);
    expect(order).toEqual(['a-start', 'a-end', 'b-start', 'b-end']);
  });

  it('leaves no lock file behind, on success or error', async () => {
    root = await mkdtemp(join(tmpdir(), 'clikcode-locks-'));
    const path = join(root, 'c.lock');
    await withFileLock(path, async () => undefined);
    await expect(readFile(path, 'utf8')).rejects.toThrow();
    await expect(withFileLock(path, async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    await expect(readFile(path, 'utf8')).rejects.toThrow();
  });

  it('keeps a long-held lock fresh with a heartbeat, up to the hold limit', async () => {
    root = await mkdtemp(join(tmpdir(), 'clikcode-locks-'));
    const path = join(root, 'd.lock');
    Object.assign(LOCK_TUNING, { staleMs: 200, heartbeatMs: 30, maxHoldMs: 700 });
    await withFileLock(path, async () => {
      await tick(450);
      expect(await lockLooksStale(path, await readFile(path, 'utf8'))).toBe(false);
      await tick(700);
      // Past maxHoldMs the heartbeat stopped: a stuck holder is breakable.
      expect(await lockLooksStale(path, await readFile(path, 'utf8'))).toBe(true);
    });
  });

  it('fails instead of waiting forever behind a task stuck inside run() in this process', async () => {
    root = await mkdtemp(join(tmpdir(), 'clikcode-locks-'));
    const path = join(root, 'e.lock');
    Object.assign(LOCK_TUNING, { staleMs: 50, maxHoldMs: 50 });
    let release!: () => void;
    const stuck = withFileLock(path, () => new Promise<void>((resolve) => { release = resolve; }));
    await expect(withFileLock(path, async () => 'ran')).rejects.toThrow(/could not lock/);
    release();
    await stuck;
  });
});

describe('a fair lock', () => {
  const ticketName = (msAgo: number, pid: number) => `${String(Date.now() - msAgo).padStart(15, '0')}.${pid}.abc`;

  it('removes an owner file when the filesystem creates it but cannot write its contents', async () => {
    root = await mkdtemp(join(tmpdir(), 'clikcode-locks-'));
    const path = join(root, 'partial-ticket');
    const enospc = Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
    await expect(writeOwnerFile(path, owner({}), async (target, _contents, options) => {
      await writeFile(target, '', options);
      throw enospc;
    })).rejects.toBe(enospc);
    await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('waits for a live waiter that arrived first, and goes once it has left the line', async () => {
    root = await mkdtemp(join(tmpdir(), 'clikcode-locks-'));
    const path = join(root, 'f.lock');
    const queue = `${path}.queue`;
    await mkdir(queue, { recursive: true });
    // Another process, alive and waiting since before this one asked.
    const earlier = join(queue, ticketName(50, process.ppid));
    await writeFile(earlier, owner({ pid: process.ppid }));
    let ran = false;
    const taking = withFileLock(path, async () => { ran = true; }, { fair: true });
    await tick(150);
    expect(ran, 'the lock was free, but not its turn').toBe(false);
    await rm(earlier);
    await taking;
    expect(ran).toBe(true);
    expect(await readdir(queue)).toEqual([]);
  });

  it('does not wait on the place of a waiter that is gone', async () => {
    root = await mkdtemp(join(tmpdir(), 'clikcode-locks-'));
    const path = join(root, 'g.lock');
    const queue = `${path}.queue`;
    await mkdir(queue, { recursive: true });
    await writeFile(join(queue, ticketName(50, 2 ** 22 + 7)), owner({ ...(ourPidns ? { pidns: ourPidns } : {}) }));
    expect(await withFileLock(path, async () => 'ran', { fair: true })).toBe('ran');
    expect(await readdir(queue)).toEqual([]);
  });
});

describe('judging a lock someone else holds', () => {
  it('does not break a fresh lock whose pid is merely invisible (another pid namespace)', async () => {
    root = await mkdtemp(join(tmpdir(), 'clikcode-locks-'));
    const path = join(root, 'f.lock');
    const raw = owner({ pidns: 'pid:[1]' });
    await writeFile(path, raw);
    expect(await lockLooksStale(path, raw)).toBe(false);
    await age(path, LOCK_TUNING.staleMs + 1_000);
    expect(await lockLooksStale(path, raw)).toBe(true);
  });

  it('breaks at once a lock whose owner is visibly dead: same host, same namespace (or an older build\'s)', async () => {
    root = await mkdtemp(join(tmpdir(), 'clikcode-locks-'));
    const path = join(root, 'g.lock');
    const raws = [owner({}), ...(ourPidns ? [owner({ pidns: ourPidns })] : [])];
    for (const raw of raws) {
      await writeFile(path, raw);
      expect(await lockLooksStale(path, raw)).toBe(true);
    }
    const live = owner({ pid: process.pid, ...(ourPidns ? { pidns: ourPidns } : {}) });
    await writeFile(path, live);
    expect(await lockLooksStale(path, live)).toBe(false);
  });

  it('never removes a lock that is not the one judged, or no longer stale', async () => {
    root = await mkdtemp(join(tmpdir(), 'clikcode-locks-'));
    const path = join(root, 'h.lock');
    const judged = owner({ nonce: 'old' });
    const fresh = owner({ nonce: 'fresh', pid: process.pid });
    await writeFile(path, fresh);
    await breakStaleLock(path, judged);
    expect(await readFile(path, 'utf8')).toBe(fresh);
    await breakStaleLock(path, fresh, async () => false);
    expect(await readFile(path, 'utf8')).toBe(fresh);
    await breakStaleLock(path, fresh, async () => true);
    await expect(stat(path)).rejects.toThrow();
  });

  it('separate processes contending on a lock that starts stale: never two holders', async () => {
    root = await mkdtemp(join(tmpdir(), 'clikcode-locks-'));
    const path = join(root, 'i.lock');
    for (let round = 0; round < 3; round += 1) {
      await writeFile(path, owner({ nonce: `dead-${round}` }));
      await age(path, LOCK_TUNING.staleMs + 1_000);
      const results = await Promise.all(Array.from({ length: 4 }, () => runChild(root!, ['contend', path, '', '25'])));
      for (const result of results) expect(result, result.stderr).toMatchObject({ code: 0 });
    }
  }, 120_000);
});

describe('a lock left without its owner', () => {
  it('an empty lock older than a second is broken in about that, not staleMs', async () => {
    root = await mkdtemp(join(tmpdir(), 'clikcode-locks-'));
    const path = join(root, 'j.lock');
    for (const raw of ['', '{"pid":']) {
      await writeFile(path, raw);
      // Just written: an older build may be between creating and writing it.
      expect(await lockLooksStale(path, raw)).toBe(false);
      await age(path, 1_500);
      const started = Date.now();
      expect(await withFileLock(path, async () => 'ran')).toBe('ran');
      expect(Date.now() - started).toBeLessThan(1_000);
    }
  });

  it('a live holder is waited for beyond any fixed limit, never broken, and the wait is logged', async () => {
    root = await mkdtemp(join(tmpdir(), 'clikcode-locks-'));
    const path = join(root, 'k.lock');
    Object.assign(LOCK_TUNING, { waitNoticeMs: 60, maxHoldMs: 100, staleMs: 30_000 });
    const live = owner({ pid: process.pid, ...(ourPidns ? { pidns: ourPidns } : {}) });
    await writeFile(path, live);
    await age(path, 2_000); // Past ownerlessStaleMs, well inside staleMs.
    let ran = false;
    const waiting = withFileLock(path, async () => { ran = true; return 'ran'; });
    // Far beyond the old 30 s limit scaled to this test's tuning (maxHoldMs 100).
    await tick(600);
    expect(ran).toBe(false);
    expect(await readFile(path, 'utf8')).toBe(live);
    const notices = vi.mocked(lifecycle).mock.calls.filter(([event]) => event === 'lock.wait');
    expect(notices.length).toBeGreaterThanOrEqual(2);
    expect(notices[0]![1]).toMatchObject({ waiting: true, holder: `pid ${process.pid} on ${hostname()}` });
    await rm(path);
    expect(await waiting).toBe('ran');
  });

  it('a holder that stops heartbeating is broken, and the wait ends', async () => {
    root = await mkdtemp(join(tmpdir(), 'clikcode-locks-'));
    const path = join(root, 'm.lock');
    Object.assign(LOCK_TUNING, { staleMs: 200 });
    await writeFile(path, owner({ pid: process.pid, ...(ourPidns ? { pidns: ourPidns } : {}) }));
    await age(path, 1_000);
    expect(await withFileLock(path, async () => 'ran')).toBe('ran');
  });

  it('a stale lock\'s break also clears what a killed holder left beside it, never a fresh attempt\'s temp', async () => {
    root = await mkdtemp(join(tmpdir(), 'clikcode-locks-'));
    const path = join(root, 'g.lock');
    const dead = owner({});
    await writeFile(path, dead);
    const orphan = join(root, 'g.lock.4194311.a1b2c3d4e5f6.new');
    const aside = join(root, 'g.lock.4194311.0011223344aa.stale');
    const fresh = join(root, 'g.lock.4194311.ffeeddccbbaa.new');
    for (const leftover of [orphan, aside, fresh]) await writeFile(leftover, dead);
    await age(orphan, 120_000);
    await age(aside, 120_000);
    await writeFile(join(root, 'other.lock.4194311.a1b2c3d4e5f6.new'), dead);
    await age(join(root, 'other.lock.4194311.a1b2c3d4e5f6.new'), 120_000);
    await breakStaleLock(path, dead);
    expect((await readdir(root)).sort()).toEqual(['g.lock.4194311.ffeeddccbbaa.new', 'other.lock.4194311.a1b2c3d4e5f6.new']);
  });

  it('the lock file carries its owner from the moment it exists, and no temp file is left', async () => {
    root = await mkdtemp(join(tmpdir(), 'clikcode-locks-'));
    const path = join(root, 'l.lock');
    await withFileLock(path, async () => {
      expect(JSON.parse(await readFile(path, 'utf8'))).toMatchObject({ pid: process.pid });
      expect(await readdir(root!)).toEqual(['l.lock']);
    });
    expect(await readdir(root)).toEqual([]);
  });
});

// A chat restarted in place (execve) cannot reap the children of the image it replaced: each that exits stays a zombie, and
// kill(pid, 0) still answers for it.
describe.runIf(process.platform === 'linux')('pidIsAlive', () => {
  it('reads an exited, unreaped process as gone, and its living parent as alive', async () => {
    // sh starts `true` in the background and becomes `sleep`, which never reaps it: `true` exits and stays a zombie.
    const parent = spawn('sh', ['-c', 'true & echo $!; exec sleep 30'], { stdio: ['ignore', 'pipe', 'ignore'] });
    try {
      const zombie = Number(await new Promise<string>((resolve) => parent.stdout.once('data', (d: Buffer) => resolve(d.toString().trim()))));
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline && !(await readFile(`/proc/${zombie}/stat`, 'utf8').catch(() => '')).includes(') Z')) await new Promise((r) => setTimeout(r, 20));
      expect(await readFile(`/proc/${zombie}/stat`, 'utf8')).toContain(') Z');
      expect(pidIsAlive(zombie)).toBe(false);
      expect(pidIsAlive(parent.pid!)).toBe(true);
      expect(pidIsAlive(process.pid)).toBe(true);
    } finally {
      parent.kill('SIGKILL');
    }
  });
});
