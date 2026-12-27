import { chmod, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../session/state/read.js', () => ({ readState: async () => ({}) }));
vi.mock('../../platform/gateway-connection.js', () => ({ gatewayConnection: () => ({ baseUrl: 'http://127.0.0.1:1', apiKey: 'fixture-key-not-real' }) }));
vi.mock('conf', () => ({ default: class { get() { return undefined; } } }));
import { runHeadlessAgent } from './run.js';

afterEach(() => vi.unstubAllEnvs());

/** A `claude` that answers by the model it was asked for: "limited" and "gone" are refused by the Gateway (529, 404), "broken" by a real error (500), "good" answers. */
async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'headless-routes-'));
  await writeFile(join(dir, 'claude'), `#!/usr/bin/env node
const args = process.argv.slice(2);
const model = args[args.indexOf('--model') + 1];
const say = e => console.log(JSON.stringify(e));
say({ type: 'system', subtype: 'init', mcp_servers: [] });
if (model === 'limited') { say({ type: 'system', subtype: 'api_retry', error_status: 529, error: 'overloaded' }); setInterval(() => {}, 1000); }
else if (model === 'gone') { say({ type: 'system', subtype: 'api_retry', error_status: 404, error: 'model not found' }); setInterval(() => {}, 1000); }
else if (model === 'broken') { say({ type: 'system', subtype: 'api_retry', error_status: 500, error: 'internal' }); say({ type: 'result', is_error: true, errors: ['boom'] }); process.exit(1); }
else say({ type: 'result', is_error: false, result: 'done by ' + model });
`);
  await chmod(join(dir, 'claude'), 0o700);
  vi.stubEnv('PATH', `${dir}${delimiter}${process.env.PATH}`);
  const run = (gatewayModel: string) => runHeadlessAgent({ prompt: 'fixture', servers: {}, maxCalls: 3, maxMs: 8_000, stallMs: 8_000, stateDir: dir, gatewayModel });
  return { dir, run };
}

describe('one Gateway model per run, never another', () => {
  it('answers on the pinned model', async () => {
    const { run } = await fixture();
    const result = await run('good');
    expect(result).toMatchObject({ text: 'done by good', route: 'gateway:good', model: 'good' });
    expect(result.error).toBeUndefined();
  });
  it('a limit ends the run on that model, with its error', async () => {
    const { run } = await fixture();
    const result = await run('limited');
    expect(result.route).toBe('gateway:limited');
    expect(result.error).toContain('Gateway (limited)');
    expect(result.text).not.toContain('done by');
    expect(result.calls).toBe(0);
  });
  it('an unserved model ends the run on that model, never on another', async () => {
    const { run } = await fixture();
    const result = await run('gone');
    expect(result.route).toBe('gateway:gone');
    expect(result.error).toContain('Gateway (gone)');
    expect(result.text).not.toContain('done by');
  });
  it('a real error ends the run on that model', async () => {
    const { run } = await fixture();
    const result = await run('broken');
    expect(result.route).toBe('gateway:broken');
    expect(result.error).toBeDefined();
    expect(result.text).not.toContain('done by');
  });
});
