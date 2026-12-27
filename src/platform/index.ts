/** The platforms ClikCode can use, and the one place that names them. Everything else asks by capability:
 * `platforms.first('vault')` is the vault some platform offers, or undefined. The list is built on first use, not at import, so the
 * modules a platform uses can themselves ask for platforms without an import-order trap. */
import type { ToolDefinition } from '../agent/tool-contract.js';
import type { Capability, Platform } from './platform.js';
import { clikDeployPlatform } from '../integrations/clikdeploy/platform.js';

export class Platforms {
  private built: readonly Platform[] | undefined;
  constructor(private readonly make: () => readonly Platform[]) {}
  all(): readonly Platform[] { return this.built ??= this.make(); }
  /** Every platform offering the capability, in registration order. */
  with<K extends Capability>(key: K): Array<Platform & Required<Pick<Platform, K>>> {
    return this.all().filter((platform): platform is Platform & Required<Pick<Platform, K>> => platform[key] !== undefined);
  }
  /** The tools every session lists, from every platform that offers some. */
  async tools(): Promise<ToolDefinition[]> { return (await Promise.all(this.with('tools').map((platform) => platform.tools()))).flat(); }
  /** The capability of the first platform that offers it. */
  first<K extends Capability>(key: K): NonNullable<Platform[K]> | undefined {
    return this.with(key)[0]?.[key] as NonNullable<Platform[K]> | undefined;
  }
}

export const platforms = new Platforms(() => [clikDeployPlatform]);
