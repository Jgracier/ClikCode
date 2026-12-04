import { chmod, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('../../session/state/read.js', () => ({ readState: async () => ({}) }));
vi.mock('../computer/settings.js', () => ({ computerTunable: async () => 'test-model' }));
vi.mock('./route.js', () => ({ agentRoute: () => ({ sessionId: 'source-chat', harness: 'claude', account: { id: 'fixture', label: 'fixture', nativeProfile: '/unused' }, model: 'test-model' }) }));
vi.mock('../../harness/transport/profile-environment.js', () => ({ subscriptionCliEnvironment: () => ({ ...process.env }) }));
import { runHeadlessAgent } from './run.js';

afterEach(() => vi.unstubAllEnvs());

it.each(['connected', 'failed', 'missing-init'] as const)('runs a bounded task only with required tools (%s)', async mode => {
  const dir = await mkdtemp(join(tmpdir(), 'headless-tools-'));
  const cli = join(dir, 'claude');
  await writeFile(cli, `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const config = JSON.parse(fs.readFileSync(args[args.indexOf('--mcp-config') + 1], 'utf8'));
if (args[args.indexOf('--output-format') + 1] !== 'stream-json' || !args.includes('--verbose') || !args.includes('mcp__clikcode__*') || process.env.MCP_CONNECTION_NONBLOCKING !== '0' || !Object.values(config.mcpServers).every(s => s.alwaysLoad === true && s.env.CLIKCODE_SESSION_ID === 'source-chat')) process.exit(9);
const mode = ${JSON.stringify(mode)};
if (mode !== 'missing-init') console.log(JSON.stringify({ type: 'system', subtype: 'init', mcp_servers: Object.keys(config.mcpServers).map(name => ({ name, status: mode })) }));
if (mode === 'failed') setInterval(() => {}, 1000);
else console.log(JSON.stringify({ type: 'result', is_error: false, result: 'task complete' }));
`);
  await chmod(cli, 0o700);
  vi.stubEnv('PATH', `${dir}${delimiter}${process.env.PATH}`);
  const result = await runHeadlessAgent({ prompt: 'fixture', computer: { tab: 'fixture' }, servers: { clikdeploy: { command: 'node' } }, maxCalls: 3, maxMs: 3_000, stallMs: 3_000, stateDir: dir });
  expect(result.timedOut).toBe(false);
  if (mode === 'connected') { expect(result).toMatchObject({ text: 'task complete', calls: 0 }); expect(result.error).toBeUndefined(); }
  else expect(result.error).toContain(mode === 'failed' ? 'Required MCP server clikcode is failed' : 'did not confirm');
});
