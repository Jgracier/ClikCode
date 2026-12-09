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
});
