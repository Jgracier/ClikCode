import { describe, expect, it } from 'vitest';
import { PassThrough } from 'node:stream';
import { IdePrompter, pickItems } from './prompter.js';
import { captureStdout } from './bridge.js';
import { decodeTerminalSpec, encodeTerminalSpec, type IdeEvent } from './protocol.js';

function harness(): { prompter: IdePrompter; events: IdeEvent[]; nextRequest: () => Promise<Extract<IdeEvent, { type: 'ui-request' }>> } {
  const events: IdeEvent[] = [];
  let waiters: Array<(event: Extract<IdeEvent, { type: 'ui-request' }>) => void> = [];
  const prompter = new IdePrompter({
    send: (event) => {
      events.push(event);
      if (event.type === 'ui-request') { const waiter = waiters.shift(); waiter?.(event); }
    },
  });
  return {
    prompter, events,
    nextRequest: () => new Promise((resolve) => {
      const pending = events.filter((event): event is Extract<IdeEvent, { type: 'ui-request' }> => event.type === 'ui-request');
      waiters.push(resolve);
      void pending;
    }),
  };
}

describe('IdePrompter', () => {
  it('answers a picker with the chosen row value', async () => {
    const { prompter, nextRequest } = harness();
    const request = nextRequest();
    const chosen = prompter.select('Choose', [{ label: 'a', value: 1 }, { label: 'b', value: 2, detail: 'second' }]);
    const asked = await request;
    expect(asked.request).toEqual({ kind: 'pick', title: 'Choose', canGoBack: false, searchable: false, items: [{ label: 'a' }, { label: 'b', detail: 'second' }] });
    prompter.answer(asked.id, { index: 1 });
    expect(await chosen).toBe(2);
  });

  it('runs a row action and closes, as the terminal list does: the caller reopens it', async () => {
    const { prompter, events, nextRequest } = harness();
    const actions: string[] = [];
    const rows = [{ label: 'x', value: 'x', actions: [{ label: 'Sign in again', value: 'reauth' }] }];
    const first = nextRequest();
    const chosen = prompter.select('Accounts', rows, async (value, action) => { actions.push(`${value}:${action}`); }, { refreshedOptions: () => rows });
    prompter.answer((await first).id, { index: 0, action: 'reauth' });
    expect(await chosen).toBeUndefined();
    expect(actions).toEqual(['x:reauth']);
    // Asked once: it did not open itself again (the account list reopened twice, Esc reopened it).
    expect(events.filter((event) => event.type === 'ui-request')).toHaveLength(1);
  });

  it('cycles an inline setting in place', async () => {
    const { prompter, nextRequest } = harness();
    const applied: string[] = [];
    const first = nextRequest();
    const chosen = prompter.select('Settings', [{ label: 'mode', value: 'mode', inline: { choices: [{ label: 'A', value: 'a' }, { label: 'B', value: 'b' }], current: 'a', apply: async (value: string) => { applied.push(value); } } }]);
    prompter.answer((await first).id, { index: 0 });
    const second = await nextRequest();
    expect(second.request.kind === 'pick' && second.request.items[0]?.inline?.current).toBe('b');
    prompter.answer(second.id, { cancelled: true, back: true });
    expect(await chosen).toBeUndefined();
    expect(applied).toEqual(['b']);
  });

  it('sets the inline value the editor clicked, however far along', async () => {
    const { prompter, nextRequest } = harness();
    const applied: string[] = [];
    const first = nextRequest();
    const choices = ['default', 'low', 'high'].map((value) => ({ label: value, value }));
    const chosen = prompter.select('Settings', [{ label: 'Effort', value: 'effort', inline: { choices, current: 'default', apply: async (value: string) => { applied.push(value); } } }]);
    prompter.answer((await first).id, { index: 0, value: 'high' });
    const second = await nextRequest();
    expect(second.request.kind === 'pick' && second.request.items[0]?.inline?.current).toBe('high');
    prompter.answer(second.id, { cancelled: true });
    expect(await chosen).toBeUndefined();
    expect(applied).toEqual(['high']);
  });

  it('turns a cancelled question into an empty answer, and cancels everything on close', async () => {
    const { prompter, nextRequest } = harness();
    const request = nextRequest();
    const answer = prompter.question('Conversation name › ');
    const asked = await request;
    expect(asked.request).toEqual({ kind: 'input', prompt: 'Conversation name' });
    prompter.close();
    expect(await answer).toBe('');
  });

  it('offers a key beside a link sign-in as a row on its card, never a sheet over it', async () => {
    const { prompter, events } = harness();
    const screen = prompter.signInScreen('Vendor');
    screen.show({ url: 'https://example.test/device', code: 'AB12' });
    const answer = screen.ask('Or paste your Vendor API key', true, true, true);
    expect(events.some((event) => event.type === 'ui-request'), 'no sheet').toBe(false);
    const card = events.filter((event) => event.type === 'sign-in-link').at(-1);
    expect(card).toMatchObject({ url: 'https://example.test/device', code: 'AB12', ask: { prompt: 'Or paste your Vendor API key', secret: true } });
    const id = (card as { id: string }).id;
    prompter.answerSignIn(id, 'sk-1');
    expect(await answer).toBe('sk-1');
    // Answered: the card goes on with its link and code, without the row.
    const after = events.filter((event) => event.type === 'sign-in-link').at(-1) as { ask?: unknown; code?: string };
    expect(after.ask).toBeUndefined();
    expect(after.code).toBe('AB12');
    screen.stop();
  });

  it('replaces the optional key offer with the vendor key prompt on the same card', async () => {
    const { prompter, events } = harness();
    const screen = prompter.signInScreen('Vendor');
    void screen.ask('Or paste your Vendor API key', true, true, true);
    const answer = screen.ask('Enter your API key', true);
    expect(events.some((event) => event.type === 'ui-request')).toBe(false);
    const cards = events.filter((event) => event.type === 'sign-in-link');
    const card = cards.at(-1)!;
    expect(card).toMatchObject({ ask: { prompt: 'Enter your API key', secret: true } });
    expect(new Set(cards.map((event) => event.id)).size).toBe(1);
    prompter.answerSignIn(card.id, 'fixture-key');
    expect(await answer).toBe('fixture-key');
    screen.stop();
  });

  it('carries row actions and delete actions to the editor', () => {
    expect(pickItems([{ label: 'r', value: 1, group: 'G', argHint: '<x>', deleteAction: { label: 'Remove', value: 'remove' } }]))
      .toEqual([{ label: 'r', group: 'G', argHint: '<x>', deleteAction: { label: 'Remove', value: 'remove' } }]);
  });
});

describe('captureStdout', () => {
  it('sends JSON records as output and logs everything else', () => {
    const stream = new PassThrough() as unknown as NodeJS.WriteStream;
    const events: IdeEvent[] = [];
    const logged: string[] = [];
    captureStdout({ send: (event) => events.push(event) }, stream, (line) => logged.push(line));
    stream.write('{"panel":"settings","ok":true}\nnot json\n{"pa');
    stream.write('nel":"help"}\n');
    // Each carries what the terminal would show for it, so the editor need not re-render the payload.
    expect(events).toEqual([
      { type: 'output', payload: { panel: 'settings', ok: true }, formatted: { title: 'Settings', body: '' } },
      { type: 'output', payload: { panel: 'help' }, formatted: { title: 'Help', body: '' } },
    ]);
    stream.write('{"panel":"help","helpText":"/model  choose"}\n{"nothing":"to read"}\n');
    expect(events.slice(2)).toEqual([
      { type: 'output', payload: { panel: 'help', helpText: '/model  choose' }, formatted: { title: 'Commands', body: '/model  choose' } },
      { type: 'output', payload: { nothing: 'to read' } },
    ]);
    expect(logged).toEqual(['not json']);
  });
});

describe('terminal spec', () => {
  it('round-trips and rejects anything else', () => {
    const spec = { command: 'hermes', mode: 'run' as const, argv: ['model', '--x=a b'] };
    expect(decodeTerminalSpec(encodeTerminalSpec(spec))).toEqual(spec);
    expect(() => decodeTerminalSpec(Buffer.from('{"command":1}').toString('base64url'))).toThrow();
    // Sign-ins never run in an editor terminal any more.
    expect(() => decodeTerminalSpec(Buffer.from('{"command":"claude","mode":"login","argv":[]}').toString('base64url'))).toThrow();
  });

  it('closes a worker-run sign-in card saying how it ended: its own outcome, or from the state for an older worker', () => {
    const hooks = { cancel: () => undefined, answer: () => undefined };
    const done = (events: IdeEvent[]) => events.filter((event) => event.type === 'sign-in-link' && event.done);
    const cases: Array<[Record<string, string>, Record<string, string>]> = [
      [{ state: 'connected' }, { outcome: 'signed-in' }],
      [{ state: 'failed' }, { outcome: 'failed' }],
      [{ state: 'timeout' }, { outcome: 'failed' }],
      [{ state: 'failed', outcome: 'failed', reason: 'timeout' }, { outcome: 'failed', reason: 'timeout' }],
      [{ state: 'failed', outcome: 'cancelled', reason: 'worker-exit' }, { outcome: 'cancelled' }],
    ];
    for (const [final, expected] of cases) {
      const { prompter, events } = harness();
      prompter.workerSignIn({ id: 'x', name: 'Claude', state: 'awaiting-user', verificationUrl: 'https://example.test' }, hooks);
      prompter.workerSignIn({ id: 'x', name: 'Claude', ...final } as Parameters<IdePrompter['workerSignIn']>[0], hooks);
      expect(done(events)).toEqual([{ type: 'sign-in-link', id: 'x', name: 'Claude', done: true, ...expected }]);
    }
  });
});
