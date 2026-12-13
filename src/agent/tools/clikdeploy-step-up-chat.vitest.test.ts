// A chat handed a ClikDeploy key (a canvas turn's) unlocks THAT key: the code goes out with the key the chat's tools call with, and no
// receipt is written into the machine's sign-in config.
import { describe, expect, it, vi } from 'vitest';
import type { ToolContext } from '../tool-contract.js';

const h = vi.hoisted(() => ({ set: vi.fn() }));
vi.mock('../mcp/clikdeploy-session.js', () => ({
  chatClikDeployConnection: () => ({ url: 'https://clikdeploy.test', key: 'turn-key', chat: true, config: { set: h.set, get: () => 'machine-receipt' }, codeConfig: { set: h.set, get: () => undefined } }),
}));

import { clikDeployStepUpTool } from './clikdeploy-step-up.js';

describe('step-up in a chat handed a key', () => {
  it("sends the code with the chat's key and keeps no receipt on the machine", async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ data: { token: 'receipt' } }), { status: 200 }));
    const result = await clikDeployStepUpTool.run({ action: 'unlock' }, { requestPrivateSecret: async () => '123456' } as unknown as ToolContext);
    expect(result.isError).toBeUndefined();
    expect((fetchMock.mock.calls[0]![1]!.headers as Record<string, string>).authorization).toBe('Bearer turn-key');
    expect(h.set).not.toHaveBeenCalled();
    fetchMock.mockRestore();
  });

  it.each([
    ['an ended key', 401, '{"error":"API key has expired","code":"BEARER_EXPIRED"}', /This chat's ClikDeploy key has ended \(it expired\).*new message from the ClikDeploy canvas/],
    ['a key ClikDeploy no longer knows', 401, '{"error":"Invalid API key","code":"BEARER_INVALID"}', /has ended \(ClikDeploy no longer knows it\)/],
    ['a key that is not a super admin\'s', 403, '{"error":"Super admin required"}', /not a super admin's.*clikdeploy login/],
  ])('asks ClikDeploy about the key first: %s costs no code', async (_name, status, body, said) => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(body, { status }));
    const ask = vi.fn(async () => '123456');
    const result = await clikDeployStepUpTool.run({ action: 'unlock' }, { requestPrivateSecret: ask } as unknown as ToolContext);
    expect(result.isError).toBe(true);
    expect(result.output).toMatch(said);
    expect(ask).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]![0])).toBe('https://clikdeploy.test/api/admin/2fa');
    fetchMock.mockRestore();
  });

  it('an unlock already live is said, not asked for again', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('{"data":{"enabled":true,"unlocked":true}}', { status: 200 }));
    const ask = vi.fn(async () => '123456');
    const result = await clikDeployStepUpTool.run({ action: 'unlock' }, { requestPrivateSecret: ask } as unknown as ToolContext);
    expect(result.output).toMatch(/already unlocked/);
    expect(ask).not.toHaveBeenCalled();
    fetchMock.mockRestore();
  });
});
