/** A provider choice in the editor: the switch's status is emitted, and a sign-in that is cancelled leaves the chat where it was. */
import { describe, expect, it, vi } from 'vitest';
import type { BridgeHost } from './bridge-host.js';
import type { ProviderSwitch } from '../commands/ai/provider-switch.js';

const mocks = vi.hoisted(() => ({ select: vi.fn() }));
vi.mock('../tui/pickers/conversation.js', () => ({ selectProviderConversation: mocks.select }));
vi.mock('../session/attach.js', () => ({ resolveSessionModel: async () => undefined }));
vi.mock('../tui/slash/handlers.js', () => ({ aiSessionCommand: async () => undefined }));
const { choose } = await import('./bridge-choose.js');
const { ProviderSignInError } = await import('../commands/ai/provider-switch.js');

function hostWith(sent: unknown[]): BridgeHost {
  const host = {
    sessionId: 's1', config: {}, prompter: {}, channel: { send: (message: unknown) => sent.push(message) },
    requireSession: () => 's1', quietly: (job: () => Promise<unknown>) => job(), switchTo: async () => undefined,
    prepareRoute: async () => undefined, emitSession: async () => undefined, refreshUsage: async () => undefined,
    current: async () => ({ session: { id: 's1', route: 'local' } }),
    enqueue: (job: () => Promise<void>) => { void job(); },
  };
  return host as unknown as BridgeHost;
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
const detail: ProviderSwitch = { provider: 'claude', name: 'Claude Code', status: 'not-signed-in', compat: true, signedIn: true, outcome: 'signed-in' };

describe('choosing a provider in the editor', () => {
  it('emits the target status and returns it with the result', async () => {
    const sent: unknown[] = [];
    mocks.select.mockImplementationOnce(async (...args: unknown[]) => { (args[4] as { onSwitch: (result: ProviderSwitch) => void }).onSwitch(detail); return 's1'; });
    await choose(hostWith(sent), 'r1', { kind: 'provider', provider: 'claude' });
    await settle();
    expect(sent).toContainEqual({ type: 'provider-switch', sessionId: 's1', ...detail });
    expect(sent).toContainEqual({ type: 'result', requestId: 'r1', ok: true, data: { sessionId: 's1', providerSwitch: detail } });
  });

  it('reports a cancelled sign-in as an event and a failed result carrying the same fields, with the chat not moved', async () => {
    const sent: unknown[] = [];
    const cancelled: ProviderSwitch = { ...detail, signedIn: false, outcome: 'sign-in-cancelled', error: 'Sign-in to Claude Code cancelled' };
    mocks.select.mockRejectedValueOnce(new ProviderSignInError('Sign-in to Claude Code cancelled; the chat stays on its current provider.', cancelled));
    await choose(hostWith(sent), 'r2', { kind: 'provider', provider: 'claude' });
    await settle();
    expect(sent).toContainEqual({ type: 'provider-switch', sessionId: 's1', ...cancelled });
    expect(sent).toContainEqual({ type: 'result', requestId: 'r2', ok: false, error: expect.stringContaining('stays on its current provider'), data: { providerSwitch: cancelled } });
  });
});
