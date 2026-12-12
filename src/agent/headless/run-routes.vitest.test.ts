import { chmod, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../session/state/read.js', () => ({ readState: async () => ({}) }));
vi.mock('../models/for-session.js', () => ({ gatewayConnection: () => ({ baseUrl: 'http://127.0.0.1:1', apiKey: 'fixture-key-not-real' }) }));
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
  const g = (model: string) => ({ kind: 'gateway' as const, model });
  const run = (routes: ReturnType<typeof g>[]) => runHeadlessAgent({ prompt: 'fixture', servers: {}, maxCalls: 3, maxMs: 8_000, stallMs: 8_000, stateDir: dir, routes });
  return { dir, g, run };
}

describe('moving a run between model routes', () => {
  it('switches on a limit, logs why, and holds the limited route so the next run skips it', async () => {
    const { g, run } = await fixture();
    const first = await run([g('limited'), g('good')]);
    expect(first).toMatchObject({ text: 'done by good', route: 'gateway:good' });
    expect(first.switches).toMatchObject([{ from: 'gateway:limited', to: 'gateway:good', reason: 'limit' }]);
    expect(first.switches![0]!.until).toBeDefined();
    const second = await run([g('limited'), g('good')]);
    expect(second).toMatchObject({ text: 'done by good', route: 'gateway:good' });
    expect(second.switches).toBeUndefined();
  });
  it('switches on a model that is not served', async () => {
    const { g, run } = await fixture();
    expect((await run([g('gone'), g('good')])).switches).toMatchObject([{ from: 'gateway:gone', reason: 'not-served' }]);
  });
  it('never switches away from a real error', async () => {
    const { g, run } = await fixture();
    const result = await run([g('broken'), g('good')]);
    expect(result.switches).toBeUndefined();
    expect(result.route).toBe('gateway:broken');
    expect(result.error).toBeDefined();
    expect(result.text).not.toContain('done by');
  });
  it('says so when every route is at a limit, and does not run a weaker one', async () => {
    const { g, run } = await fixture();
    await run([g('limited')]);
    const result = await run([g('limited')]);
    expect(result.error).toContain('Every capable route is at a limit');
    expect(result.calls).toBe(0);
  });
});
