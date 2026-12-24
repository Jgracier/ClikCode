/** The accounts service's view of providers and accounts: ClikCode's own
 * registry (session state's `accounts`, one profile each under
 * <home>/profiles/<harness>/<id>/) and catalog, said in the service API's
 * words. Pure: what is read, and from where, is service/backend.ts. */
import type { AiHarnessAccount, AiLocalHarnessDefinition } from '../harness/definition.js';
import { supportsKeyPaste } from '../harness/accounts/profile-key.js';
import type { UsageWindow } from '../harness/accounts/usage-reading.js';

export type LoginKind = 'device' | 'url-code' | 'api-key';

export interface ServiceProvider {
  provider: string;
  harness: string;
  name: string;
  loginKinds: LoginKind[];
  installed: boolean;
  /** session/provider-status.ts; added when the backend reads it. */
  status?: 'ready' | 'not-installed' | 'not-signed-in';
  compat?: true;
}

export type AccountStatus = 'connected' | 'needs-login' | 'expired' | 'revoked' | 'limited' | 'unknown';

export interface ServiceAccount {
  id: string;
  provider: string;
  harness: string;
  label: string;
  status: AccountStatus;
  detail?: string;
  checkedAt?: string;
  models?: string[];
  /** The binding window (nearest its limit) at the top level, for older readers; every non-advisory window in `windows`, for bars. */
  usage?: { window?: string; remainingPct?: number; resetsAt?: string; windows?: Array<{ name: string; remainingPct: number; resetsAt?: string }> };
}

/** How a harness's own login can be finished with no terminal and no
 * browser on this machine: its device sign-in (a code approved anywhere),
 * its link with a code pasted back, a key pasted in. Empty: it cannot. */
export function loginKinds(harness: Pick<AiLocalHarnessDefinition, 'loginArgv' | 'loginRemoteArgv' | 'loginKeyCommand' | 'loginKeyRoutes' | 'authEnv' | 'provider' | 'localAuth'>): LoginKind[] {
  const kinds = new Set<LoginKind>();
  const device = (argv: readonly string[] | undefined): boolean => Boolean(argv?.some((part) => /device/i.test(part)));
  // A remote sign-in is a device one only where it says so: Devin's is its link with a token pasted back.
  if (device(harness.loginRemoteArgv) || device(harness.loginArgv)) kinds.add('device');
  else if (harness.loginArgv !== undefined && !harness.loginKeyCommand) kinds.add('url-code');
  if (supportsKeyPaste(harness)) kinds.add('api-key');
  return [...kinds];
}

/** Every provider ClikCode can sign in to headlessly and run a turn on. */
export function serviceProviders(
  harnesses: readonly AiLocalHarnessDefinition[], canRunTurns: (harness: AiLocalHarnessDefinition) => boolean, installed: (harness: AiLocalHarnessDefinition) => boolean,
  standing?: (harness: AiLocalHarnessDefinition) => { status: ServiceProvider['status']; compat?: true },
): ServiceProvider[] {
  return harnesses.filter((harness) => canRunTurns(harness) && (harness.loginArgv !== undefined || harness.loginKeyCommand))
    .map((harness) => ({ provider: harness.provider, harness: harness.command, name: harness.displayName, loginKinds: loginKinds(harness), installed: installed(harness), ...standing?.(harness) }))
    .filter((provider) => provider.loginKinds.length > 0);
}

export interface AccountFacts {
  harness?: string;
  /** Recorded as signed in, but its credential is gone from its profile. */
  signedOutOnDisk: boolean;
  /** The check of its profile threw: not known to be signed in, so its sign-in is offered again. */
  signInUnchecked?: true;
  /** accountCanTakeTurn: signed in, verified, usage left. */
  canTakeTurn: boolean;
  /** When an account out of usage is back (accountBackAt). */
  backAt?: string;
  windows?: readonly UsageWindow[];
  usageLabel?: string;
}

/** One account, as the service API says it. */
export function serviceAccountView(account: AiHarnessAccount, facts: AccountFacts): ServiceAccount {
  const base = {
    id: account.id, provider: account.provider, harness: facts.harness ?? account.provider, label: account.label,
    ...(account.usageCheckedAt ?? account.usage?.at ? { checkedAt: account.usageCheckedAt ?? account.usage!.at } : {}),
    ...(account.models.length ? { models: [...account.models] } : {}),
  };
  const usage = usageSummary(facts.windows, facts.backAt);
  const withUsage = usage ? { usage } : {};
  if (!facts.harness) return { ...base, status: 'unknown', detail: `${account.provider} is no longer a supported tool` };
  if (account.status === 'needs_login' || facts.signedOutOnDisk || facts.signInUnchecked) {
    const detail = account.neverSignedIn ? 'never signed in' : facts.signedOutOnDisk ? 'its sign-in is gone from its profile'
      : facts.signInUnchecked && account.status !== 'needs_login' ? 'its sign-in could not be checked' : undefined;
    return { ...base, status: 'needs-login', ...(detail ? { detail } : {}) };
  }
  if (account.status === 'offline') return { ...base, status: 'unknown', detail: 'offline', ...withUsage };
  if (account.verification) {
    return { ...base, status: 'revoked', detail: `the vendor will not serve this account until it is verified${account.verification.url ? `: ${account.verification.url}` : ''}`, ...withUsage };
  }
  if (!facts.canTakeTurn) return { ...base, status: 'limited', detail: facts.usageLabel ?? 'out of usage', ...withUsage };
  return { ...base, status: 'connected', ...(facts.usageLabel ? { detail: facts.usageLabel } : {}), ...withUsage };
}

/** The window nearest its limit (the one that stops the account first), and every window it reports. */
export function usageSummary(windows: readonly UsageWindow[] | undefined, backAt?: string): ServiceAccount['usage'] | undefined {
  const shown = (windows ?? []).filter((window) => !window.advisory);
  const binding = [...shown].sort((left, right) => right.usedPct - left.usedPct)[0];
  if (!binding && !backAt) return undefined;
  const left = (window: UsageWindow) => Math.max(0, Math.min(100, Math.round(100 - window.usedPct)));
  return {
    ...(binding ? { window: binding.name, remainingPct: left(binding) } : {}),
    ...(backAt ?? binding?.resetsAt ? { resetsAt: backAt ?? binding!.resetsAt } : {}),
    ...(shown.length ? { windows: shown.map((window) => ({ name: window.name, remainingPct: left(window), ...(window.resetsAt ? { resetsAt: window.resetsAt } : {}) })) } : {}),
  };
}
