/** Keep helper history and settings disposable; link only the selected
 * account's declared authentication files so token refresh reaches it. */
import { mkdir, symlink, stat } from 'node:fs/promises';
import { dirname, join, relative, isAbsolute } from 'node:path';
import type { AiHarnessAccount } from '../../harness/definition.js';
import { allLocalHarnesses, localHarnessForCommand } from '../../runtime/lazy-bridge.js';
import { expandAuthPaths, expandAuthPath } from '../../harness/accounts/auth-files.js';
import { nativeProfileEnvironment, subscriptionCliEnvironment, SUBSCRIPTION_SCRUBBED_VARIABLES } from '../../harness/transport/profile-environment.js';
import { stateDirectory } from '../../session/store/paths.js';
import { quiet } from '../../runtime/lifecycle-log.js';

export async function isolatedHelperEnvironment(command: string, account: AiHarnessAccount, dir: string): Promise<Record<string, string>> {
  const harness = localHarnessForCommand(command);
  if (!harness || !account.nativeProfile) throw new Error(`No isolated account profile for ${command}.`);
  const source = subscriptionCliEnvironment(account.nativeProfile);
  // Shared transports overlay process.env. Empty overrides prevent a removed
  // parent key from reappearing when that overlay is applied.
  for (const name of SUBSCRIPTION_SCRUBBED_VARIABLES) source[name] = '';
  for (const definition of allLocalHarnesses()) for (const name of definition.authEnv ?? []) source[name] = '';
  const home = join(dir, 'home'), profile = account.nativeProfile.env === 'HOME' ? home : join(dir, 'profile');
  await mkdir(profile, { recursive: true });
  const environment = { ...source, ...nativeProfileEnvironment({ env: 'HOME', path: home }),
    ...nativeProfileEnvironment({ ...account.nativeProfile, path: profile, extraEnv: Object.fromEntries(Object.entries(account.nativeProfile.extraEnv ?? {}).map(([key, value]) => [key, value.replaceAll(account.nativeProfile!.path, profile)])) }), CLIKCODE_HOME: stateDirectory() };
  let linked = 0;
  for (const entry of harness.authFiles ?? []) {
    for (const original of await expandAuthPaths(entry.path, source)) {
      if (!await stat(original).catch(quiet('agent/headless/environment'))) continue;
      const sourcePattern = expandAuthPath(entry.path, source);
      const targetPattern = expandAuthPath(entry.path, environment);
      const target = sourcePattern.includes('*') ? targetPattern.slice(0, targetPattern.indexOf('*')) + original.slice(sourcePattern.indexOf('*')) : targetPattern;
      const inside = relative(dir, target);
      if (isAbsolute(inside) || inside.startsWith('..')) throw new Error(`The ${command} auth file cannot be isolated.`);
      await mkdir(dirname(target), { recursive: true });
      await symlink(original.replace(/\/$/, ''), target.replace(/\/$/, ''), (await stat(original)).isDirectory() ? 'dir' : 'file');
      linked++;
    }
  }
  if (!linked && !harness.signInOptional) throw new Error(`${command} has no declared authentication files available for an isolated helper.`);
  return Object.fromEntries(Object.entries(environment).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
}
