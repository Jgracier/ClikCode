import { describe, expect, it } from 'vitest';
import { routeReturnedDrafts, type DraftSender } from './returned-drafts.js';

// Sockets as names; a name starting with "bridge" is an editor bridge (the canvas, VS Code, the phone).
const isBridge = (socket: string) => socket.startsWith('bridge');
const route = (input: { held: { id?: string; text: string }[]; attached: string[]; senders?: Record<string, DraftSender<string>>; own?: { to: string; draft: { id?: string; text: string } } }) =>
  routeReturnedDrafts({ held: input.held, attached: input.attached, isBridge, senderOf: (id) => input.senders?.[id], ...(input.own ? { own: input.own } : {}) });

describe('routeReturnedDrafts', () => {
  it('gives a canvas message held for a turn back to the bridge carrying the Stop, never to the terminals (the reported ghost)', () => {
    // The canvas sent two messages through bridges that are gone; its Stop came through another bridge.
    const senders = { a: { socket: 'bridge-gone-1', bridge: true }, b: { socket: 'bridge-gone-2', bridge: true } };
    const out = route({ held: [{ id: 'a', text: 'one' }, { id: 'b', text: 'two' }], attached: ['window-1', 'window-2', 'bridge-stop'], senders });
    expect(out).toEqual([{ to: ['bridge-stop'], text: 'one\ntwo', ids: ['a', 'b'] }]);
  });

  it('gives a message back to the very window that sent it while it is attached', () => {
    const out = route({ held: [{ id: 'a', text: 'mine' }], attached: ['window-1', 'window-2', 'bridge-x'], senders: { a: { socket: 'window-2', bridge: false } } });
    expect(out).toEqual([{ to: ['window-2'], text: 'mine', ids: ['a'] }]);
  });

  it('gives a terminal message whose window closed to the terminals, not to a bridge', () => {
    const out = route({ held: [{ id: 'a', text: 'typed' }], attached: ['window-1', 'bridge-stop'], senders: { a: { socket: 'window-gone', bridge: false } } });
    expect(out).toEqual([{ to: ['window-1'], text: 'typed', ids: ['a'] }]);
  });

  it('never drops words: with nobody of the sender kind attached, every window gets them; an unknown sender too', () => {
    expect(route({ held: [{ id: 'a', text: 'x' }], attached: ['window-1'], senders: { a: { socket: 'bridge-gone', bridge: true } } })).toEqual([{ to: ['window-1'], text: 'x', ids: ['a'] }]);
    expect(route({ held: [{ id: 'z', text: 'y' }], attached: ['window-1', 'bridge-1'] })).toEqual([{ to: ['window-1', 'bridge-1'], text: 'y', ids: ['z'] }]);
  });

  it('puts the stopped prompt and the canceller\'s own held message in one draft, and the others\' elsewhere', () => {
    const senders = { s: { socket: 'bridge-1', bridge: true }, t: { socket: 'window-1', bridge: false } };
    const out = route({ own: { to: 'bridge-1', draft: { id: 'p', text: 'prompt' } }, held: [{ id: 's', text: 'steer' }, { id: 't', text: 'terminal' }], attached: ['window-1', 'bridge-1'], senders });
    expect(out).toEqual([{ to: ['bridge-1'], text: 'prompt\nsteer', ids: ['p', 's'] }, { to: ['window-1'], text: 'terminal', ids: ['t'] }]);
  });

  it('says nothing when there is nothing to give back', () => {
    expect(route({ held: [], attached: ['window-1'] })).toEqual([]);
  });
});

describe('BroadcastObserver.returnDrafts', () => {
  it('sends a held canvas message back to the bridge carrying the Stop, with its id, and nothing to the terminal', async () => {
    const { BroadcastObserver } = await import('./broadcast-observer.js');
    const sock = () => {
      const events: Array<Record<string, unknown>> = [];
      const socket = { destroyed: false, writableLength: 0, write: (frame: string) => { events.push(JSON.parse(frame) as Record<string, unknown>); return true; }, end: () => undefined } as unknown as import('node:net').Socket;
      return { socket, events };
    };
    const observer = new BroadcastObserver();
    const terminal = sock(); const steerBridge = sock(); const stopBridge = sock();
    observer.attach(terminal.socket);
    for (const bridge of [steerBridge, stopBridge]) { observer.attach(bridge.socket); observer.windowDrawsSignIns(bridge.socket); }
    observer.noteSteerSender('m1', steerBridge.socket);
    // The bridge that sent it was one call long: it is gone by the Stop.
    observer.detach(steerBridge.socket);
    observer.returnDrafts([{ id: 'm1', text: 'fix the header' }]);
    expect(stopBridge.events).toEqual([{ type: 'restore-draft', text: 'fix the header', ids: ['m1'] }]);
    expect(terminal.events).toEqual([]);
  });
});
