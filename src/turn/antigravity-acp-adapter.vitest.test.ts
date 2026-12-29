import { beforeEach, expect, it, vi } from 'vitest';
import { localHarnessForCommand } from '@clikcode/router/ai-local-harness';
import type { HarnessSession } from '../session/model.js';
import { runAttempt } from './vendor-attempt.js';

const { runVendorCliAttempt, runAcpTurn, signInForTurn } = vi.hoisted(() => ({
  runVendorCliAttempt: vi.fn(), runAcpTurn: vi.fn(), signInForTurn: vi.fn(),
}));
vi.mock('./vendor-cli-attempt.js', () => ({ runVendorCliAttempt }));
vi.mock('./vendor-sign-in.js', () => ({ signInForTurn }));
vi.mock('./turn-environment.js', () => ({
  turnEnvironment: (_harness: unknown, account: { nativeProfile?: { path: string } }) =>
    account.nativeProfile ? { HOME: account.nativeProfile.path } : {},
}));
vi.mock('../harness/transport/acp-client.js', async original => ({
  ...await original<typeof import('../harness/transport/acp-client.js')>(), runAcpTurn,
}));
vi.mock('./compaction-run.js', () => ({ compactThresholdLaunch: async () => ({ environment: {} }) }));

beforeEach(() => vi.clearAllMocks());

it('sends the selected Antigravity model once on its CLI adapter and reuses the shared thread', async () => {
  const harness = localHarnessForCommand('antigravity')!;
  const session = { id: 'agy-test', workspace: process.cwd(), nativeSessionId: 'existing-thread', nativeTransport: 'acp', permissionMode: 'ask' } as HarnessSession;
  runVendorCliAttempt.mockResolvedValueOnce({ text: 'continued', nativeSessionId: 'existing-thread', isError: false });
  const result = await runAttempt({
    harness, session, account: { id: 'agy', provider: 'antigravity', status: 'ready' }, state: { accounts: [] },
    permissionMode: 'ask', turnText: 'continue', model: 'claude-sonnet-4-6', images: [], run: {},
  } as never, { beginAttempt: vi.fn(), resetAttempt: vi.fn(), sharedObserver: {} } as never);
  expect(result).toMatchObject({ transport: 'acp-cli', result: { text: 'continued' } });
  expect(runVendorCliAttempt).toHaveBeenCalledOnce();
  expect(runVendorCliAttempt).toHaveBeenCalledWith(expect.objectContaining({ model: 'claude-sonnet-4-6', session }));
  expect(runAcpTurn).not.toHaveBeenCalled();
  expect(session.nativeSessionId).toBe('existing-thread');
});

it('uses the newly signed-in account profile on the first prompt', async () => {
  const harness = localHarnessForCommand('antigravity')!;
  const account = { id: 'new-agy', provider: 'antigravity', status: 'needs_login' };
  signInForTurn.mockImplementationOnce(async (ctx) => {
    ctx.account = { ...account, status: 'ready', nativeProfile: { env: 'HOME', path: '/profiles/new-agy' } };
    return true;
  });
  runVendorCliAttempt.mockResolvedValueOnce({ text: 'signed in' });
  await runAttempt({
    harness, account, session: { id: 'agy-sign-in', workspace: process.cwd() },
    state: { accounts: [] }, permissionMode: 'ask', turnText: 'hello', model: null, images: [], run: {}, attempt: {},
  } as never, { beginAttempt: vi.fn(), resetAttempt: vi.fn(), sharedObserver: {} } as never);
  expect(signInForTurn).toHaveBeenCalledOnce();
  expect(runVendorCliAttempt).toHaveBeenCalledWith(expect.objectContaining({ environment: { HOME: '/profiles/new-agy' } }));
});
