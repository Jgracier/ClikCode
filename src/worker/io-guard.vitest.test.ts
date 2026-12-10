import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ioCandidate, ioDelta, ioNudge, ioPressure, ioStopNote, parseDiskstats, parseIoStat, startIoGuard, type Reading } from './io-guard.js';

const MIB = 2 ** 20;
const counters = (bytes: number) => new Map([['259:0', { bytes, operations: bytes / 4096 }]]);
const sample = (at: number, pressure: number, machineBytes: number, commandBytes: number, identity = '1:2'): Reading => ({
  at, pressure, machine: counters(machineBytes),
  commands: [{ path: '/owned/cmd-42', label: 'npm test', identity, counters: counters(commandBytes), stalled: 20 }],
});

afterEach(() => { vi.useRealTimers(); });

describe('disk I/O guard', () => {
  it('parses pressure and per-device I/O counters, ignoring resets', () => {
    expect(ioPressure('some avg10=20.00\nfull avg10=15.25 avg60=1.00')).toBe(15.25);
    expect(ioPressure('some avg10=20.00')).toBeUndefined();
    const before = parseIoStat('259:0 rbytes=1048576 wbytes=0 rios=200 wios=0\n');
    const after = parseIoStat('259:0 rbytes=2097152 wbytes=1048576 rios=400 wios=200\n');
    expect(ioDelta(before, after).get('259:0')).toEqual({ bytes: 2 * MIB, operations: 400 });
    expect(ioDelta(after, before).size).toBe(0);
    expect(parseDiskstats(' 259 0 nvme0n1 10 0 100 0 20 0 200 0 0 0 0').get('259:0'))
      .toEqual({ bytes: 300 * 512, operations: 30 });
  });

  it('says nothing, and stops nothing, when other work dominates the disk', () => {
    vi.useFakeTimers();
    const home = mkdtempSync(join(tmpdir(), 'clikcode-io-guard-'));
    const oldHome = process.env.CLIKCODE_HOME;
    process.env.CLIKCODE_HOME = home;
    const notes: string[] = [];
    let index = 0;
    const readings = Array.from({ length: 8 }, (_, i) => sample(1_000 + i * 5_000, 25, i * 100 * MIB, i * 10 * MIB));
    const stop = vi.fn(() => true);
    const close = startIoGuard({ sessionId: 'other-work', scopeDir: '/unused', labels: new Map(), read: () => readings[index++],
      now: () => Date.now(), stop, deliver: (note) => notes.push(note) });
    try {
      vi.advanceTimersByTime(40_000);
      expect(notes).toEqual([]);
      expect(stop).not.toHaveBeenCalled();
    } finally {
      close();
      if (oldHome === undefined) delete process.env.CLIKCODE_HOME; else process.env.CLIKCODE_HOME = oldHome;
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('warns of an owned stall once per episode: not on a dip, again after five calm minutes', () => {
    vi.useFakeTimers();
    const notes: string[] = [];
    const times = [1_000, 6_000, 11_000, 16_000, 21_000, 26_000, 326_000, 331_000, 336_000];
    const pressures = [20, 20, 1, 20, 20, 1, 1, 20, 20];
    let index = 0;
    const close = startIoGuard({ sessionId: 'episodes', scopeDir: '/unused', labels: new Map(),
      read: () => { const i = index++; return sample(times[i]!, pressures[i]!, i * 100 * MIB, i * 60 * MIB); },
      stop: () => true, deliver: (note) => notes.push(note) });
    try {
      vi.advanceTimersByTime(25_000);
      expect(notes).toHaveLength(1);
      vi.advanceTimersByTime(20_000);
      expect(notes).toHaveLength(2);
      expect(notes.every((note) => note.includes('Your `npm test`'))).toBe(true);
    } finally { close(); }
  });

  it('selects an owned issuer only when it dominates machine I/O', () => {
    const first = sample(1_000, 20, 0, 0);
    const owned = ioCandidate(first, sample(6_000, 20, 100 * MIB, 60 * MIB));
    // 12 MiB/s is below the byte threshold but enough small I/Os to qualify.
    expect(owned?.machineShare).toBe(0.6);
    expect(ioNudge(owned!, 20)).toContain('npm test');
    expect(ioNudge(owned!, 20)).toContain('run only the needed targets');
    expect(ioStopNote(owned!, 20)).toContain('do not rerun');
    expect(ioCandidate(first, sample(6_000, 20, 100 * MIB, 10 * MIB))).toBeUndefined();
    expect(ioCandidate(first, sample(6_000, 20, 100 * MIB, 60 * MIB, '1:3'))).toBeUndefined();
    expect(ioCandidate(first, sample(6_000, 20, 20 * MIB, 60 * MIB))).toBeUndefined();
    const waitingElsewhere = sample(6_000, 20, 100 * MIB, 60 * MIB);
    waitingElsewhere.commands[0]!.stalled = 0;
    expect(ioCandidate(first, waitingElsewhere)).toBeUndefined();
  });

  it('warns a heavy owned job that only slows the disk, and never stops it', () => {
    vi.useFakeTimers();
    const home = mkdtempSync(join(tmpdir(), 'clikcode-io-guard-'));
    const oldHome = process.env.CLIKCODE_HOME;
    process.env.CLIKCODE_HOME = home;
    const notes: string[] = [];
    let index = 0;
    // An npm install at 20% full stall for 5 min: the old 15%/20 s bar killed it.
    const readings = Array.from({ length: 61 }, (_, i) => sample(1_000 + i * 5_000, 20, i * 100 * MIB, i * 60 * MIB));
    const stop = vi.fn(() => true);
    const close = startIoGuard({ sessionId: 'heavy', scopeDir: '/unused', labels: new Map(), read: () => readings[index++],
      now: () => Date.now(), stop, deliver: (note) => notes.push(note) });
    try {
      vi.advanceTimersByTime(305_000);
      expect(notes).toHaveLength(1);
      expect(notes[0]).toContain('Disk I/O is stalling');
      expect(stop).not.toHaveBeenCalled();
    } finally {
      close();
      if (oldHome === undefined) delete process.env.CLIKCODE_HOME; else process.env.CLIKCODE_HOME = oldHome;
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('warns, stops one owned group after sustained stalls, and avoids repeat stops when pressure stays high', () => {
    vi.useFakeTimers();
    const home = mkdtempSync(join(tmpdir(), 'clikcode-io-guard-'));
    const oldHome = process.env.CLIKCODE_HOME;
    process.env.CLIKCODE_HOME = home;
    const group = join(home, 'cmd-42');
    mkdirSync(group);
    writeFileSync(join(group, 'cgroup.procs'), '42\n');
    const stat = statSync(group);
    const identity = `${stat.dev}:${stat.ino}`;
    const notes: string[] = [];
    const stopped: string[] = [];
    let index = 0;
    // 2.5 min at 60% full stall (frozen), then 55% (the stop did not halve it).
    const readings = [
      ...Array.from({ length: 31 }, (_, i) => sample(1_000 + i * 5_000, 60, i * 100 * MIB, i * 60 * MIB, identity)),
      ...Array.from({ length: 13 }, (_, i) => sample(156_000 + i * 5_000, 55, (3_100 + i * 100) * MIB, (1_860 + i * 60) * MIB, identity)),
    ].map((reading) => ({ ...reading, commands: reading.commands.map((command) => ({ ...command, path: group })) }));
    const stopGuard = startIoGuard({
      sessionId: 'test', scopeDir: '/unused', labels: new Map(),
      read: () => readings[index++], now: () => 1_000,
      stop: (path) => { stopped.push(path); return true; }, deliver: (note) => notes.push(note),
    });
    try {
      vi.advanceTimersByTime(100_000);
      expect(stopped).toEqual([]);
      vi.advanceTimersByTime(120_000);
      expect(notes).toHaveLength(2);
      expect(notes[0]).toContain('Disk I/O is stalling');
      expect(notes[1]).toContain('ClikCode stopped');
      expect(stopped).toEqual([group]);
      expect(existsSync(join(home, 'io-guard.ineffective'))).toBe(true);
    } finally {
      stopGuard();
      if (oldHome === undefined) delete process.env.CLIKCODE_HOME; else process.env.CLIKCODE_HOME = oldHome;
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('stops nothing while its last-stop marker cannot be read (it may have just stopped one)', () => {
    vi.useFakeTimers();
    const home = mkdtempSync(join(tmpdir(), 'clikcode-io-guard-'));
    const oldHome = process.env.CLIKCODE_HOME;
    process.env.CLIKCODE_HOME = home;
    const group = join(home, 'cmd-42');
    mkdirSync(group);
    writeFileSync(join(group, 'cgroup.procs'), '42\n');
    // A marker that is a directory: every read fails (EISDIR), as an unreadable one would.
    mkdirSync(join(home, 'io-guard.last-stop'));
    const stat = statSync(group);
    const identity = `${stat.dev}:${stat.ino}`;
    const stopped: string[] = [];
    let index = 0;
    const readings = Array.from({ length: 44 }, (_, i) => sample(1_000 + i * 5_000, 60, i * 100 * MIB, i * 60 * MIB, identity))
      .map((reading) => ({ ...reading, commands: reading.commands.map((command) => ({ ...command, path: group })) }));
    const stopGuard = startIoGuard({
      sessionId: 'test', scopeDir: '/unused', labels: new Map(),
      read: () => readings[index++], now: () => 1_000,
      stop: (path) => { stopped.push(path); return true; }, deliver: () => undefined,
    });
    try {
      vi.advanceTimersByTime(220_000);
      expect(stopped).toEqual([]);
    } finally {
      stopGuard();
      if (oldHome === undefined) delete process.env.CLIKCODE_HOME; else process.env.CLIKCODE_HOME = oldHome;
      rmSync(home, { recursive: true, force: true });
    }
  });
});
