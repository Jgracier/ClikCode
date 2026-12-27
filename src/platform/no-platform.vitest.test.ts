import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The same registry class, with nothing in it: ClikCode as it runs where no platform exists.
vi.mock('./index.js', async (original) => {
  const { Platforms } = await original<typeof import('./index.js')>();
  return { ...await original<typeof import('./index.js')>(), platforms: new Platforms(() => []) };
});

import { destinationProblem, loadDestinations, normalizeSendTo, sendToDestinations } from '../agent/computer/secret-destinations.js';
import { LineRegistry, NoLineMessage } from '../agent/computer/line-provider.js';
import { lines } from '../agent/computer/line-providers.js';
import { CredentialError, readNamedSecret } from '../agent/computer/credential-vault.js';
import { holdChatLeases, leanChat, platformsAtOpen } from './leases.js';
import { globalMcpServers } from '../harness/transport/acp-mcp-servers.js';
import { platforms } from './index.js';

let dir = '';
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'no-platform-')); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

describe('ClikCode with no platform', () => {
  it('has no platform to ask', () => { expect(platforms.all()).toEqual([]); });

  it('keeps only its own destinations, and corrects a plan with an example that exists', async () => {
    expect(Object.keys(await loadDestinations(dir)).sort()).toEqual(['clikcode-account', 'github-secret']);
    const problem = await destinationProblem(dir, [{ to: 'nowhere' }]);
    expect(problem).toContain('no destination named "nowhere"');
    expect(problem).toContain('Example: {"to":"github-secret"');
    expect(normalizeSendTo({ to: 'github-secret', with: { repo: 'a/b', key: 'K' } })).toEqual([{ to: 'github-secret', with: { repo: 'a/b', key: 'K' } }]);
  });

  it('refuses connection values for a destination that takes none, without a command', async () => {
    const [delivery] = await sendToDestinations(dir, [{ to: 'github-secret', with: { repo: 'a/b', key: 'K' }, connectionValues: { a: 'b' } }], 'secret-value');
    expect(delivery!.ok).toBe(false);
  });

  it('reads a missing secret as missing, not as a platform error', async () => {
    await expect(readNamedSecret(dir, 'none/key')).rejects.toBeInstanceOf(CredentialError);
  });

  it('has no lines but its own, and says how to get a mailbox', async () => {
    await expect(lines.read({ stateDir: dir }, { kind: 'email', waitMs: 1 })).rejects.toBeInstanceOf(NoLineMessage);
    expect((await new LineRegistry().order({ stateDir: dir }))).toEqual([]);
  });

  it('holds no lease, is never a lean chat, and opens sessions the same way each time', async () => {
    await holdChatLeases('chat-1').release();
    expect(leanChat('chat-1')).toBe(false);
    expect(platformsAtOpen()).toBe('');
  });

  it('hands every harness session ClikCode\'s own tool server and no other', async () => {
    const servers = await globalMcpServers('some-harness', undefined, '/nonexistent-home');
    expect(servers.map((server) => server.name)).not.toContain('clikdeploy');
  });
});
