import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import type { Page } from 'playwright-core';
import { generatePassword } from './signup-login.js';
import { lockCredentialVault, readNamedSecret, saveLoginFields, savedLoginFields, savedLoginsForSite } from './credential-vault.js';
import { expectSignup, holdSignup, nameSignupSecret, noAccountSignUp, plusAddress, savedPasswordFor, settleSignup, sitePasswordFor, UNKNOWN_ACCOUNT } from './signup-login.js';

let stateDir = '';
afterEach(async () => { if (stateDir) { lockCredentialVault(stateDir); await rm(stateDir, { recursive: true, force: true }); stateDir = ''; } });

function formPage(state: { passwords: number }): Page {
  return {
    isClosed: () => false,
    url: () => 'https://signup.example.com/done',
    locator: (selector: string) => selector.includes(':visible')
      ? { count: async () => state.passwords }
      : { evaluateAll: async (callback: (nodes: unknown[]) => unknown) => callback([{ value: 'ada@example.com' }]) },
  } as unknown as Page;
}

it('keeps the login of a signup only after the password fields are gone, with the email the form held', async () => {
  stateDir = await mkdtemp(join(tmpdir(), 'clikcode-signup-'));
  const state = { passwords: 2 };
  const page = formPage(state);
  expectSignup(page, 'Zq9-correct-horse');
  expect(await settleSignup(stateDir, page)).toBeUndefined();
  expect(await savedLoginsForSite(stateDir, 'https://signup.example.com/')).toEqual([]);
  state.passwords = 0;
  expect(await settleSignup(stateDir, page)).toContain('Saved the new login');
  const [login] = await savedLoginsForSite(stateDir, 'https://signup.example.com/');
  expect(login?.label).toBe('ada@example.com');
  expect((await savedLoginFields(stateDir, 'https://signup.example.com/', login!.id)).password).toBe('Zq9-correct-horse');
  // Once saved it is not saved again.
  expect(await settleSignup(stateDir, page)).toBeUndefined();
});

it('makes a 24-character password with every class, differently each time', () => {
  const first = generatePassword();
  expect(first).toHaveLength(24);
  expect(first).toMatch(/[a-z]/); expect(first).toMatch(/[A-Z]/); expect(first).toMatch(/\d/); expect(first).toMatch(/[!@#$%^*_-]/);
  expect(generatePassword()).not.toBe(first);
});

it('keeps a generated password at once, then corrects the email once the form is gone', async () => {
  stateDir = await mkdtemp(join(tmpdir(), 'clikcode-signup-'));
  const state = { passwords: 2 };
  const page = formPage(state);
  await holdSignup(stateDir, page, 'Gen-4-ever-Zq9', 'me@example.com');
  const [early] = await savedLoginsForSite(stateDir, 'https://signup.example.com/');
  expect(early?.label).toBe('me@example.com');
  expect((await savedLoginFields(stateDir, 'https://signup.example.com/', early!.id)).password).toBe('Gen-4-ever-Zq9');
  state.passwords = 0;
  await settleSignup(stateDir, page);
  const all = await savedLoginsForSite(stateDir, 'https://signup.example.com/');
  expect(all).toHaveLength(1);
  expect(all[0]?.label).toBe('ada@example.com');
  expect((await savedLoginFields(stateDir, 'https://signup.example.com/', all[0]!.id)).password).toBe('Gen-4-ever-Zq9');
});

it('keeps one login when the same generated password is held again for the same form', async () => {
  stateDir = await mkdtemp(join(tmpdir(), 'clikcode-signup-'));
  const page = formPage({ passwords: 2 });
  await holdSignup(stateDir, page, 'Same-Gen-9', 'me@example.com');
  await holdSignup(stateDir, page, 'Same-Gen-9', 'me@example.com');
  expect(await savedLoginsForSite(stateDir, 'https://signup.example.com/')).toHaveLength(1);
});

it('keeps the password a signup replaces as previous_password, which a sign-in picker never shows', async () => {
  stateDir = await mkdtemp(join(tmpdir(), 'clikcode-signup-'));
  const page = formPage({ passwords: 0 });
  await saveLoginFields(stateDir, 'https://signup.example.com/', { username: 'ada@example.com', password: 'Old-one-Zq9' });
  expectSignup(page, 'New-one-Zq9');
  expect(await settleSignup(stateDir, page)).toContain('Saved the new login');
  const [login] = await savedLoginsForSite(stateDir, 'https://signup.example.com/');
  expect(await savedLoginFields(stateDir, 'https://signup.example.com/', login!.id)).toMatchObject({ password: 'New-one-Zq9', previous_password: 'Old-one-Zq9' });
  expect(login!.label).toBe('ada@example.com');
});

it('finds a generated login on every host of the same registrable domain, and on no other', async () => {
  stateDir = await mkdtemp(join(tmpdir(), 'clikcode-signup-'));
  await saveLoginFields(stateDir, 'https://www.example.com/signup', { username: 'ada@example.com', password: 'Gen-4-ever-Zq9' });
  expect(await savedLoginsForSite(stateDir, 'https://example.com/login')).toHaveLength(1);
  expect(await savedPasswordFor(stateDir, 'https://example.com/login', 'Ada@Example.com')).toBe('Gen-4-ever-Zq9');
  expect(await savedLoginsForSite(stateDir, 'https://other.example.com/')).toHaveLength(1);
  expect(await savedLoginsForSite(stateDir, 'https://example.org/')).toEqual([]);
  expect(await savedPasswordFor(stateDir, 'https://example.com/login', undefined)).toBeUndefined();
});

it('a password box on a re-entry page gets the site password, never the profile one: typed, then by email, then the only login', async () => {
  stateDir = await mkdtemp(join(tmpdir(), 'clikcode-signup-'));
  const page = (url: string) => ({ url: () => url } as unknown as Page);
  expect(await sitePasswordFor(stateDir, page('https://mapbox.example.com/verify'), 'ada@example.com')).toBeUndefined();
  await saveLoginFields(stateDir, 'https://mapbox.example.com/signup', { username: 'ada@example.com', password: 'Gen-site-Zq9' });
  expect(await sitePasswordFor(stateDir, page('https://mapbox.example.com/verify'), 'ADA@example.com')).toBe('Gen-site-Zq9');
  // The email is not known (a form filled box by box): the only login saved for the site is it.
  expect(await sitePasswordFor(stateDir, page('https://mapbox.example.com/verify'), undefined)).toBe('Gen-site-Zq9');
  // Two logins and no email to tell them apart: no guess.
  await saveLoginFields(stateDir, 'https://mapbox.example.com/signup', { username: 'bob@example.com', password: 'Other-Zq9' });
  expect(await sitePasswordFor(stateDir, page('https://mapbox.example.com/verify'), undefined)).toBeUndefined();
  // A password typed into this very form wins.
  const typed = page('https://mapbox.example.com/verify');
  expectSignup(typed, 'Typed-Zq9');
  expect(await sitePasswordFor(stateDir, typed, undefined)).toBe('Typed-Zq9');
});

it('keeps a generated password before submit even when the email is not known yet, then attaches the email', async () => {
  stateDir = await mkdtemp(join(tmpdir(), 'clikcode-signup-'));
  const state = { passwords: 2 };
  const page = formPage(state);
  await holdSignup(stateDir, page, 'Call-Rail-Zq9-pass', undefined);
  const [early] = await savedLoginsForSite(stateDir, 'https://signup.example.com/');
  expect(early?.label).toBe(UNKNOWN_ACCOUNT);
  expect((await savedLoginFields(stateDir, 'https://signup.example.com/', early!.id)).password).toBe('Call-Rail-Zq9-pass');
  // The same form later shows the email: the same entry takes it, no second entry, same password.
  await holdSignup(stateDir, page, 'Call-Rail-Zq9-pass', 'ops@example.com');
  const after = await savedLoginsForSite(stateDir, 'https://signup.example.com/');
  expect(after).toHaveLength(1);
  expect(after[0]?.label).toBe('ops@example.com');
  expect((await savedLoginFields(stateDir, 'https://signup.example.com/', after[0]!.id)).password).toBe('Call-Rail-Zq9-pass');
});

it('a signup whose email nothing recognised still leaves the password in the vault when the page closes', async () => {
  stateDir = await mkdtemp(join(tmpdir(), 'clikcode-signup-'));
  const page = { isClosed: () => true, url: () => 'https://signup.example.com/form' } as unknown as Page;
  await holdSignup(stateDir, page, 'Never-Lost-1-Zq9', undefined);
  expect(await settleSignup(stateDir, page)).toBeUndefined();
  const [kept] = await savedLoginsForSite(stateDir, 'https://signup.example.com/');
  expect((await savedLoginFields(stateDir, 'https://signup.example.com/', kept!.id)).password).toBe('Never-Lost-1-Zq9');
});

it('keeps a sign-up password under the caller\'s secret name too, current through a retry, and refuses a bad name', async () => {
  stateDir = await mkdtemp(join(tmpdir(), 'clikcode-signup-'));
  const state = { passwords: 2 };
  const page = formPage(state);
  await nameSignupSecret(stateDir, page, 'acme-1234/password');
  await holdSignup(stateDir, page, 'First-pass-Zq9x', undefined);
  expect(await readNamedSecret(stateDir, 'acme-1234/password')).toBe('First-pass-Zq9x');
  // The site refused the first password's rules: a new one is held, and the named secret follows it.
  await holdSignup(stateDir, page, 'Second-pass-Zq9y', undefined);
  expect(await readNamedSecret(stateDir, 'acme-1234/password')).toBe('Second-pass-Zq9y');
  state.passwords = 0;
  expect(await settleSignup(stateDir, page)).toContain('also saved as the secret "acme-1234/password"');
  await expect(nameSignupSecret(stateDir, page, 'no spaces allowed')).rejects.toThrow('secret_name');
});

it('names a password already held when secret_name comes after it', async () => {
  stateDir = await mkdtemp(join(tmpdir(), 'clikcode-signup-'));
  const page = formPage({ passwords: 2 });
  await holdSignup(stateDir, page, 'Held-first-Zq9z', 'ada@example.com');
  await nameSignupSecret(stateDir, page, 'late/password');
  expect(await readNamedSecret(stateDir, 'late/password')).toBe('Held-first-Zq9z');
});

function answeredPage(state: { text: string }): Page {
  return {
    isClosed: () => false,
    url: () => 'https://signup.example.com/register',
    locator: (selector: string) => selector === 'body'
      ? { innerText: async () => state.text }
      : selector.includes(':visible') ? { count: async () => 2 } : { evaluateAll: async () => undefined },
  } as unknown as Page;
}

it('reads "already exists" answers, and not the sign-up page\'s own "already registered?" link', async () => {
  const { saysAccountExists } = await import('./signup-login.js');
  for (const text of ['An account with this email already exists.', 'This email is already registered', 'The company name is already in use.', 'Email address already taken', 'That email is already associated with an account'])
    expect(saysAccountExists(text), text).toBe(true);
  for (const text of ['Already registered? Log in', 'Already have an account? Sign in', 'Create your account', 'Password must be 8 characters'])
    expect(saysAccountExists(text), text).toBe(false);
});

it('a sign-up the site answers with "already exists" puts the account\'s saved login back as it was, refused mark included', async () => {
  stateDir = await mkdtemp(join(tmpdir(), 'clikcode-signup-exists-'));
  const { setLoginRejected } = await import('./credential-vault.js');
  const { signupFoundExistingAccount } = await import('./signup-login.js');
  const id = await saveLoginFields(stateDir, 'https://signup.example.com/login', { username: 'ada@example.com', password: 'the-real-one' });
  await setLoginRejected(stateDir, 'https://signup.example.com/login', id, true);
  const state = { text: 'Create your account' };
  const page = answeredPage(state);
  await holdSignup(stateDir, page, 'made-up-password-1', 'ada@example.com');
  expect(await savedPasswordFor(stateDir, page.url(), 'ada@example.com', { rejected: true })).toBe('made-up-password-1');
  expect(await signupFoundExistingAccount(stateDir, page)).toBeUndefined();
  state.text = 'An account with this email already exists.';
  const note = await signupFoundExistingAccount(stateDir, page);
  expect(note).toContain('already exists');
  expect(note).not.toContain('the-real-one');
  const logins = await savedLoginsForSite(stateDir, page.url());
  expect(logins).toEqual([{ id, label: 'ada@example.com', rejected: true, usable: true }]);
  expect((await savedLoginFields(stateDir, page.url(), id)).password).toBe('the-real-one');
  // The form's password is no longer this page's: nothing is held, so nothing is saved or retried after.
  const { pendingSignupPassword } = await import('./signup-login.js');
  expect(pendingSignupPassword(page)).toBeUndefined();
});

it('with no login saved before, the entry the sign-up made is removed when the account already exists', async () => {
  stateDir = await mkdtemp(join(tmpdir(), 'clikcode-signup-exists-none-'));
  const { signupFoundExistingAccount } = await import('./signup-login.js');
  const state = { text: 'Sign up' };
  const page = answeredPage(state);
  await holdSignup(stateDir, page, 'made-up-password-2', 'ada@example.com');
  expect(await savedLoginsForSite(stateDir, page.url())).toHaveLength(1);
  state.text = 'This email is already registered.';
  expect(await signupFoundExistingAccount(stateDir, page)).toContain('No password is saved');
  expect(await savedLoginsForSite(stateDir, page.url())).toEqual([]);
});

it('an unattended sign-up address is a plus-address of the profile email tagged with the site, and a tagged address is kept', () => {
  expect(plusAddress('user@example.com', 'https://authn-test.adyen.com/authn/ui/login')).toBe('justin+adyen@clikdeploy.com');
  expect(plusAddress('ada@gmail.com', 'https://www.example.co.uk/signup')).toBe('ada+example@gmail.com');
  expect(plusAddress('ada+mapbox@gmail.com', 'https://adyen.com/')).toBe('ada+mapbox@gmail.com');
  expect(plusAddress('ada@example.com', 'https://127.0.0.1:8443/signup')).toBe('ada@example.com');
  expect(noAccountSignUp('https://login.acme.io/signin', 'ada@example.com')).toContain('ada+acme@example.com');
  expect(noAccountSignUp('https://login.acme.io/signin', 'ada@example.com')).toContain('acme.io');
});

it('with an agent mail domain, a sign-up address is the site and a short code at that domain, the same every time, and the plus-address is the fallback', () => {
  const a = plusAddress('user@example.com', 'https://authn-test.adyen.com/authn/ui/login', 'agents.clikdeploy.com');
  expect(a).toMatch(/^adyen-[0-9a-f]{4}@agents\.clikdeploy\.com$/);
  expect(plusAddress('user@example.com', 'https://www.adyen.com/signup', 'agents.clikdeploy.com')).toBe(a);
  expect(plusAddress('other@clikdeploy.com', 'https://www.adyen.com/signup', 'agents.clikdeploy.com')).not.toBe(a);
  expect(plusAddress('justin+x@clikdeploy.com', 'https://www.adyen.com/', 'Agents.ClikDeploy.com')).toMatch(/^adyen-[0-9a-f]{4}@agents\.clikdeploy\.com$/);
  // An address with no site name (an IP) keeps the profile email; no domain set keeps the plus-address.
  expect(plusAddress('user@example.com', 'https://127.0.0.1:8443/signup', 'agents.clikdeploy.com')).toBe('user@example.com');
  expect(plusAddress('user@example.com', 'https://www.adyen.com/')).toBe('justin+adyen@clikdeploy.com');
  expect(noAccountSignUp('https://login.acme.io/signin', 'user@example.com', 'agents.clikdeploy.com')).toContain(plusAddress('user@example.com', 'https://login.acme.io/', 'agents.clikdeploy.com'));
});
