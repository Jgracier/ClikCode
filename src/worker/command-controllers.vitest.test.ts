import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { divideScope } from './command-groups.js';

it.each(['memory pids cpu io', 'memory pids'])('enables the available delegated controllers: %s', controllers => {
  const dir = mkdtempSync(join(tmpdir(), 'clikcode-controllers-'));
  try {
    writeFileSync(join(dir, 'cgroup.controllers'), controllers);
    expect(divideScope(dir, 123)).toBe(true);
    expect(readFileSync(join(dir, 'cgroup.subtree_control'), 'utf8')).toBe(controllers.split(' ').map(c => `+${c}`).join(' '));
    expect(readFileSync(join(dir, 'agent/cgroup.procs'), 'utf8')).toBe('123');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
