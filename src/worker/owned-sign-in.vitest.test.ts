/** A sign-in the worker runs for windows that are only there for a call (the canvas's ide-bridge): one login per account, owned by
 * the worker, so a window's coming and going neither starts a second nor ends it. */
import type { Socket } from 'node:net';
import { describe, expect, it, vi } from 'vitest';

const login = vi.hoisted(() => ({ calls: [] as Array<{ finish: () => void; fail: (error: Error) => void }> }));
vi.mock('../harness/transport/native/login.js', async (original) => ({
  ...(await original<typeof import('../harness/transport/native/login.js')>()),
  loginNativeHarness: () => new Promise<void>((resolve, reject) => { login.calls.push({ finish: resolve, fail: reject }); }),
}));

import { BroadcastObserver } from './broadcast-observer.js';
import { SignedInButNotStored } from '../harness/accounts/auth-files.js';
import { ServiceLogin } from '../service/logins.js';
import type { WorkerEvent } from './protocol.js';

const request = { command: 'claude', argv: ['auth', 'login'], environment: { CLAUDE_CONFIG_DIR: '/p/a' }, name: 'Claude Code', provider: 'anthropic' };
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

function window(observer: BroadcastObserver, drawsState: boolean) {
  const events: WorkerEvent[] = [];
  const socket = { write: (frame: string) => { events.push(JSON.parse(frame) as WorkerEvent); return true; } } as unknown as Socket;
  if (drawsState) observer.windowDrawsSignIns(socket);
  observer.attach(socket);
  return { socket, events, types: () => events.map((event) => event.type) };
}

describe('a sign-in the worker owns', () => {
  it('runs once, in the worker, whichever windows come and go; a window is never asked to run it', async () => {
    login.calls.length = 0;
    const observer = new BroadcastObserver();
    const first = window(observer, true);
    observer.noteTurnSender(first.socket);
    const done = observer.signIn(request);
    await settle();
    expect(login.calls).toHaveLength(1);
    expect(first.types()).not.toContain('sign-in-request');
    expect(first.types()).not.toContain('sign-in-pending');
    expect(first.events).toContainEqual(expect.objectContaining({ type: 'needs-sign-in', pending: true, name: 'Claude Code', provider: 'anthropic', harness: 'claude' }));
    expect(first.events.find((event) => event.type === 'sign-in-state')).toMatchObject({ name: 'Claude Code' });

    // The bridge's call ends: its connection closes. The login lives on.
    observer.detach(first.socket);
    // The next bridge attaches (and the canvas's retry asks again): it is told what is pending, and no second login starts.
    const second = window(observer, true);
    observer.reofferPending(second.socket);
    const again = observer.signIn(request);
    await settle();
    expect(login.calls).toHaveLength(1);
    expect(second.types()).toEqual(expect.arrayContaining(['needs-sign-in', 'sign-in-state']));

    login.calls[0]!.finish();
    await Promise.all([done, again]);
    expect(second.events).toContainEqual(expect.objectContaining({ type: 'needs-sign-in', pending: false }));
    expect(second.types()).toContain('request-closed');
  });

  it('ends only when the user cancels it, as a cancelled outcome', async () => {
    login.calls.length = 0;
    const observer = new BroadcastObserver();
    const bridge = window(observer, true);
    observer.noteTurnSender(bridge.socket);
    const done = observer.signIn({ ...request, environment: { CLAUDE_CONFIG_DIR: '/p/b' } });
    const outcome = done.then(() => 'signed in', (error: { outcome?: string }) => error.outcome);
    await settle();
    const id = (bridge.events.find((event) => event.type === 'sign-in-state') as { id: string }).id;
    observer.cancelOwnedSignIn(id);
    expect(await outcome).toBe('cancelled');
  });

  it('a failed login ends the request with its reason', async () => {
    login.calls.length = 0;
    const observer = new BroadcastObserver();
    const bridge = window(observer, true);
    observer.noteTurnSender(bridge.socket);
    const outcome = observer.signIn({ ...request, environment: { CLAUDE_CONFIG_DIR: '/p/c' } }).then(() => 'signed in', (error: Error) => error.message);
    await settle();
    login.calls[0]!.fail(new Error('signed-in-but-not-stored (keychain unavailable)'));
    expect(await outcome).toContain('signed-in-but-not-stored');
  });

  it('a terminal window still runs its own sign-in, unchanged', async () => {
    login.calls.length = 0;
    const observer = new BroadcastObserver();
    const terminal = window(observer, false);
    observer.noteTurnSender(terminal.socket);
    void observer.signIn(request).catch(() => undefined);
    await settle();
    expect(terminal.types()).toContain('sign-in-request');
    expect(login.calls).toHaveLength(0);
  });

  const ends = (events: WorkerEvent[]) => ({
    state: events.filter((event) => event.type === 'sign-in-state').at(-1) as Extract<WorkerEvent, { type: 'sign-in-state' }>,
    needs: events.filter((event) => event.type === 'needs-sign-in').at(-1) as Extract<WorkerEvent, { type: 'needs-sign-in' }>,
  });

  it('says how it ended on the final sign-in-state and needs-sign-in: signed in', async () => {
    login.calls.length = 0;
    const observer = new BroadcastObserver();
    const bridge = window(observer, true);
    const done = observer.signIn({ ...request, environment: { CLAUDE_CONFIG_DIR: '/p/d' } });
    await settle();
    login.calls[0]!.finish();
    await done;
    const { state, needs } = ends(bridge.events);
    expect(state).toMatchObject({ state: 'connected', outcome: 'signed-in' });
    expect(state.reason).toBeUndefined();
    expect(needs).toMatchObject({ pending: false, outcome: 'signed-in' });
    expect(needs.reason).toBeUndefined();
  });

  it('says how it ended: failed, with the typed reason and never the vendor text', async () => {
    login.calls.length = 0;
    const observer = new BroadcastObserver();
    const bridge = window(observer, true);
    const done = observer.signIn({ ...request, environment: { CLAUDE_CONFIG_DIR: '/p/e' } }).catch(() => undefined);
    await settle();
    login.calls[0]!.fail(new SignedInButNotStored('claude', 'keychain-unavailable'));
    await done;
    const { state, needs } = ends(bridge.events);
    expect(state).toMatchObject({ state: 'failed', outcome: 'failed', reason: 'signed-in-but-not-stored:keychain-unavailable' });
    expect(needs).toMatchObject({ pending: false, outcome: 'failed', reason: 'signed-in-but-not-stored:keychain-unavailable' });
    // An error with no typed code: a generic reason, not its message.
    const plain = new BroadcastObserver();
    const other = window(plain, true);
    const second = plain.signIn({ ...request, environment: { CLAUDE_CONFIG_DIR: '/p/f' } }).catch(() => undefined);
    await settle();
    login.calls[1]!.fail(new Error('sk-secret-ish vendor text'));
    await second;
    expect(ends(other.events).needs).toMatchObject({ outcome: 'failed', reason: 'login-error' });
  });

  it('says how it ended: cancelled by the user, by Stop, or by the turn ending; the final state goes before the request closes', async () => {
    login.calls.length = 0;
    const observer = new BroadcastObserver();
    const bridge = window(observer, true);
    const done = observer.signIn({ ...request, environment: { CLAUDE_CONFIG_DIR: '/p/g' } }).catch(() => undefined);
    await settle();
    const id = (bridge.events.find((event) => event.type === 'sign-in-state') as { id: string }).id;
    observer.cancelOwnedSignIn(id);
    await done;
    expect(ends(bridge.events).state).toMatchObject({ outcome: 'cancelled' });
    expect(ends(bridge.events).needs).toMatchObject({ pending: false, outcome: 'cancelled' });
    expect(ends(bridge.events).needs.reason).toBeUndefined();

    const stop = new AbortController();
    const stopped = new BroadcastObserver();
    const seen = window(stopped, true);
    const ended = stopped.signIn({ ...request, environment: { CLAUDE_CONFIG_DIR: '/p/h' } }, stop.signal).catch(() => undefined);
    await settle();
    stop.abort();
    await ended;
    const types = seen.types();
    expect(types.lastIndexOf('sign-in-state')).toBeLessThan(types.indexOf('request-closed'));
    expect(ends(seen.events)).toMatchObject({ state: { outcome: 'cancelled' }, needs: { pending: false, outcome: 'cancelled' } });

    const turn = new BroadcastObserver();
    const ending = window(turn, true);
    const dropped = turn.signIn({ ...request, environment: { CLAUDE_CONFIG_DIR: '/p/i' } }).catch(() => undefined);
    await settle();
    turn.rejectPendingRequests();
    await dropped;
    expect(ending.events.filter((event) => event.type === 'needs-sign-in' && !event.pending)).toEqual([expect.objectContaining({ outcome: 'cancelled' })]);
  });

  it('a vendor error that only reads "cancelled" is a failure, not a cancel: cancelled is typed on the login', async () => {
    login.calls.length = 0;
    const observer = new BroadcastObserver();
    const bridge = window(observer, true);
    const outcome = observer.signIn({ ...request, environment: { CLAUDE_CONFIG_DIR: '/p/j' } }).then(() => 'signed in', (error: { outcome?: string }) => error.outcome);
    await settle();
    login.calls[0]!.fail(new Error('cancelled'));
    expect(await outcome).toBe('failed');
    expect(ends(bridge.events).needs).toMatchObject({ pending: false, outcome: 'failed', reason: 'login-error' });
  });

  it('a cancel stays a cancel when its error text is scrubbed (the user typed the word)', async () => {
    const owned = new ServiceLogin('anthropic');
    const asked: Array<Promise<string>> = [];
    void owned.run({
      resolve: () => undefined, needsInstall: async () => false, install: async () => undefined,
      signIn: async (_command, _options, screen) => { asked.push(screen.ask('Paste code', false)); await new Promise(() => undefined); return { id: 'x' }; },
    }, 'claude', {});
    await settle();
    expect(owned.view().state).toBe('awaiting-input');
    owned.input('cancelled');
    owned.cancel();
    expect(owned.view()).toMatchObject({ outcome: 'cancelled', error: '[hidden]' });
  });

  it('the turn ending closes a worker-run and a window-run sign-in once each, as cancelled', async () => {
    login.calls.length = 0;
    const observer = new BroadcastObserver();
    const canvas = window(observer, true);
    const terminal = window(observer, false);
    observer.noteTurnSender(canvas.socket);
    const owned = observer.signIn({ ...request, environment: { CLAUDE_CONFIG_DIR: '/p/k' } }).catch((error: { outcome?: string }) => error.outcome);
    observer.noteTurnSender(terminal.socket);
    const windowRun = observer.signIn({ ...request, environment: { CLAUDE_CONFIG_DIR: '/p/l' } }).catch((error: { outcome?: string }) => error.outcome);
    await settle();
    expect(login.calls).toHaveLength(1);
    observer.rejectPendingRequests();
    expect(await owned).toBe('cancelled');
    expect(await windowRun).toBe('cancelled');
    const closed = terminal.events.filter((event) => event.type === 'needs-sign-in' && !event.pending);
    expect(closed).toHaveLength(2);
    expect(new Set(closed.map((event) => (event as { id: string }).id)).size).toBe(2);
    for (const event of closed) expect(event).toMatchObject({ outcome: 'cancelled' });
  });

  it('the worker exiting ends its own sign-in as cancelled (worker-exit), and waits for the vendor login to go', async () => {
    login.calls.length = 0;
    const observer = new BroadcastObserver();
    const bridge = window(observer, true);
    const outcome = observer.signIn({ ...request, environment: { CLAUDE_CONFIG_DIR: '/p/m' } }).then(() => 'signed in', (error: { outcome?: string }) => error.outcome);
    await settle();
    let ended = false;
    const ending = observer.endPendingRequests('worker-exit').then(() => { ended = true; });
    expect(await outcome).toBe('cancelled');
    expect(ends(bridge.events).state).toMatchObject({ outcome: 'cancelled', reason: 'worker-exit' });
    expect(ends(bridge.events).needs).toMatchObject({ pending: false, outcome: 'cancelled', reason: 'worker-exit' });
    await settle();
    // The vendor's process has not gone yet: the worker waits on it.
    expect(ended).toBe(false);
    login.calls[0]!.fail(new Error('stopped'));
    await ending;
    expect(ended).toBe(true);
  });
});
