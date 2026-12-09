/** The canvas bridge draws a sign-in the worker runs: a card from `sign-in-state`, its Cancel and key row sent back to the worker,
 * the card gone when the request closes -- and closing the bridge's own screen ends nothing. */
import { describe, expect, it } from 'vitest';
import { WorkerLink } from './bridge-worker.js';
import { IdePrompter } from './prompter.js';
import type { BridgeHost } from './bridge-host.js';
import type { ClientCommand, WorkerEvent } from '../worker/protocol.js';
import type { WorkerClient } from '../worker/client.js';
import type { IdeEvent } from './protocol.js';

function setup() {
  const sent: IdeEvent[] = [];
  const prompter = new IdePrompter({ send: (event) => { sent.push(event); } });
  const host = { sessionId: 's1', prompter, channel: { send: (event: IdeEvent) => { sent.push(event); } }, closed: false, shown: false, emitContext: async () => undefined } as unknown as BridgeHost;
  const link = new WorkerLink(host);
  const commands: ClientCommand[] = [];
  const client = { send: (command: ClientCommand) => { commands.push(command); }, close: () => undefined } as unknown as WorkerClient;
  return { link, client, sent, commands, prompter };
}

const state = (extra: Partial<Extract<WorkerEvent, { type: 'sign-in-state' }>> = {}): WorkerEvent => ({ type: 'sign-in-state', id: 'w1', name: 'Claude Code', state: 'awaiting-user', verificationUrl: 'https://claude.ai/oauth/x', acceptsInput: true, prompt: 'Paste code', ...extra });

describe('a worker-run sign-in in the canvas bridge', () => {
  it('draws the card, sends the typed code and the cancel back, and removes the card when the request closes', () => {
    const { link, client, sent, commands, prompter } = setup();
    link.onWorkerEvent('s1', client, state());
    expect(sent).toContainEqual({ type: 'sign-in-link', id: 'w1', name: 'Claude Code', url: 'https://claude.ai/oauth/x', ask: { prompt: 'Paste code' } });
    expect(prompter.openCount).toBe(1);
    prompter.answerSignIn('w1', 'abc');
    prompter.cancelSignIn('w1');
    expect(commands).toEqual([{ type: 'sign-in-input', id: 'w1', text: 'abc' }, { type: 'sign-in-cancel', id: 'w1' }]);
    link.onWorkerEvent('s1', client, { type: 'request-closed', id: 'w1' });
    expect(sent.at(-2)).toEqual({ type: 'sign-in-link', id: 'w1', name: 'Claude Code', done: true });
    expect(prompter.openCount).toBe(0);
  });

  it('forwards the typed needs-sign-in event to the canvas as a worker event', () => {
    const { link, client, sent } = setup();
    const event: WorkerEvent = { type: 'needs-sign-in', id: 'w1', pending: true, name: 'Claude Code', provider: 'anthropic', harness: 'claude' };
    link.onWorkerEvent('s1', client, event);
    expect(sent).toContainEqual({ type: 'worker', sessionId: 's1', event });
  });

  it('a card redrawn by a later state is one card; the end of the state closes it', () => {
    const { link, client, prompter } = setup();
    link.onWorkerEvent('s1', client, state());
    link.onWorkerEvent('s1', client, state({ userCode: 'AB-12' }));
    expect(prompter.openCount).toBe(1);
    link.onWorkerEvent('s1', client, state({ state: 'connected' }));
    expect(prompter.openCount).toBe(0);
  });

  it('the card\'s done carries how the sign-in ended, from its final state', () => {
    const { link, client, sent } = setup();
    link.onWorkerEvent('s1', client, state());
    link.onWorkerEvent('s1', client, state({ state: 'failed', outcome: 'failed', reason: 'signed-in-but-not-stored:keychain-unavailable', error: 'x' }));
    expect(sent).toContainEqual({ type: 'sign-in-link', id: 'w1', name: 'Claude Code', done: true, outcome: 'failed', reason: 'signed-in-but-not-stored:keychain-unavailable' });
    link.onWorkerEvent('s1', client, state({ id: 'w2' }));
    link.onWorkerEvent('s1', client, state({ state: 'failed', outcome: 'cancelled', error: 'cancelled', id: 'w2' }));
    expect(sent).toContainEqual({ type: 'sign-in-link', id: 'w2', name: 'Claude Code', done: true, outcome: 'cancelled' });
    link.onWorkerEvent('s1', client, state({ id: 'w3' }));
    link.onWorkerEvent('s1', client, state({ state: 'connected', outcome: 'signed-in', id: 'w3' }));
    expect(sent).toContainEqual({ type: 'sign-in-link', id: 'w3', name: 'Claude Code', done: true, outcome: 'signed-in' });
    // An older worker's final state has no outcome: read from the state alone.
    link.onWorkerEvent('s1', client, state({ id: 'w4' }));
    link.onWorkerEvent('s1', client, state({ state: 'timeout', id: 'w4' }));
    expect(sent).toContainEqual({ type: 'sign-in-link', id: 'w4', name: 'Claude Code', done: true, outcome: 'failed' });
  });
});
