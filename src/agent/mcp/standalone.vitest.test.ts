import { afterEach, expect, it } from 'vitest';
import { clikDeployConnectionCandidates, clikDeploySessionServer, clikDeployToolsAtOpen, standalone } from './clikdeploy-session.js';
import { clikDeploySignedIn } from './clikdeploy-call.js';
import { handleMcpRequest } from '../../commands/mcp-serve.js';

afterEach(() => { delete process.env.CLIKCODE_STANDALONE; });

it('standalone: no ClikDeploy sign-in, server, or step-up tool', async () => {
  process.env.CLIKCODE_STANDALONE = '1';
  expect(standalone()).toBe(true);
  expect(clikDeployConnectionCandidates()).toEqual([]);
  expect(clikDeploySignedIn()).toBe(false);
  expect(clikDeploySessionServer('/x/index.js')).toBeUndefined();
  expect(clikDeployToolsAtOpen()).toBe('none');
  const listed = await handleMcpRequest({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) as unknown as { result: { tools: { name: string }[] } };
  expect(listed.result.tools.map(t => t.name)).not.toContain('clikdeploy_step_up');
});

it('off by default', () => { expect(standalone()).toBe(false); });
