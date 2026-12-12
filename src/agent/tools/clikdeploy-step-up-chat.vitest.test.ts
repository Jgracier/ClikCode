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
});
