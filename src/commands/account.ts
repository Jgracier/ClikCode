/**
 * `clikcode account`: listing, adding, signing in and out, and removing the
 * accounts a harness runs as.
 */

import { fallback, quiet } from '../runtime/lifecycle-log.js';
import { randomUUID } from 'node:crypto';
import { saveVersionMemo } from '../harness/transport/native/version-memo.js';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import chalk from 'chalk';
import { emitResult } from '../cli/structured-output.js';
import type { HarnessPrompter } from '../harness/prompter.js';
import { INERT_DEADLINE_MS, PROBE_DEADLINE_MS, vendorCommandText } from '../harness/accounts/vendor-probe.js';
import { inspectNativeHarness } from '../harness/transport/native/inspect.js';
import { harnessInstallRoute, manualInstallCommand } from '../harness/transport/native/install-route.js';
import { loginNativeHarness, withSignInScreen } from '../harness/transport/native/login.js';
import { SignInCancelled } from '../login/vendor-sign-in.js';
import { builtInHarnesses, harnessAdapterVersion, harnessIntegrationLevel, harnessSupportsEffort, harnessSupportsModelSelection, localHarnessForCommand, localHarnessForProvider } from '../runtime/lazy-bridge.js';
import { nativeTranscriptReader, FS_SESSION_DISCOVERY } from '../session/discovery/registry.js';
import { stateDirectory } from '../session/store/paths.js';
import { readState } from '../session/state/read.js';
import { accountView } from '../session/state/views.js';
import { writeState } from '../session/state/write.js';
import { loadIndex } from '../session/state/index-file.js';
import { adoptStoredAccount } from '../session/state/merge.js';
import { accountUsageCanBeAsked, accountUsageLabel, accountUsageReading, probeInFlight } from '../harness/accounts/account-usage.js';
import { USAGE_RECHECK_MS, accountCanTakeTurn, clearQuotaMark, usageAskedAt, usageResetLabel } from '../harness/accounts/usage-reading.js';
import type { AiHarnessAccount, AiHarnessAuthKind, AiLocalHarnessDefinition } from '../harness/definition.js';
import type { HarnessState } from '../session/model.js';
import { deriveAccountLabel, matchingVendorAccount, nameAccount } from '../harness/accounts/labels.js';
import { keyVariables, readProfileKey } from '../harness/accounts/profile-key.js';
import { profileEnvironment, purgeAccountProfile, resolvePurgeableProfile } from '../harness/accounts/profiles.js';
import { adoptAuthFiles, authEvidencePresent, authFilePresent, harnessCanLogout, hasAuthEvidence, logoutNativeHarness } from '../harness/accounts/auth-files.js';
import { vendorCredentialCapture } from '../harness/accounts/vendor-identity.js';
import { apiKeyAccountEmail } from '../harness/accounts/api-key-identity.js';
import { profileExtraEnvironment } from '../harness/transport/profile-environment.js';

// emitHarnessOutput is defined in ai.ts (the HTTP-server-adjacent JSON/panel
// output helper) -- passed in rather than imported to avoid a circular
// import back to the file this module was extracted from.
type EmitHarnessOutput = (payload: Record<string, unknown>) => void;

let emitHarnessOutput: EmitHarnessOutput = () => {};

export function setEmitHarnessOutput(fn: EmitHarnessOutput): void { emitHarnessOutput = fn; }

/** What happens at an account's limit, said once with the list. */
const ACCOUNT_LIMIT_NOTE = 'At an account\'s usage limit, ClikCode moves the chat to another account of the same provider that has usage left (`fallbacks`), and the turn carries on. With none left, it offers another provider.';

/** How long the list waits for the probes it starts before it shows what it has. */
const ACCOUNT_LIST_PROBE_WAIT_MS = 1_500;

/** The vendor keeps its sign-in where the catalog says (`authFiles`, a key
 * variable, a macOS Keychain item): an account recorded as ready whose
 * credential is gone is signed out, whatever it was when ClikCode last saw
 * it. The same evidence the background gate reads (vendor-probe.ts). */
export async function accountSignedOutOnDisk(account: AiHarnessAccount): Promise<boolean> {
  if (account.authKind !== 'vendor-cli' || account.status !== 'ready') return false;
  const harness = localHarnessForProvider(account.provider);
  if (!harness || !hasAuthEvidence(harness)) return false;
  return !await authEvidencePresent(harness, profileEnvironment(harness, account));
}

/** Each account and what is left on it -- what a person, or an agent
 * checking accounts, wants from this list. The model catalog is long and
 * rarely the question, so it comes only with `--models`. */
export async function aiAccountsList(options: { models?: boolean } = {}): Promise<void> {
  const state = await readState({ transcripts: [] });
  const signedOut = new Set((await Promise.all(state.accounts.map(async (account) => await accountSignedOutOnDisk(account) ? account.id : undefined))).filter(Boolean));
  const ready = (account: AiHarnessAccount): boolean => account.status === 'ready' && !signedOut.has(account.id) && accountCanTakeTurn(account);
  // Each account's probe runs on its own, behind its own cache entry
  // (account-usage.ts). The list shows what was last read and waits only a
  // moment for the probes it starts: one that never answers (a vendor CLI
  // with no clock) shows as "checking…", it never holds the list.
  const now = Date.now();
  const asking = state.accounts.filter((account) => account.status === 'ready' && accountUsageCanBeAsked(account)
    && now - usageAskedAt(account) >= USAGE_RECHECK_MS);
  await Promise.race([
    Promise.allSettled(asking.map((account) => accountUsageReading(account, state))),
    new Promise<void>((resolve) => { setTimeout(resolve, ACCOUNT_LIST_PROBE_WAIT_MS).unref(); }),
  ]);
  const accounts = await Promise.all(state.accounts.map(async (account) => {
    const reading = await accountUsageReading(account, state, { cachedOnly: true });
    const checking = !reading && account.status === 'ready' && accountUsageCanBeAsked(account)
      && (probeInFlight(account) || (!account.usage && now - usageAskedAt(account) < USAGE_RECHECK_MS));
    const resets = usageResetLabel(reading?.windows);
    const { models: _models, nativeProfile: _profile, ...brief } = accountView(account);
    const fallbacks = state.accounts.filter((other) => other.id !== account.id && other.provider === account.provider && ready(other)).length;
    return {
      ...(options.models ? accountView(account) : brief),
      ...(signedOut.has(account.id) ? { status: 'needs_login' as const } : {}),
      usage: reading?.label ?? (checking ? 'checking…' : 'not reported'),
      ...(resets ? { resets } : {}),
      canTakeTurn: ready(account),
      fallbacks,
      // An account kept from a harness the catalog has since retired (Crush)
      // can run nothing. Its stored status is the user's, so it stays; this
      // says what it is worth.
      ...(localHarnessForProvider(account.provider) ? {} : {
        supported: false, note: `${account.provider} is no longer a supported tool; remove this account with \`clikcode accounts remove ${account.id}\``,
      }),
    };
  }));
  emitResult({ accounts, onLimit: ACCOUNT_LIMIT_NOTE });
}

/** Lists the normalized local account surfaces without probing provider credentials. */
export async function aiAccountProviders(): Promise<void> {
  emitResult({ harnesses: builtInHarnesses() });
}

/** How `doctor` describes a harness's install: the route choosing it takes,
 * and the same install as a command to run by hand. */
function installSummary(harness: Parameters<typeof harnessInstallRoute>[0]): Record<string, unknown> {
  const route = harnessInstallRoute(harness);
  if (route.kind === 'none') return { kind: 'none', automatic: false, note: route.reason };
  return {
    kind: route.kind, automatic: true,
    ...(route.kind === 'npm' ? { package: route.package } : route.kind === 'script' ? { url: route.step.url } : { package: route.step.package }),
    command: manualInstallCommand(route),
  };
}

/** The version out of whatever a `--version` run printed: the first line that
 * holds one, not the first line (OpenHands opens with a deprecation warning). */
export function versionFromOutput(text: string): string | undefined {
  return text.split(/\r?\n/).map((line) => line.trim()).find((line) => /\bv?\d+\.\d+(?:\.\d+)?/.test(line) && !/deprecat|warning/i.test(line));
}

/** Read-only compatibility report for every catalog entry. */
export async function aiDoctor(): Promise<void> {
  // One write for the whole sweep: every harness inspected here contributes a
  // version memo, and flushing per harness would be 24 writes for one answer.
  const flush = async (): Promise<void> => { await saveVersionMemo().catch(quiet('commands/account')); };
  const harnesses = await Promise.all(builtInHarnesses().map(async (harness) => {
    const inspection = await inspectNativeHarness(harness);
    // The probe reports the first line of output; where that is noise rather
    // than a version, read the version from the output itself.
    if (inspection.installed && inspection.version && !/\d+\.\d+/.test(inspection.version)) {
      const found = versionFromOutput(await vendorCommandText({ gate: { inert: 'version' }, binary: harness.binary, argv: harness.versionArgv ?? ['--version'], environment: {}, deadlineMs: INERT_DEADLINE_MS }).catch(fallback('commands/account', '')));
      if (found) inspection.version = found;
    }
    return {
      command: harness.command,
      displayName: harness.displayName,
      provider: harness.provider,
      binary: harness.binary,
      integration: harnessIntegrationLevel(harness),
      install: installSummary(harness),
      ...inspection,
      capabilities: {
        centralizedTurns: Boolean(harness.turn),
        scriptedLogin: Boolean(harness.loginArgv?.length),
        interactiveAuthHandoff: harness.loginArgv !== undefined && harness.loginArgv.length === 0,
        accountAdd: harness.localAuth.includes('api-key') || harness.loginArgv !== undefined,
        accountStatus: Boolean(harness.statusArgv) || hasAuthEvidence(harness),
        logout: harnessCanLogout(harness),
        isolatedProfiles: Boolean(harness.profileEnv),
        modelSelection: harnessSupportsModelSelection(harness),
        workspaceSelection: Boolean(harness.workspaceArgvPrefix),
        effortSelection: harnessSupportsEffort(harness),
        permissionModeSelection: (harness.permissionModes?.length ?? 0) > 0,
        permissionModes: harness.permissionModes ?? [],
        exactResume: Boolean(harness.session?.resumeIdPrefix),
        preallocatedSessionIdentity: Boolean(harness.session?.createIdPrefix || harness.session?.createSessionArgv),
        sessionDiscovery: Boolean(harness.session?.discoverArgv || FS_SESSION_DISCOVERY[harness.command]),
        transcriptImport: Boolean(nativeTranscriptReader(harness)),
      },
    };
  }));
  await flush();
  emitResult({ adapterVersion: harnessAdapterVersion(), harnesses, localModelCatalog: { diagnostics: (await import('../local-models/catalog-source.js')).catalogDiagnostics() } });
}

/** A sign-in turned out to be `existing`'s own: put its credential where
 * that account runs. An account with vendor chats keeps its profile (they
 * live there) and is given the credential; any other moves to the profile
 * the sign-in was made in. Before this, an account with chats kept its
 * signed-out profile, was marked ready anyway, and the fresh credential was
 * deleted with the profile it was made in -- so it needed a login again at
 * its next check. Returns the profile the account left, when it left one. */
async function settleReauthenticatedProfile(
  harness: AiLocalHarnessDefinition, existing: AiHarnessAccount, fresh: AiHarnessAccount['nativeProfile'], state: HarnessState,
): Promise<string | undefined> {
  if (!fresh || existing.nativeProfile?.path === fresh.path) return undefined;
  const keepsChats = existing.nativeProfile && state.sessions.some((session) => session.accountId === existing.id && session.nativeSessionId);
  if (keepsChats && await adoptAuthFiles(harness,
    { root: fresh.path, environment: profileEnvironment(harness, { nativeProfile: fresh }) },
    { root: existing.nativeProfile!.path, environment: profileEnvironment(harness, existing) })) return undefined;
  // No chats to keep, or a vendor whose credential ClikCode cannot carry: a
  // working account in the new profile. One with chats keeps the old
  // directory on disk, unreferenced, rather than losing them.
  const left = keepsChats ? undefined : existing.nativeProfile?.path;
  existing.nativeProfile = fresh;
  return left;
}

/** `existing` is the account a sign-in made in `fresh` turned out to be: it is signed in now, with that credential where it runs
 * (settleReauthenticatedProfile; a profile it gave up goes to `touched`), and what it knew through its old credential is read again. */
async function takeSignIn(
  harness: AiLocalHarnessDefinition, existing: AiHarnessAccount, fresh: AiHarnessAccount['nativeProfile'], state: HarnessState, touched?: Set<string>,
): Promise<void> {
  existing.status = 'ready';
  existing.signedInAt = new Date().toISOString();
  delete existing.neverSignedIn;
  existing.verification = undefined;
  const left = await settleReauthenticatedProfile(harness, existing, fresh, state);
  if (left) touched?.add(left);
  forgetOldCredential(existing);
}

/** `from` is the same sign-in as `into`: its record goes, and its chats and usage follow `into`. The folder of a profile that keeps
 * chats stays on disk -- credentials moving never deletes history. */
function foldAccountInto(state: HarnessState, from: AiHarnessAccount, into: AiHarnessAccount): void {
  state.accounts = state.accounts.filter((item) => item.id !== from.id);
  for (const session of state.sessions) if (session.accountId === from.id) session.accountId = into.id;
  // A stored call is never changed in place (session/state/invocations.ts): the moved ones are replaced.
  state.invocations = state.invocations.map((invocation) => (invocation.accountId === from.id ? { ...invocation, accountId: into.id } : invocation));
}

/**
 * After ANY successful native-CLI login -- not just the explicit "add
 * another account" flow -- checks whether the account's real identity, as
 * the vendor CLI just wrote it, differs from what's on record, and merges
 * or renames accordingly. This exists because a plain provider selection
 * that silently re-triggers its own login (aiHarnessSelect, or the
 * reactive retry-on-auth-failure path) used to only rename an account if
 * its label still looked like the generic "X default" placeholder --
 * missing entirely the case this fixes: re-authenticating as a genuinely
 * DIFFERENT real account, where the label was already a real (just wrong,
 * now-stale) email rather than a placeholder. One real login, one real
 * identity check, everywhere a login can happen -- not two different
 * strengths of the same check depending on which command triggered it.
 */
export async function syncAccountIdentityAfterLogin(
  harness: AiLocalHarnessDefinition, account: AiHarnessAccount, state: HarnessState,
): Promise<AiHarnessAccount> {
  // Called right after loginNativeHarness resolved without throwing, so the
  // login itself is known-good regardless of what identity check follows --
  // always mark ready and persist, so a caller never has to separately
  // remember to do either around this call.
  account.status = 'ready';
  account.signedInAt = new Date().toISOString();
  delete account.neverSignedIn;
  const captureCredential = vendorCredentialCapture(harness);
  if (captureCredential && account.nativeProfile?.path) {
    if (!await captureCredential(account.nativeProfile.path)) {
      throw new Error(`${harness.displayName} login completed, but ClikCode could not save its API key into this account’s isolated profile. The account was not updated.`);
    }
  }
  const derived = await deriveAccountLabel(harness, account.nativeProfile?.path);
  if (!derived) {
    await writeState(state);
    return account;
  }
  return mergeSignedInIdentity(harness, account, state, derived);
}

/**
 * The ONE place a sign-in's identity is settled, whichever sign-in it was (a new account's, a re-sign-in's): `account` signed in as
 * `derived` (the vendor's own identity). Another account of that identity takes it -- its credential moved to where it runs, every
 * other copy of the identity folded in, `account`'s record folded into it -- and is returned; else `account` is named for it.
 * `fold: false` (a pasted key, a credential of its own) only names it. `touched`: a profile an account gave up goes there, to be
 * removed once nothing uses it (aiAccountSignIn).
 */
async function mergeSignedInIdentity(
  harness: AiLocalHarnessDefinition, account: AiHarnessAccount, state: HarnessState, derived: string,
  options: { fold?: boolean; touched?: Set<string> } = {},
): Promise<AiHarnessAccount> {
  // The accounts as they are stored now: another sign-in (the other window, the phone bridge) may have stored this very
  // identity while this one waited on its browser, and matching against the list read when it began stored it a second time.
  for (const stored of (await loadIndex().catch(quiet('commands/account')))?.accounts ?? []) adoptStoredAccount(state, stored);
  const existingMatch = options.fold === false ? undefined : await matchingVendorAccount(state.accounts, harness, derived, account.id);
  if (existingMatch) {
    // One email, one stored account: any other record of this identity (made before this check could see it) is folded in too,
    // before the label is chosen -- a copy still stored would hold the name and push this one to "email (2)".
    for (;;) {
      const copy = await matchingVendorAccount(state.accounts.filter((item) => item.id !== existingMatch.id), harness, derived, account.id);
      if (!copy) break;
      foldAccountInto(state, copy, existingMatch);
    }
    existingMatch.label = nameAccount(state.accounts.filter((item) => item.id !== account.id), harness, derived, existingMatch.id);
    await takeSignIn(harness, existingMatch, account.nativeProfile, state, options.touched);
    foldAccountInto(state, account, existingMatch);
    await writeState(state);
    // Old vendor profiles can hold native conversation history. A sign-in
    // merge must never delete that history just because credentials moved.
    return existingMatch;
  }
  account.label = nameAccount(state.accounts, harness, derived, account.id);
  await writeState(state);
  return account;
}

export async function aiAccountLogin(harnessCommandName: string, label?: string): Promise<string> {
  return (await aiAccountSignIn(harnessCommandName, label)).label;
}

/** The one sign-in behind `accounts login`, returning the account it signed
 * in (its id too: a caller that tracks accounts by id, the accounts service,
 * needs the one this login landed on -- a new account, or an existing one
 * the vendor's identity matched). */
export async function aiAccountSignIn(harnessCommandName: string, label?: string): Promise<{ id: string; label: string }> {
  // A sign-in creates its profile before the vendor runs. One that fails, is
  // cancelled, or resolves to an account that keeps its own profile would
  // otherwise leave that directory behind for good, as would the profile an
  // account gives up for a new one.
  const touched = new Set<string>();
  try {
    const account = await signInAccount(harnessCommandName, label, touched);
    return { id: account.id, label: account.label };
  } finally {
    if (touched.size) {
      const { accounts } = await readState({ transcripts: [] });
      // Housekeeping after the sign-in is decided: a directory that will not
      // go must not turn a signed-in account into a failed command.
      for (const path of touched) await purgeAccountProfile({ nativeProfile: { env: '', path } }, accounts).catch(quiet('commands/account'));
    }
  }
}

/** What an account knew through the credential it just replaced: the models that key listed (OpenCode's expired one listed a
 * `beam-free` the new key does not, and a chat started on it) and a quota mark of that key. Read again from the new one. */
function forgetOldCredential(account: AiHarnessAccount): void {
  account.models = [];
  clearQuotaMark(account);
}

async function signInAccount(harnessCommandName: string, label: string | undefined, touched: Set<string>): Promise<AiHarnessAccount> {
  const harness = localHarnessForCommand(harnessCommandName);
  if (!harness) throw new Error(`unknown local harness: ${harnessCommandName}`);
  const state = await readState({ transcripts: [] });
  const explicit = label?.trim();
  const accountLabel = explicit || nameAccount(state.accounts, harness);
  if (!accountLabel) throw new Error('account label cannot be empty');
  // Resolve the signed-in identity before choosing a label. An existing
  // label may belong to this same identity, even when the caller supplied it.
  // A harness with no profileEnv can only ever have one real vendor-cli
  // identity ClikCode can track (there's no isolated directory to give a
  // second one its own credentials) -- but the useful thing to do about
  // that is reauthenticate the one that's already there, not dead-end.
  // This used to just throw here unconditionally, which is exactly what
  // "Antigravity CLI does not publish an isolated configuration-root
  // contract" was: the harness's one slot was already claimed by an
  // account that had never actually been through a real login (created by
  // aiHarnessSelect's own auto-creation, which -- before a companion fix --
  // had no way to know a statusArgv-less harness like this one wasn't
  // really authenticated yet), leaving no path back to authenticate it at
  // all. Re-running login against the same unisolated default profile and
  // updating that existing account in place is the correct "add an
  // account" outcome for this shape of harness.
  const singleSlotExisting = !harness.profileEnv
    ? state.accounts.find((account) => account.provider === harness.provider && account.authKind === 'vendor-cli')
    : undefined;
  if (singleSlotExisting) {
    await loginNativeHarness(harness, {});
    const signedIn = await syncAccountIdentityAfterLogin(harness, singleSlotExisting, state);
    emitHarnessOutput({ status: 'connected', harness: harness.command, account: signedIn.label, credentialBoundary: 'local-only' });
    return signedIn;
  }
  const accountId = randomUUID();
  const profilePath = harness.profileEnv
    ? join(stateDirectory(), 'profiles', harness.command, accountId)
    : undefined;
  if (profilePath) {
    touched.add(profilePath);
    await mkdir(profilePath, { recursive: true, mode: 0o700 });
  }
  // Antigravity CLI's own default auth checks the OS-level keyring first --
  // confirmed live it's tied to the login *session* (via D-Bus), not to
  // $HOME, so every isolated profile above silently resolves to the same
  // one shared identity regardless of path. The Application Default
  // Credentials route (via gcloud) was tried and reverted: it genuinely
  // worked, but required installing the Google Cloud SDK and, worse, a
  // real Google Cloud project with billing enabled -- confirmed live by
  // running the actual chain to completion and hitting exactly that wall.
  // The simpler fix, also confirmed live: agy's own auth chain is
  // "keyring lookup, then its own native browser-based sign-in" -- making
  // the keyring genuinely unreachable for just this child process (not
  // the user's real desktop session; these are env vars on one spawned
  // process, nothing global) makes it fall through to that native flow on
  // its own, no gcloud, no project, no billing, ever. Confirmed live: with
  // both vars set, agy printed its own real OAuth URL under its own
  // dedicated client id -- not gcloud's -- instead of silently succeeding
  // via the shared keyring.
  // The catalog declares these (profileExtraEnv); Antigravity is the case.
  const extraEnv = profilePath ? profileExtraEnvironment(harness, profilePath) : undefined;
  const nativeProfile = profilePath && harness.profileEnv
    ? { env: harness.profileEnv, path: profilePath, ...(extraEnv ? { extraEnv } : {}) }
    : undefined;
  const captureCredential = vendorCredentialCapture(harness);
  if (captureCredential && profilePath && harness.profileEnv) {
    for (const previous of state.accounts.filter((account) => account.provider === harness.provider && !account.nativeProfile)) {
      const previousPath = join(stateDirectory(), 'profiles', harness.command, previous.id);
      touched.add(previousPath);
      await mkdir(previousPath, { recursive: true, mode: 0o700 });
      if (await captureCredential(previousPath)) previous.nativeProfile = { env: harness.profileEnv, path: previousPath };
    }
    await writeState(state);
  }
  await loginNativeHarness(harness, profileEnvironment(harness, { nativeProfile }));
  if (captureCredential && profilePath && !await captureCredential(profilePath)) {
    throw new Error(`${harness.displayName} login completed, but ClikCode could not save its API key into this account’s isolated profile. The account was not added.`);
  }
  // A vendor that keeps its sign-in in a file, and left none (and no key was
  // pasted instead): its login ended without signing in. Junie, stopped by a
  // question nobody answered, simply exited -- and each try was added as a
  // ready "Junie CLI", "Junie CLI 2", ... that could run nothing.
  if (profilePath && harness.authFiles?.length && !captureCredential && !Object.keys(readProfileKey(profilePath)).length
    && !await authFilePresent(harness, profileEnvironment(harness, { nativeProfile }))) {
    throw new Error(`${harness.displayName}'s sign-in ended without signing in, so no account was added. Run it again and finish the sign-in.`);
  }
  // The vendor's identity decides the account even when the caller supplied
  // a label. Skipping this for explicit labels created duplicate sign-ins of
  // one email under different names.
  const derived = await deriveAccountLabel(harness, profilePath);
  // A pasted key is a credential of its own: never folded into a sign-in
  // of the same email.
  const keyed = Object.keys(readProfileKey(profilePath)).length > 0;
  const created: AiHarnessAccount = { id: accountId, provider: harness.provider, label: accountLabel, authKind: 'vendor-cli', models: [], status: 'ready', signedInAt: new Date().toISOString(), credentialRef: `native:${harness.binary}`, ...(nativeProfile ? { nativeProfile } : {}) };
  if (derived) {
    // The identity decides which account this is (mergeSignedInIdentity, as for every sign-in).
    state.accounts.push(created);
    const signedIn = await mergeSignedInIdentity(harness, created, state, derived, { fold: !keyed, touched });
    emitHarnessOutput({ status: 'connected', harness: harness.command, account: signedIn.label, credentialBoundary: 'local-only' });
    return signedIn;
  }
  // A sign-in that reveals no identity (a key with no email behind it: OpenCode's own) re-authenticates the account it is for: the
  // one the user named, or the provider's only account when that one needs a sign-in. A new key for an expired one became a second
  // "OpenCode 2" beside it, the dead one kept.
  const same = state.accounts.filter((account) => account.provider === harness.provider && account.authKind === 'vendor-cli');
  const named = explicit ? same.find((account) => account.label.toLowerCase() === explicit.toLowerCase()) : undefined;
  const onlyOne = !explicit && same.length === 1 && (same[0]!.status === 'needs_login' || same[0]!.verification) ? same[0] : undefined;
  const again = named ?? onlyOne;
  if (again) {
    await takeSignIn(harness, again, nativeProfile, state, touched);
    await writeState(state);
    emitHarnessOutput({ status: 'connected', harness: harness.command, account: again.label, credentialBoundary: 'local-only' });
    return again;
  }
  created.label = nameAccount(state.accounts, harness, accountLabel);
  state.accounts.push(created);
  await writeState(state);
  emitHarnessOutput({ status: 'connected', harness: harness.command, account: created.label, credentialBoundary: 'local-only' });
  return created;
}

/** Runs `work` -- a vendor's sign-in -- on the prompter's own sign-in
 * screen: the CLI's band, the VS Code panel's card. Every vendor, the same
 * way (login/vendor-sign-in.ts). Without one (a shell, a worker) the
 * sign-in falls back to plain stdin/stdout. One line in the conversation,
 * written when it failed, says why; a sign-in that worked or was cancelled says nothing. */
export async function withSignIn<T>(prompter: Pick<HarnessPrompter, 'signInScreen' | 'activity'> | undefined, name: string, work: () => Promise<T>): Promise<T> {
  const screen = prompter?.signInScreen?.(name);
  if (!screen) return work();
  try {
    const result = await withSignInScreen(screen, work);
    screen.stop();
    return result;
  } catch (error) {
    screen.stop();
    // Cancelled (Esc, Ctrl+C) is an outcome, said plainly; a failure says
    // why. Either way this is the one line about it: the error goes on
    // marked as said (signInOutcomeSaid).
    const cancelled = screen.signal.aborted || error instanceof SignInCancelled;
    if (!cancelled) prompter?.activity?.(`${chalk.yellow(`sign-in to ${name} did not finish`)}${error instanceof Error && error.message ? chalk.dim(` · ${error.message.split('\n')[0]}`) : ''}`);
    throw Object.assign(error instanceof Error ? error : new Error(String(error)), {
      [SIGN_IN_SAID]: cancelled ? 'cancelled' : 'failed',
      ...(cancelled ? { [SIGN_IN_CANCELLED_LINE]: `Sign-in to ${name} cancelled` } : {}),
    });
  }
}

const SIGN_IN_SAID = Symbol('sign-in outcome said');
const SIGN_IN_CANCELLED_LINE = Symbol('sign-in cancelled line');

/** The plain line a sign-in the user cancelled is said with ("Sign-in to
 * Grok Build cancelled"), for a surface that reports the error itself (the
 * editor bridge): an outcome, never a red failure. */
export function signInCancelledLine(error: unknown): string | undefined {
  for (let at = error, depth = 0; at && depth < 5; at = (at as { cause?: unknown }).cause, depth += 1) {
    const line = (at as { [SIGN_IN_CANCELLED_LINE]?: string })[SIGN_IN_CANCELLED_LINE];
    if (line) return line;
  }
  return undefined;
}

/** A sign-in that ended without signing in, whose line withSignIn already
 * wrote: `cancelled` or `failed`, else undefined (any other error). */
export function signInOutcomeSaid(error: unknown): 'cancelled' | 'failed' | undefined {
  return (error as { [SIGN_IN_SAID]?: 'cancelled' | 'failed' } | null)?.[SIGN_IN_SAID];
}

function nativeAccountContext(state: HarnessState, labelOrId: string): { account: AiHarnessAccount; harness: AiLocalHarnessDefinition; environment: Record<string, string> } {
  const account = state.accounts.find((item) => item.id === labelOrId || item.label.toLowerCase() === labelOrId.toLowerCase());
  if (!account) throw new Error(`No account named "${labelOrId}"`);
  if (account.authKind !== 'vendor-cli') throw new Error(`account "${account.label}" is not owned by a vendor CLI`);
  const harness = localHarnessForProvider(account.provider);
  if (!harness) throw new Error(`no native harness is registered for provider ${account.provider}`);
  const environment = profileEnvironment(harness, account);
  return { account, harness, environment };
}

export async function aiAccountStatus(labelOrId: string): Promise<void> {
  const { account, nativeStatus, usage } = await checkAccountStatus(labelOrId);
  emitResult({ account: { ...accountView(account), usage }, nativeStatus, credentialBoundary: 'local-only' });
}

/** The explicit check of one account behind `accounts status`: what is on
 * disk, then the vendor's own status command, the registry brought in step
 * with the answer, and its usage asked now. */
export async function checkAccountStatus(labelOrId: string): Promise<{ account: AiHarnessAccount; nativeStatus: string; usage: Awaited<ReturnType<typeof accountUsageLabel>> }> {
  const state = await readState({ transcripts: [] });
  const { account, harness, environment } = nativeAccountContext(state, labelOrId);
  if (!harness.statusArgv && !hasAuthEvidence(harness)) throw new Error(`${harness.displayName} does not publish a non-destructive account-status command`);
  // What is on disk decides first. The vendor's own status command is asked
  // only where a credential is there to describe (who, which plan) -- run on
  // a profile with none, a status command can start a sign-in (Cursor's
  // `status`), and a sign-in is only ever the user adding an account.
  let nativeStatus: string;
  if (hasAuthEvidence(harness) && !await authEvidencePresent(harness, environment)) {
    nativeStatus = 'not signed in';
  } else if (harness.statusArgv) {
    try {
      nativeStatus = (await vendorCommandText({ gate: harness, argv: harness.statusArgv, environment, deadlineMs: PROBE_DEADLINE_MS })).trim();
    } catch (error) {
      // Codex (and similar) exit non-zero when signed out and put the reason
      // on stderr; that text is the status answer.
      nativeStatus = (error instanceof Error ? error.message : String(error)).trim();
    }
  } else {
    nativeStatus = 'signed in';
  }
  // Keep the account registry in step with the explicit check. Before this,
  // `accounts status` showed the vendor's current answer but left `ready` /
  // `needs_login` untouched, so a CLI could report a valid login while
  // ClikCode continued to reject the account (or prompt again).
  const signedIn = nativeStatusSignedIn(nativeStatus);
  if (signedIn !== undefined) {
    account.status = signedIn ? 'ready' : 'needs_login';
    if (signedIn) {
      account.signedInAt ??= new Date().toISOString();
      delete account.neverSignedIn;
      // Cursor (and similar) status JSON names the signed-in email. Without
      // this, a re-used account slot can keep showing the previous label while
      // usage and status come from someone else.
      const email = statusEmail(nativeStatus);
      if (email) account.label = nameAccount(state.accounts, harness, email, account.id);
    } else {
      delete account.signedInAt;
      delete account.neverSignedIn;
    }
    await writeState(state);
  }
  // An explicit check of one account: ask the harness now.
  const usage = await accountUsageLabel(account, state, { network: true });
  return { account, nativeStatus, usage };
}

/** Interpret only explicit authentication signals; arbitrary successful
 * output (for example, an account's usage report) must remain indeterminate. */
export function nativeStatusSignedIn(nativeStatus: string): boolean | undefined {
  try {
    const parsed = JSON.parse(nativeStatus) as {
      loggedIn?: unknown; logged_in?: unknown; isAuthenticated?: unknown; planName?: unknown; amountRemaining?: unknown;
    };
    if (parsed.loggedIn === true || parsed.logged_in === true || parsed.isAuthenticated === true) return true;
    if (parsed.loggedIn === false || parsed.logged_in === false || parsed.isAuthenticated === false) return false;
    // Auggie's `account status --json` is a credit report with no loggedIn
    // field; receiving it at all means the account answered while signed in.
    if (typeof parsed.planName === 'string' || 'amountRemaining' in parsed) return true;
  } catch { /* fail-open-ok: non-JSON output is checked by the explicit text rules below */ }
  const normalized = nativeStatus.toLowerCase();
  if (/\b(not(?: currently)? logged in|not signed in|signed out|logged out|unauthenticated|login required)\b/.test(normalized)) return false;
  if (/\b(logged in|signed in|authenticated)\b/.test(normalized)) return true;
  return undefined;
}

/** Email from a vendor status JSON body (`userInfo.email`), when present. */
export function statusEmail(nativeStatus: string): string | undefined {
  try {
    const parsed = JSON.parse(nativeStatus) as { userInfo?: { email?: unknown }; email?: unknown };
    const email = parsed.userInfo?.email ?? parsed.email;
    return typeof email === 'string' && email.includes('@') ? email.trim() : undefined;
  } catch {
    return undefined; // fail-open-ok: human-readable status has no structured email
  }
}

export async function aiAccountLogout(labelOrId: string): Promise<void> {
  const account = await signOutAccount(labelOrId);
  emitResult({ account: accountView(account), loggedOut: true, credentialBoundary: 'local-only' });
}

/** The one sign-out: the vendor's own logout in the account's profile, then
 * the account marked as needing a login. Clearing signedInAt retires any
 * live vendor child still holding the old credentials. */
export async function signOutAccount(labelOrId: string): Promise<AiHarnessAccount> {
  const state = await readState({ transcripts: [] });
  const { account, harness, environment } = nativeAccountContext(state, labelOrId);
  if (!harnessCanLogout(harness)) throw new Error(`${harness.displayName} has no way to sign out from outside its own session.`);
  await logoutNativeHarness(harness, environment);
  account.status = 'needs_login';
  delete account.signedInAt;
  delete account.neverSignedIn;
  await writeState(state);
  return account;
}

/** Whether an account in this profile needs a sign-in, read from what is on
 * disk: a key in its environment or saved in its profile, the credential
 * file (or macOS Keychain item) the catalog names. The vendor is never run
 * to find out -- a status command run signed out can start the vendor's own
 * sign-in (Cursor's `status`), and this is asked when ClikCode opens. A
 * vendor that declares nothing to read is taken as signed in: there is no
 * signal, and its first turn says otherwise. */
export async function harnessNeedsLogin(harness: AiLocalHarnessDefinition, environment: Readonly<Record<string, string>>): Promise<boolean> {
  // A key pasted at sign-in, saved in the profile, is its sign-in.
  if (keyVariables(harness).some((name) => environment[name]?.trim())) return false;
  if (!hasAuthEvidence(harness)) return false;
  return !await authEvidencePresent(harness, environment);
}

function requireAuthKind(value: string): AiHarnessAuthKind {
  if (value === 'oauth' || value === 'api-key' || value === 'vendor-cli') return value;
  throw new Error('auth kind must be oauth, api-key, or vendor-cli');
}

/** Register a local account reference. Without a `label`, an API-key account
 * is named by the email behind its key where the key's vendor exposes one
 * (api-key-identity.ts), else `placeholder`, else the numbered placeholder.
 * Returns the label it got. */
export async function aiAccountAdd(options: { provider: string; label?: string; placeholder?: string; auth: string; model?: string[]; credentialRef: string }): Promise<string> {
  const provider = options.provider.trim();
  const given = options.label?.trim() ?? '';
  const credentialRef = options.credentialRef.trim();
  if (!provider || (options.label !== undefined && !given) || !credentialRef) throw new Error('provider, label, and local credential reference are required');
  const auth = requireAuthKind(options.auth);
  if (auth === 'oauth') {
    throw new Error('OAuth accounts must be created through the harness’s own sign-in flow; manual OAuth credential references are not supported.');
  }
  if (auth === 'api-key' && !/^env:[A-Z][A-Z0-9_]*$/.test(credentialRef)) {
    throw new Error('API-key accounts require an env:VARIABLE credential reference; raw provider keys are never stored');
  }
  if (auth !== 'api-key' && !/^(?:keychain|native):[^\s]+$/.test(credentialRef)) {
    throw new Error(`${auth} accounts require a keychain: or native: credential reference; raw credentials are never stored`);
  }
  const harness = localHarnessForProvider(provider);
  if (harness && !harness.localAuth.includes(auth)) throw new Error(`${harness.displayName} does not support local ${auth} accounts`);
  const state = await readState({ transcripts: [] });
  if (given && state.accounts.some((account) => account.label.toLowerCase() === given.toLowerCase())) {
    throw new Error(`An account named "${given}" already exists`);
  }
  if (state.accounts.some((account) => account.provider === provider && account.authKind === auth
    && account.credentialRef === credentialRef)) {
    throw new Error(`this ${provider} credential is already connected`);
  }
  let label = given;
  if (!label) {
    const envName = auth === 'api-key' ? credentialRef.slice('env:'.length) : undefined;
    const identity = envName ? await apiKeyAccountEmail({ provider, envName, key: process.env[envName], harness }) : undefined;
    // Labels are unique across every provider here (a label is how `accounts
    // remove` and friends find an account), so the email's " (2)" counts all.
    const everyone = state.accounts.map((account) => ({ ...account, provider }));
    const naming = { provider, displayName: harness?.displayName ?? provider };
    label = identity ? nameAccount(everyone, naming, identity)
      : options.placeholder && !everyone.some((account) => account.label.toLowerCase() === options.placeholder!.toLowerCase()) ? options.placeholder
        : nameAccount(everyone, naming);
  }
  const account: AiHarnessAccount = {
    id: randomUUID(), provider, label, authKind: auth, models: [...new Set(options.model ?? [])],
    status: 'ready', credentialRef,
  };
  state.accounts.push(account);
  await writeState(state);
  emitResult({ account: accountView(account), credentialBoundary: 'local-only' });
  return label;
}

interface AccountRemoveOptions {
  /** Run the vendor's own logout first, where the catalog declares one.
   * Defaults to true for an isolated profile (the token is about to be deleted
   * anyway; revoking it is the clean end) and false otherwise: an account on
   * the vendor's shared default profile is the user's own CLI login, and
   * removing it from ClikCode must not sign them out of that tool. */
  logout?: boolean;
}

export async function aiAccountRemove(labelOrId: string, options: AccountRemoveOptions = {}): Promise<void> {
  const state = await readState({ transcripts: [] });
  const index = state.accounts.findIndex((account) => account.id === labelOrId || account.label === labelOrId);
  if (index < 0) throw new Error(`No account named "${labelOrId}"`);
  const [removed] = state.accounts.splice(index, 1);
  const isolated = Boolean(removed.nativeProfile?.path) && 'path' in await resolvePurgeableProfile(removed.nativeProfile!.path);
  let loggedOut = false;
  if (removed.authKind === 'vendor-cli' && (options.logout ?? isolated)) {
    let harness: AiLocalHarnessDefinition | undefined;
    try { harness = localHarnessForProvider(removed.provider); } catch {
      // fail-open-ok: without the catalog there is no declared logout to run; removal itself must still succeed.
      harness = undefined;
    }
    if (harness && harnessCanLogout(harness)) {
      // Best effort: a login the vendor refuses to end (offline, expired)
      // is reported as not logged out, and removal still proceeds.
      loggedOut = await logoutNativeHarness(harness, profileEnvironment(harness, removed))
        .then(() => true, () => false); // fallback-ok: the failure is the answer: reported as not logged out
    }
  }
  state.sessions = state.sessions.map((session) => session.accountId === removed.id ? { ...session, accountId: null } : session);
  // The registry first, the directory second: a crash in between leaves an
  // orphan directory, never an account pointing at nothing.
  await writeState(state);
  // Its profile directory (its vendor credentials) goes too, only ever one
  // ClikCode created under its own profiles root.
  const purged = await purgeAccountProfile(removed, state.accounts).catch(quiet('commands/account'));
  emitHarnessOutput({ panel: 'account-removed', account: removed.label, loggedOut, ...(purged ? { profileRemoved: purged } : {}) });
}
