/** What switching a chat to a provider says, and the sign-in it asks for at that moment.
 *
 * Choosing a provider that is installed but signed out signs in right then, on the surface the choice came from (the editor's
 * card, the terminal's screen) -- not at the first message, which an empty chat may never send. A sign-in the user cancels or
 * that fails leaves the chat where it was: this runs BEFORE the chat is touched, so there is nothing to roll back. */
import { fallback, lifecycle } from '../../runtime/lifecycle-log.js';
import type { HarnessPrompter } from '../../harness/prompter.js';
import type { AiHarnessAccount, AiLocalHarnessDefinition } from '../../harness/definition.js';
import type { HarnessState } from '../../session/model.js';
import { hasAuthEvidence } from '../../harness/accounts/auth-files.js';
import { inspectNativeHarnessForPicker } from '../../harness/transport/native/inspect.js';
import { loginNativeHarness } from '../../harness/transport/native/login.js';
import { nativeProfileEnvironment } from '../../harness/transport/profile-environment.js';
import { providerState, providerStateOf, type ProviderStatus } from '../../session/provider-status.js';
import { TERMINAL } from '../../tui/active-terminal.js';
import { accountSignedOutOnDisk, signInCancelledLine, signInOutcomeSaid, syncAccountIdentityAfterLogin, withSignIn } from '../account.js';

export type ProviderSwitchOutcome = 'switched' | 'unchanged' | 'signed-in' | 'sign-in-cancelled' | 'sign-in-failed';

/** The switch's result: the target's status as it was when chosen (`status`), whether it is signed in now, and how it ended. */
export interface ProviderSwitch {
  /** The harness command (`claude`). */
  provider: string;
  name: string;
  status: ProviderStatus;
  compat?: true;
  signedIn: boolean;
  outcome: ProviderSwitchOutcome;
  /** Why it did not switch (`sign-in-cancelled`, `sign-in-failed`). */
  error?: string;
}

/** A switch that did not happen because the sign-in it needed was cancelled or failed; the chat is still on its previous provider. */
export class ProviderSignInError extends Error {
  readonly reason = 'not-signed-in' as const;
  constructor(message: string, readonly detail: ProviderSwitch) { super(message); }
}

/** Counted, never the message text. */
function noteSwitch(result: ProviderSwitch): void {
  lifecycle('provider.switch', { provider: result.provider, status: result.status, ...(result.compat ? { compat: true } : {}), signedIn: result.signedIn, outcome: result.outcome });
}

/** Read the target's status and, when it is installed and signed out and can be signed in to here, sign in now. Throws ProviderSignInError
 * when that does not work. `account`: the account the chat would use (its profile is the one signed in). */
export async function prepareProviderSwitch(
  harness: AiLocalHarnessDefinition, state: HarnessState, account: AiHarnessAccount | undefined, prompter: HarnessPrompter | undefined, moves: boolean,
): Promise<ProviderSwitch> {
  const installed = (await inspectNativeHarnessForPicker(harness).catch(fallback('commands/ai/provider-switch', { installed: false }))).installed;
  const standing = account && !harness.signInOptional
    ? providerStateOf(harness, installed, account.status === 'ready' && await accountSignedOutOnDisk(account) === false)
    : await providerState(harness, state.accounts, installed);
  const base: ProviderSwitch = {
    provider: harness.command, name: harness.displayName, status: standing.status, ...(standing.compat ? { compat: true as const } : {}),
    signedIn: standing.status === 'ready', outcome: moves ? 'switched' : 'unchanged',
  };
  const signer = prompter ?? TERMINAL.active;
  // Only a sign-in whose result can be read back from disk (hasAuthEvidence) is run ahead of the move: for the rest the move's own
  // sign-in (harness.ts aiHarnessSelect) stays the one place that asks, so nothing is asked twice.
  if (standing.status !== 'not-signed-in' || !harness.loginArgv || !signer || !hasAuthEvidence(harness)) { noteSwitch(base); return base; }
  try {
    await withSignIn(signer, harness.displayName, () => loginNativeHarness(harness, nativeProfileEnvironment(account?.nativeProfile)));
  } catch (error) {
    const cancelled = signInOutcomeSaid(error) === 'cancelled';
    const why = signInCancelledLine(error) ?? (error instanceof Error && error.message ? error.message.split('\n')[0]! : `Sign-in to ${harness.displayName} did not finish`);
    const failed: ProviderSwitch = { ...base, outcome: cancelled ? 'sign-in-cancelled' : 'sign-in-failed', error: why };
    noteSwitch(failed);
    throw new ProviderSignInError(`${why}; the chat stays on its current provider.`, failed);
  }
  if (account) await syncAccountIdentityAfterLogin(harness, account, state);
  const signedIn: ProviderSwitch = { ...base, signedIn: true, outcome: 'signed-in' };
  noteSwitch(signedIn);
  return signedIn;
}
