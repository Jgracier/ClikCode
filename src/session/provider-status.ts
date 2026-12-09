/** How a provider stands right now, decided here once: installed, signed in, and whether it runs through the Mac compat shim.
 * Every list that carries `installed` and `signedIn` (the editor's provider list, the service's providers) adds this as `status` and
 * `compat`; the switch (session/provider-switch.ts) and the turn read the same answer. */
import { hasAuthEvidence, authEvidencePresent } from '../harness/accounts/auth-files.js';
import { macosCompatActive } from '../harness/compat/macos-legacy.js';
import type { AiHarnessAccount, AiLocalHarnessDefinition } from '../harness/definition.js';
import { quiet } from '../runtime/lifecycle-log.js';

/** `not-signed-in`: installed, with no account whose credential is there. */
export type ProviderStatus = 'ready' | 'not-installed' | 'not-signed-in';

export interface ProviderState {
  status: ProviderStatus;
  /** Runs only through the macOS legacy shim (src/harness/compat/macos-legacy.ts). Still `ready` when signed in. */
  compat?: true;
}

/** Credential checks that threw, by which: each is read as unknown, never as signed in, so the sign-in is offered. */
export const providerStatusErrors = { account: 0, evidence: 0 };

const unknownReading = (which: keyof typeof providerStatusErrors) => (error: unknown): undefined => {
  providerStatusErrors[which] += 1;
  quiet('session/provider-status')(error);
  return undefined;
};

/** Signed in for real: a ready account whose credential is still on disk (accountSignedOutOnDisk -- an account can be recorded ready
 * long after its keychain item or file is gone), or, with no ready account, the vendor's own credential in its default profile. */
export async function providerSignedIn(harness: AiLocalHarnessDefinition, accounts: readonly AiHarnessAccount[], installed: boolean): Promise<boolean> {
  if (!installed) return false;
  // A vendor that runs signed out (OpenCode's free models) is ready as soon as it is installed.
  if (harness.signInOptional) return true;
  const { accountSignedOutOnDisk } = await import('../commands/account.js');
  for (const account of accounts) {
    if (account.provider !== harness.provider || account.status !== 'ready') continue;
    // A check that failed is unknown: not ready, so the sign-in is offered rather than a turn failing on a credential that is gone.
    if (await accountSignedOutOnDisk(account).catch(unknownReading('account')) === false) return true;
  }
  return hasAuthEvidence(harness) && await authEvidencePresent(harness, {}).catch(unknownReading('evidence')) === true;
}

export function providerStateOf(harness: Pick<AiLocalHarnessDefinition, 'command'>, installed: boolean, signedIn: boolean): ProviderState {
  return {
    status: !installed ? 'not-installed' : signedIn ? 'ready' : 'not-signed-in',
    ...(harness.command === 'claude' && installed && macosCompatActive() ? { compat: true as const } : {}),
  };
}

export async function providerState(harness: AiLocalHarnessDefinition, accounts: readonly AiHarnessAccount[], installed: boolean): Promise<ProviderState> {
  return providerStateOf(harness, installed, await providerSignedIn(harness, accounts, installed));
}
