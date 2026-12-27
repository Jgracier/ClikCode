import { beforeEach, describe, expect, it, vi } from 'vitest';

const { runCli, cookiesWithValues, sendToDestinations, destinationProblem, connectionState, followPopup } = vi.hoisted(() => ({
  runCli: vi.fn(), cookiesWithValues: vi.fn(), sendToDestinations: vi.fn(), destinationProblem: vi.fn(), connectionState: vi.fn(), followPopup: vi.fn(),
}));
vi.mock('../../agent/computer/run-cli.js', () => ({ runCli }));
vi.mock('../../agent/computer/page-environment.js', () => ({ cookiesWithValues }));
vi.mock('../../agent/computer/secret-destinations.js', () => ({ sendToDestinations, destinationProblem }));
vi.mock('./connection-state.js', () => ({ connectionState }));
vi.mock('../../agent/computer/google-popup.js', () => ({ followPopup }));

import type { Page } from 'playwright-core';
import { handBrowserSession } from './browser-session.js';

const SPEC = { spec: { auth: { session: { browser: true, signIn: 'google', loginUrl: 'https://app.acme.test/login', answer: { cookies: ['sid'] } } }, http: { baseUrl: 'https://api.acme.test' } } };
const SID = { name: 'sid', value: 's3cr3t-session', domain: 'api.acme.test', path: '/', expires: -1 };

/** A page with one "Continue with Google" button; pressing it is what signs the browser in. */
function fakePage(options: { button?: boolean } = {}) {
  const clicked: string[] = [];
  let signedIn = false;
  const locator = {
    or: () => locator,
    first: () => locator,
    isVisible: async () => options.button !== false,
    click: async () => { clicked.push('google'); signedIn = true; },
  };
  const page = {
    url: () => 'https://app.acme.test/login',
    goto: vi.fn(async () => null),
    getByRole: () => locator,
    context: () => ({ waitForEvent: () => new Promise(() => undefined) }),
    waitForURL: async () => undefined,
  } as unknown as Page;
  return { page, clicked, signedIn: () => signedIn };
}

beforeEach(() => {
  vi.clearAllMocks();
  runCli.mockResolvedValue({ text: JSON.stringify(SPEC) });
  destinationProblem.mockResolvedValue(undefined);
  followPopup.mockImplementation(async (page: Page) => ({ page, note: 'A Google sign-in popup opened and was completed (chose the account).' }));
});

describe('a Google browser sign-in handed over', () => {
  it('presses Sign in with Google when no session is held, waits for the cookie, and sends it to send_to, not to the person', async () => {
    const fake = fakePage();
    cookiesWithValues.mockImplementation(async () => fake.signedIn() ? [SID] : []);
    sendToDestinations.mockResolvedValue([{ label: 'clikdeploy-test-connection-session (acme)', ok: true, message: 'connected' }]);
    const sendTo = [{ to: 'clikdeploy-test-connection-session', with: { integration: 'acme' } }];
    const handed = await handBrowserSession(fake.page, 'acme', { signIn: 'google', sendTo, stateDir: '/tmp/state', waitMs: 3_000 });
    expect(fake.clicked).toEqual(['google']);
    expect(handed.ok).toBe(true);
    expect(handed.message).toContain('SENT - clikdeploy-test-connection-session');
    expect(handed.message).not.toContain('s3cr3t-session');
    expect(sendToDestinations).toHaveBeenCalledWith('/tmp/state', sendTo, JSON.stringify([SID]), undefined);
    // The person's own connect_connector is never run when the session has a destination.
    expect(runCli.mock.calls.some(([, args]) => (args as string[]).includes('connect_connector'))).toBe(false);
  });

  it('does not press anything when the session is already held', async () => {
    const fake = fakePage();
    cookiesWithValues.mockResolvedValue([SID]);
    sendToDestinations.mockResolvedValue([{ label: 'd', ok: true, message: 'ok' }]);
    const handed = await handBrowserSession(fake.page, 'acme', { signIn: 'google', sendTo: [{ to: 'd' }], stateDir: '/tmp/state' });
    expect(handed.ok).toBe(true);
    expect(fake.clicked).toEqual([]);
  });

  it('says why and sends nothing when the page has no Google button', async () => {
    const fake = fakePage({ button: false });
    cookiesWithValues.mockResolvedValue([]);
    const handed = await handBrowserSession(fake.page, 'acme', { signIn: 'google', sendTo: [{ to: 'd' }], stateDir: '/tmp/state' });
    expect(handed.ok).toBe(false);
    expect(handed.message).toContain('shows no Sign in with Google button');
    expect(sendToDestinations).not.toHaveBeenCalled();
  });

  it('stops at what Google asks for (a password) instead of waiting', async () => {
    const fake = fakePage();
    cookiesWithValues.mockResolvedValue([]);
    followPopup.mockResolvedValue({ page: fake.page, note: 'The Google sign-in popup is open and stopped at a password. Nothing was typed.' });
    const handed = await handBrowserSession(fake.page, 'acme', { signIn: 'google', sendTo: [{ to: 'd' }], stateDir: '/tmp/state', waitMs: 60_000 });
    expect(handed.ok).toBe(false);
    expect(handed.message).toContain('stopped at a password');
    expect(sendToDestinations).not.toHaveBeenCalled();
  });

  it('refuses a bad send_to before anything is pressed', async () => {
    const fake = fakePage();
    destinationProblem.mockResolvedValue('send_to[0]: no destination "nope".');
    const handed = await handBrowserSession(fake.page, 'acme', { signIn: 'google', sendTo: [{ to: 'nope' }], stateDir: '/tmp/state' });
    expect(handed).toEqual({ ok: false, message: 'send_to[0]: no destination "nope". Nothing was sent.' });
    expect(fake.clicked).toEqual([]);
  });
});
