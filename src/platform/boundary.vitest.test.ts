import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { Platforms } from './index.js';

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const INTEGRATION = join(SRC, 'integrations', 'clikdeploy');
/** The one file that names the platforms. */
const REGISTRY = join(SRC, 'platform', 'index.ts');

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : sources(path);
    return /\.ts$/.test(entry.name) && !/\.(vitest\.)?test(-support)?\.ts$/.test(entry.name) ? [path] : [];
  });
}

const imports = (file: string): string[] =>
  [...readFileSync(file, 'utf8').matchAll(/(?:from\s+|import\s*\(\s*|import\s+)['"](\.{1,2}\/[^'"]+)['"]/g)].map((match) => match[1]!);

describe('ClikCode does not depend on a platform', () => {
  it('no code outside the integration (and the registry) imports ClikDeploy\'s', () => {
    const offenders = sources(SRC)
      .filter((file) => !file.startsWith(INTEGRATION + '/') && file !== REGISTRY)
      .flatMap((file) => imports(file).filter((spec) => resolve(dirname(file), spec).startsWith(INTEGRATION)).map((spec) => `${relative(SRC, file)} -> ${spec}`));
    expect(offenders, 'ask for a capability through platform/index.ts instead (platform/platform.ts)').toEqual([]);
  });

  it('the registry is the only core file that names the integration', () => {
    const names = sources(SRC).filter((file) => !file.startsWith(INTEGRATION + '/') && /integrations\/clikdeploy/.test(readFileSync(file, 'utf8')) && file !== REGISTRY);
    expect(names.map((file) => relative(SRC, file))).toEqual([]);
  });
});

describe('with no platform signed in or installed', () => {
  const none = new Platforms(() => []);
  it('offers no capability, and asks for nothing', async () => {
    for (const key of ['mcpServer', 'tools', 'lines', 'consent', 'vault', 'chat', 'secrets', 'authenticator', 'serve', 'gateway'] as const) {
      expect(none.first(key)).toBeUndefined();
      expect(none.with(key)).toEqual([]);
    }
    expect(await none.tools()).toEqual([]);
  });

  it('answers the hosted model service as one that is not there', async () => {
    const { Platforms: Registry } = await import('./index.js');
    expect(new Registry(() => []).first('gateway')).toBeUndefined();
    const { unavailable } = await import('./gateway.js');
    expect(unavailable.gatewaySubscriptionsOn({} as never)).toBe(false);
    expect(await unavailable.gatewayAgents()).toEqual([]);
    await expect(unavailable.gatewayLogin({} as never)).rejects.toThrow(/No platform is signed in/);
  });
});
