import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { computerTarget, describeTarget, savedTarget, setComputerTarget, targetStateDir, LOCAL_TARGET } from './computer-target.js';
import { machineLane } from './browser-lane.js';
import { laneIsMachine, placeMachineLane } from './machine-lane.js';

let stateDir: string;
beforeEach(async () => { stateDir = await mkdtemp(path.join(tmpdir(), 'ck-target-')); vi.stubEnv('CLIKCODE_COMPUTER_TARGET', ''); vi.stubEnv('CLIKCODE_BROWSER_LANE', ''); });
afterEach(async () => { vi.unstubAllEnvs(); await rm(stateDir, { recursive: true, force: true }); });

describe('the computer this agent works on', () => {
  it('is local until a machine is chosen', async () => {
    expect(await computerTarget(stateDir)).toEqual(LOCAL_TARGET);
    expect(describeTarget(LOCAL_TARGET)).toBe('this computer');
  });

  it('saves a choice and names it back, with its own state directory', async () => {
    await setComputerTarget(stateDir, 'local');
    expect(await savedTarget(stateDir)).toEqual(LOCAL_TARGET);
    expect(targetStateDir(stateDir, LOCAL_TARGET)).toBe(stateDir);
    const machine = { kind: 'connected' as const, name: 'imac', machineId: 'm1', sshTarget: 'justingracier@imac', os: 'macOS' };
    expect(targetStateDir(stateDir, machine).startsWith(path.join(stateDir, 'computer', 'machines'))).toBe(true);
    expect(describeTarget(machine)).toBe('imac (connected machine)');
  });

  it('refuses a name no machine has, saying so', async () => {
    await expect(setComputerTarget(stateDir, 'not-a-machine')).rejects.toThrow(/not a machine ClikCode knows/);
  });

  it('puts a chosen machine in the process lane, and leaves local alone', async () => {
    expect(await placeMachineLane(stateDir)).toEqual(LOCAL_TARGET);
    expect(laneIsMachine()).toBe(false);
    // A run handed a rented computer names it by its address.
    vi.stubEnv('CLIKCODE_COMPUTER_TARGET', 'root@10.0.0.5');
    const target = await placeMachineLane(stateDir);
    expect(target.kind).toBe('rented');
    expect(laneIsMachine()).toBe(true);
    expect(process.env.CLIKCODE_BROWSER_LANE).toBe(machineLane(target));
  });
});
