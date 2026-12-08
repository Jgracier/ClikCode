import type { AiLocalHarnessDefinition } from './definition.js';

/** The harness signing in with `argv` in place of its own sign-in. loginRemoteArgv is the device form of the harness's OWN sign-in, so it
 * goes with it: a different command (a provider's connect, a route's sign-in) must not be replaced by it over plain SSH. */
export function withLoginArgv(harness: AiLocalHarnessDefinition, argv: readonly string[]): AiLocalHarnessDefinition {
  if (argv === harness.loginArgv) return harness;
  const { loginRemoteArgv: _own, ...rest } = harness;
  return { ...rest, loginArgv: argv };
}
