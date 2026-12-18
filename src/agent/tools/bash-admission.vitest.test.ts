import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { admitResourceWorkload, ResourceBusyError } from '../../worker/resource-admission.js';
import { disposeSessionState, sessionState } from '../session-state.js';
import type { ToolContext } from '../tool-contract.js';
import { bashTool } from './bash.js';
import { monitorTool } from './monitor.js';

vi.mock('../../worker/resource-admission.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../worker/resource-admission.js')>(),
  admitResourceWorkload: vi.fn(),
}));

let dir: string;
let ctx: ToolContext;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'clikcode-admission-'));
  ctx = {
    cwd: dir, addDirs: [], sessionId: 'admission', turnId: 't', stateDir: join(dir, 'state'), homeDir: dir,
    checkpoints: {} as ToolContext['checkpoints'], session: sessionState(join(dir, 'state'), 'admission'),
  } as ToolContext;
  vi.mocked(admitResourceWorkload).mockRejectedValue(new ResourceBusyError('io', 25));
});
afterEach(async () => {
  disposeSessionState(ctx.stateDir, ctx.session.sessionId);
  await rm(dir, { recursive: true, force: true });
  vi.clearAllMocks();
});

it.each([false, true])('does not launch a deferred command (background=%s)', async run_in_background => {
  const result = await bashTool.run({ command: 'node -e "process.exit(99)"', run_in_background }, ctx);
  expect(result.isError).toBe(true);
  expect(result.structuredContent).toMatchObject({ code: 'RESOURCE_BUSY', started: false });
  expect(ctx.session.shells.size).toBe(0);
});

it.each(['pwd', 'cd . && pwd'])('keeps %s available during resource pressure', async command => {
  const result = await bashTool.run({ command, sandbox: false }, ctx);
  expect(result.isError).toBeFalsy();
  expect(admitResourceWorkload).not.toHaveBeenCalled();
});

it('also defers a monitor rather than bypassing admission through its background shell', async () => {
  const result = await monitorTool.run({ command: 'node -e "process.exit(99)"', description: 'test' }, ctx);
  expect(result.structuredContent).toMatchObject({ code: 'RESOURCE_BUSY', started: false });
  expect(ctx.session.shells.size).toBe(0);
});

it('allows explicit cleanup through the usual command permissions', async () => {
  const result = await bashTool.run({ command: 'node -e "process.exit(0)"', resource_recovery: true, sandbox: false }, ctx);
  expect(result.isError).toBeFalsy();
  expect(admitResourceWorkload).not.toHaveBeenCalled();
});
