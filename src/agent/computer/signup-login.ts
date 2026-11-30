/** A password the user typed into a signup form (through the private prompt) is the login of the
 * account that form creates. Without this it would be typed once, never seen again, and lost.
 * It is saved to the vault only after the form has gone, with the email the form held. */
import type { Page } from 'playwright-core';
import { CredentialError, removeSavedLogin, savedLoginFields, savedLoginsForSite, saveLoginFields, saveNamedSecret, setLoginRejected, UNKNOWN_ACCOUNT } from './credential-vault.js';
import { sharedState } from './shared-state.js';

/** `prior`: the account's saved login as it was before this sign-up wrote over it, so a site that says the account already exists
 * gets it back (see signupFoundExistingAccount). */
type Prior = { username: string; fields?: Record<string, string>; rejected: boolean };
type Pending = { password: string; username?: string; itemId?: string; prior?: Prior };
const pending = sharedState('signup-pending', () => new WeakMap<Page, Pending>());
const PASSWORD_FIELD = 'input[type="password"]';
const NAME_FIELD = 'input[type="email"], input[autocomplete="username"], input[autocomplete="email"]';

/** The password this page's signup form already has (a form filled one box per call needs the same value in both). */
export function pendingSignupPassword(page: Page): string | undefined { return pending.get(page)?.password; }

export function pendingSignupUsername(page: Page): string | undefined { return pending.get(page)?.username; }

export function expectSignup(page: Page, password: string): void { pending.set(page, { password }); }

/** A caller-given secret name (`fill` with secret_name, e.g. "acme/password") the sign-up's password is also kept under, so it can be
 * sent on by name (send_secret, send_login) like a captured key. Kept current: every password held for this page rewrites it. */
const named = sharedState('signup-secret-name', () => new WeakMap<Page, string>());
const SECRET_NAME = /^[a-z0-9][a-z0-9._/-]{0,63}$/i;
export async function nameSignupSecret(stateDir: string, page: Page, name: string): Promise<void> {
  const clean = name.trim();
  if (!SECRET_NAME.test(clean)) throw new CredentialError('secret_name uses letters, digits, dot, dash, underscore or slash, up to 64 characters (e.g. "acme/password").');
  named.set(page, clean);
  const held = pending.get(page)?.password;
  if (held) await keepNamed(stateDir, page, held);
}
async function keepNamed(stateDir: string, page: Page, password: string): Promise<void> {
  const name = named.get(page);
  if (name) await saveNamedSecret(stateDir, name, password, { url: new URL(page.url()).origin });
}

/** What a login is called until the form shows its email: the password is kept at once and this label says the email is not known yet.
 * Each such entry is its own (the vault never matches one placeholder to another), and takes the email once it is seen. */
export { UNKNOWN_ACCOUNT };

/** A password the tool made up (or the user typed into a signup form): kept in the vault BEFORE the form is submitted, whether or not the
 * account email is known yet. A signup that is submitted, redirected, abandoned half-way or whose email box nothing recognised never loses
 * it: a vault entry labelled UNKNOWN_ACCOUNT holds it until the email is seen (a later call here with the email, or settleSignup). */
export async function holdSignup(stateDir: string, page: Page, password: string, username: string | undefined): Promise<void> {
  const already = pending.get(page);
  // The same form, filled box by box: already kept, unless the email is known now and the entry still carries the placeholder.
  if (already?.password === password && already.itemId && (!username || already.username === username)) return;
  const label = username ?? already?.username ?? UNKNOWN_ACCOUNT;
  const held: Pending = { password, ...(username ?? already?.username ? { username: (username ?? already?.username)! } : {}) };
  // A password this replaces is kept as `previous_password`: the account may already have been made with it. Another sign-up's
  // placeholder is not this account, so its password is never taken for one.
  const old = label === UNKNOWN_ACCOUNT ? undefined : await savedPasswordFor(stateDir, page.url(), label, { rejected: true });
  if (label !== UNKNOWN_ACCOUNT) held.prior = already?.prior?.username === label ? already.prior : await priorLogin(stateDir, page.url(), label);
  held.itemId = await saveLoginFields(stateDir, page.url(), { username: label, password, ...(old && old !== password ? { previous_password: old } : {}) }, already?.password === password ? already.itemId : undefined);
  pending.set(page, held);
  await keepNamed(stateDir, page, password);
}

/** The account's saved login before a sign-up touches it: its fields and whether the site had refused it. */
async function priorLogin(stateDir: string, url: string, username: string): Promise<Prior> {
  try {
    const found = (await savedLoginsForSite(stateDir, url)).filter(login => login.label.split(' · ').some(value => value.toLowerCase() === username.toLowerCase()))
      .sort((a, b) => Number(a.rejected) - Number(b.rejected))[0];
    return found ? { username, fields: await savedLoginFields(stateDir, url, found.id), rejected: found.rejected } : { username, rejected: false };
  } catch { return { username, rejected: false }; }
}

/** A sign-up the site answered with "this account already exists" (or "the company name is already in use"). "Already registered?
 * Log in" and "Already have an account?" are every sign-up page's own links, not an answer. */
const ACCOUNT_EXISTS = /\balready (?:exists?|registered(?!\s*\?)|taken|in use|been (?:registered|taken|used)|(?:associated|linked) with (?:an|another) account)|\b(?:is|was|are) already (?:taken|in use|registered|used|associated|linked)(?!\s*\?)|\b(?:e-?mail(?: address)?|address|account|company(?: name)?)\s+(?:is\s+)?(?:already\s+)?(?:taken|in use)\b|\baccount (?:with|for) (?:this|that|the) (?:e-?mail|address)[^.]{0,30}\bexists\b/i;
export function saysAccountExists(text: string): boolean { return ACCOUNT_EXISTS.test(text.replace(/\s+/g, ' ')); }

/** Call after a step of a sign-up form: when the site says the account already exists, nothing was created, so the password made
 * for it is dropped and the account's saved login is put back as it was (its password, and its refused mark). With none saved
 * before, the entry this sign-up made is removed: the site's account has a password the vault does not know. Returns a line for
 * the agent, or undefined when the page says no such thing. */
export async function signupFoundExistingAccount(stateDir: string, page: Page): Promise<string | undefined> {
  const waiting = pending.get(page);
  if (!waiting || page.isClosed()) return undefined;
  const text = await page.locator('body').innerText({ timeout: 3_000 }).catch(() => '');
  if (!saysAccountExists(text)) return undefined;
  pending.delete(page);
  named.delete(page);
  const url = page.url();
  const prior = waiting.prior;
  const kept = prior?.fields?.password;
  if (waiting.itemId) {
    if (kept && prior) {
      await saveLoginFields(stateDir, url, { ...prior.fields, previous_password: prior.fields?.previous_password ?? kept }, waiting.itemId);
      if (prior.rejected) await setLoginRejected(stateDir, url, waiting.itemId, true);
    } else await removeSavedLogin(stateDir, waiting.itemId);
  }
  const who = prior?.username ?? waiting.username;
  return `The site says this account already exists${who ? ` (${who})` : ''}, so no new account was made and the password made for it was dropped. ${kept
    ? `The saved login for it is kept as it was${prior?.rejected ? ' (the site refused it before)' : ''}. Go to the sign-in page and use the login action: it signs in with the saved login and resets a refused password through the mailbox.`
    : 'No password is saved for that account. Go to the sign-in page and use the login action; with no saved login it stops as login-refused.'}`;
}

/** The password saved for this site and account (`email`), if any. A login the site refused is only returned when asked for. */
export async function savedPasswordFor(stateDir: string, url: string, username: string | undefined, options: { rejected?: boolean } = {}): Promise<string | undefined> {
  if (!username) return undefined;
  try {
    // A login the site took comes before one it refused (an older vault can still hold two entries for one account).
    const found = (await savedLoginsForSite(stateDir, url)).filter(login => login.label.split(' · ').some(value => value.toLowerCase() === username.toLowerCase()))
      .sort((a, b) => Number(a.rejected) - Number(b.rejected))[0];
    return found && (options.rejected || !found.rejected) ? (await savedLoginFields(stateDir, url, found.id)).password : undefined;
  } catch { return undefined; }
}

/** The password this site's account uses, for a password box that is not a sign-up: the one typed into this page's form, else the
 * one saved for this site and `email`, else the only usable login saved for the site. Undefined when the vault holds none, and only
 * then may a caller fall back to the profile's own password. */
export async function sitePasswordFor(stateDir: string, page: Page, email: string | undefined): Promise<string | undefined> {
  const typed = pendingSignupPassword(page);
  if (typed) return typed;
  const byEmail = await savedPasswordFor(stateDir, page.url(), email);
  if (byEmail) return byEmail;
  try {
    const usable = (await savedLoginsForSite(stateDir, page.url())).filter(login => !login.rejected);
    return usable.length === 1 ? (await savedLoginFields(stateDir, page.url(), usable[0]!.id)).password : undefined;
  } catch { return undefined; }
}

/** Call after each step: remembers the email the form holds, and saves the login once the password fields are gone. */
export async function settleSignup(stateDir: string, page: Page): Promise<string | undefined> {
  const waiting = pending.get(page);
  if (!waiting || page.isClosed()) return undefined;
  try {
    const username = (await page.locator(NAME_FIELD).evaluateAll(nodes => nodes.map(node => (node as unknown as { value?: string }).value ?? '').find(value => value.includes('@')))) as string | undefined;
    if (username) waiting.username = username;
    if (await page.locator(`${PASSWORD_FIELD}:visible`).count()) return undefined;
    pending.delete(page);
    if (!waiting.username) return undefined;
    // A password this replaces is kept as `previous_password`: the account may already have been made with it.
    const old = await savedPasswordFor(stateDir, page.url(), waiting.username, { rejected: true });
    await saveLoginFields(stateDir, page.url(), { username: waiting.username, password: waiting.password, ...(old && old !== waiting.password ? { previous_password: old } : {}) }, waiting.itemId);
    await keepNamed(stateDir, page, waiting.password);
    const name = named.get(page);
    named.delete(page);
    return `Saved the new login for ${new URL(page.url()).hostname} (${waiting.username}) in ClikCode Secrets Manager${name ? `; the password is also saved as the secret "${name}"` : ''}.`;
  } catch { return undefined; } // The page is navigating; the next step looks again.
}

export { generatePassword } from './password-policy.js';
