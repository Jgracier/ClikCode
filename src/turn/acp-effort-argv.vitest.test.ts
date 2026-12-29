import { beforeEach, expect, it, vi } from 'vitest';
import { localHarnessForCommand } from '@clikcode/router/ai-local-harness';
import type { HarnessSession } from '../session/model.js';
import { turnPermissionOf } from './turn-permission.js';
import type { AiHarnessAccount } from '../harness/definition.js';
const { runAcpTurn } = vi.hoisted(() => ({ runAcpTurn: vi.fn() }));
vi.mock('../harness/transport/acp-client.js', async (original) => ({
  ...await original<typeof import('../harness/transport/acp-client.js')>(), runAcpTurn,
}));
const { runVendorSessionAttempt } = await import('./vendor-session-attempt.js');

const effortRefused = () => Object.assign(new Error('grok ACP does not offer effort high'), { acpUnsupportedEffort: true });
const attempt = (turnText: string) => runVendorSessionAttempt({
  harness: localHarnessForCommand('grok')!, account: { id: 'g', provider: 'xai' } as AiHarnessAccount,
  session: { id: 'grok-effort', workspace: process.cwd(), permissionMode: 'ask', effort: 'high' } as HarnessSession,
  transport: 'acp', permissionMode: turnPermissionOf({ id: 'grok-effort', permissionMode: 'ask' } as HarnessSession, localHarnessForCommand('grok')!), turnText, model: null, effort: 'high', environment: {}, images: [],
  run: {}, checkpoint: { persistNow: async () => undefined } as never, sharedObserver: {},
  onSessionId: async () => undefined,
});

beforeEach(() => runAcpTurn.mockReset());

it.each(['short', 'x'.repeat(200 * 1024)])('rejects unsupported ACP effort without a second attempt (case %#)', async (prompt) => {
  runAcpTurn.mockRejectedValueOnce(effortRefused());
  await expect(attempt(prompt)).rejects.toThrow('does not offer effort high');
  expect(runAcpTurn).toHaveBeenCalledOnce();
});
