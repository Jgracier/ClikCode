import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCpuLedger, decideCpu, isOverloaded, leftoverNote, startCpuGuard, type Asking, type Machine } from './cpu-guard.js';
import type { CpuUnit } from './resource-probes.js';

const MINUTE = 60_000;
const busy: Machine = { cores: 16, idle: 0.03, load: 98 };
const calm: Machine = { cores: 16, idle: 0.6, load: 5 };
const unit = (name: string, over: Partial<CpuUnit> = {}): CpuUnit => ({
  target: { cgroup: `/slice/scope/${name}` }, conversation: { id: 'chat', open: true }, label: name, outlived: false, keep: false, used: 0, asked: new Map(), ...over,
});
const asks = (name: string, cores: number, over: Partial<CpuUnit> = {}): Asking => ({ unit: unit(name, over), key: name, cores });
const left = { outlived: true, used: 3600e9 };
const over = { cores: 16, overloaded: true };

describe('what the CPU guard decides', () => {
  it('calls a machine overloaded when work waits, not when it is merely used in full', () => {
    expect(isOverloaded(busy)).toBe(true);
    expect(isOverloaded({ cores: 16, idle: 0, load: 17 })).toBe(false);
    // A load average of tasks waiting on the disk is not a CPU overload.
    expect(isOverloaded({ cores: 16, idle: 0.5, load: 98 })).toBe(false);
    expect(isOverloaded({ cores: 16, idle: 0.01 })).toBe(true);
  });

  it('measures what a command asks for, not what it got', () => {
    const ledger = createCpuLedger();
    // Sixteen loops on a full machine: each ready all the time, each given a fifth of a core.
    for (let at = 0; at <= MINUTE; at += 10_000) {
      ledger.read([unit('loops', { used: 16 * 0.2 * at * 1e6, asked: new Map(Array.from({ length: 16 }, (_, id) => [id, at * 1e6])) })], at);
      if (at < MINUTE) expect(ledger.asking()).toEqual([]);
    }
    expect(ledger.asking()[0]!.cores).toBeCloseTo(16);
  });

  it('counts short-lived processes by the command\'s total, and never a thread for more than one core', () => {
    const ledger = createCpuLedger();
    for (let at = 0; at <= MINUTE; at += 10_000) ledger.read([unit('compile', { used: 3 * at * 1e6 }), unit('moved', { asked: new Map([[at, 1e15]]) })], at);
    expect(ledger.asking().map((item) => item.cores)).toEqual([expect.closeTo(3), expect.closeTo(1)]);
  });

  it('warns first, then stops only the command still asking for half the machine', () => {
    const asking = [asks('loops', 16), asks('tsc', 2.5), asks('grep', 0.4)];
    const none = { warned: {}, leftover: {} };
    expect(decideCpu(asking, none, over, 0)).toMatchObject({ kind: 'warn', units: [{ key: 'loops' }, { key: 'tsc' }] });
    const warned = { warned: { loops: 0, tsc: 0 }, leftover: {} };
    expect(decideCpu(asking, warned, over, 2 * MINUTE)).toEqual({ kind: 'none' });
    expect(decideCpu(asking, warned, over, 3 * MINUTE)).toMatchObject({ kind: 'stop', why: 'demand', units: [{ key: 'loops' }] });
    expect(decideCpu(asking.slice(1), warned, over, 30 * MINUTE)).toEqual({ kind: 'none' });
    expect(decideCpu(asking, warned, { cores: 16, overloaded: false }, 5 * MINUTE)).toEqual({ kind: 'none' });
    // A warning from long ago is not this one's: it is given again.
    expect(decideCpu(asking, warned, over, 90 * MINUTE)).toMatchObject({ kind: 'warn' });
    // Not knowing what was told is no ground to stop anything.
    expect(decideCpu(asking, undefined, over, 3 * MINUTE).kind).toBe('warn');
    expect(decideCpu([asks('loops', 16, { keep: true })], warned, over, 3 * MINUTE)).toEqual({ kind: 'none' });
  });

  it('speaks of leftovers on a calm machine, and stops them first on an overloaded one', () => {
    const loops = Array.from({ length: 5 }, (_, i) => asks(`docker-${i}`, 0.07, left));
    expect(decideCpu(loops, { warned: {}, leftover: {} }, { cores: 16, overloaded: false }, 0)).toMatchObject({ kind: 'leftover', units: { length: 5 } });
    const told = { warned: {}, leftover: Object.fromEntries(loops.map((item) => [item.key, 0])) };
    expect(decideCpu(loops, told, { cores: 16, overloaded: false }, 60 * MINUTE)).toEqual({ kind: 'none' });
    expect(decideCpu(loops, told, over, 9 * MINUTE)).toEqual({ kind: 'none' });
    expect(decideCpu([asks('build', 12), ...loops], { ...told, warned: { build: 0 } }, over, 10 * MINUTE)).toMatchObject({ kind: 'stop', why: 'leftover', units: { length: 5 } });
    // A long quiet driver someone left on purpose, and one marked to be kept, are left alone.
    expect(decideCpu([asks('driver', 0.1, left), asks('kept', 1, { ...left, keep: true })], { warned: {}, leftover: {} }, over, 0)).toEqual({ kind: 'none' });
  });

  it('gives the agent the line that ends exactly its leftovers', () => {
    const note = leftoverNote([asks('cmd-1', 0.5, left), asks('cmd-2', 0.5, left)]);
    expect(note).toContain('2.0 CPU hours');
    expect(note).toContain('for g in cmd-1 cmd-2; do echo 1 > /slice/scope/$g/cgroup.kill; done');
  });
});

describe('the CPU guard running', () => {
  let home: string;
  const previous = process.env.CLIKCODE_HOME;
  beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'clikcode-cpu-guard-')); process.env.CLIKCODE_HOME = home; });
  afterEach(() => { if (previous === undefined) delete process.env.CLIKCODE_HOME; else process.env.CLIKCODE_HOME = previous; rmSync(home, { recursive: true, force: true }); });

  it('warns the owner once, stops the command minutes later, and says so', async () => {
    let now = 1_000_000;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    let fire: () => void = () => undefined;
    const interval = vi.spyOn(globalThis, 'setInterval').mockImplementation(((work: () => void) => { fire = work; return { unref: () => undefined } as unknown as NodeJS.Timeout; }) as typeof setInterval);
    const notes: [string, string][] = [];
    const stops: unknown[] = [];
    let alive = true;
    const stop = startCpuGuard({
      sessionId: 'guardian', machine: () => alive ? busy : calm, deliver: (note, conversation) => notes.push([conversation, note]),
      probe: {
        cpu: () => alive ? [unit('loops', { asked: new Map(Array.from({ length: 16 }, (_, id) => [id, now * 1e6])) })] : [],
        stop: (target) => { stops.push(target); alive = false; return true; },
      },
    });
    const pass = async (minutes: number): Promise<void> => {
      for (let i = 0; i < minutes * 6; i += 1) { now += 10_000; fire(); await new Promise((done) => setImmediate(done)); await new Promise((done) => setTimeout(done, 10)); }
    };
    try {
      await pass(1);
      expect(notes).toEqual([]);
      await pass(1);
      expect(notes).toHaveLength(1);
      expect(notes[0]![0]).toBe('chat');
      expect(notes[0]![1]).toMatch(/The CPU is overloaded: load 98 on 16 cores.*`loops` asks for about 16 cores.*stops it/s);
      await pass(1);
      expect(stops).toEqual([]);
      await pass(3);
      expect(stops).toEqual([{ cgroup: '/slice/scope/loops' }]);
      expect(notes).toHaveLength(2);
      expect(notes[1]![1]).toContain('not a test failure');
    } finally { stop(); clock.mockRestore(); interval.mockRestore(); }
  });
});
