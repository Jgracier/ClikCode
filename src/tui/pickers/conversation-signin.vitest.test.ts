/** Choosing the Gateway while signed out: a model on this computer needs no sign-in, so the choice offers it. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { selectProviderConversation } from './conversation.js';

const mocks = vi.hoisted(() => ({
  apiKey: undefined as string | undefined,
  asked: [] as Array<{ title: string; values: unknown[] }>,
  answer: undefined as unknown,
  hosted: vi.fn(async () => undefined),
  login: vi.fn(async () => undefined),
  move: vi.fn(async (..._args: unknown[]) => ({ provider: 'codex', outcome: 'switched' })),
}));

vi.mock('../../integrations/clikdeploy/gateway/credentials.js', () => ({ getApiKeyForUrl: () => mocks.apiKey, getApiUrl: () => 'https://gateway.test' }));
vi.mock('../../integrations/clikdeploy/gateway/login.js', () => ({ gatewayLogin: mocks.login }));
/** The window's sign-in screen: its choice is the one the Gateway's sign-in asks (sign-in-for-turn.ts gatewaySignIn). */
const screen = () => ({
  signal: new AbortController().signal, show: () => undefined, hide: () => undefined, ask: async () => '', stop: () => undefined,
  choose: async (title: string, choices: readonly string[]) => { mocks.asked.push({ title, values: [...choices] }); return mocks.answer as number | undefined; },
});
vi.mock('./model.js', () => ({ interactiveHostedPicker: mocks.hosted }));
vi.mock('../../session/state/read.js', () => ({ readState: async () => ({ sessions: [{ id: 's1', route: 'gateway' }] }) }));
vi.mock('../../session/state/write.js', () => ({ writeState: async () => undefined }));
vi.mock('../../commands/ai/conversations.js', () => ({ moveToProvider: mocks.move, turnIsRunning: async () => false }));
vi.mock('../../turn/handoff.js', () => ({ synchronizeNativeTranscript: async () => undefined }));
vi.mock('../../commands/ai/sessions.js', () => ({ applyClikCodeAgentSessionPolicy: () => undefined }));

const config = {} as never;
const rl = { signInScreen: () => screen(), activity: () => undefined } as never;

beforeEach(() => { mocks.apiKey = undefined; mocks.asked.length = 0; mocks.answer = undefined; mocks.hosted.mockClear(); mocks.login.mockClear(); mocks.move.mockClear(); });

describe('the Gateway chosen while signed out', () => {
  it('offers a model on this computer beside the sign-ins, and opens hosted AI for it without signing in', async () => {
    mocks.answer = 2;
    expect(await selectProviderConversation(config, rl, 's1', '__gateway__', { offerLocal: true })).toBe('s1');
    expect(mocks.asked[0]!.values).toEqual(['Continue with Google', 'Continue with GitHub', expect.stringMatching(/^Use a model on this computer/)]);
    expect(mocks.hosted).toHaveBeenCalledWith(rl, 's1');
    expect(mocks.login).not.toHaveBeenCalled();
  });

  it('does not offer it where the Gateway was asked for by name or to start a GPU, which need the sign-in', async () => {
    mocks.answer = undefined;
    await selectProviderConversation(config, rl, 's1', '__gateway__');
    expect(mocks.asked[0]!.values).toEqual(['Continue with Google', 'Continue with GitHub']);
    expect(mocks.hosted).not.toHaveBeenCalled();
  });

  it('moves nothing when the choice is closed', async () => {
    mocks.answer = undefined;
    expect(await selectProviderConversation(config, rl, 's1', '__gateway__', { offerLocal: true })).toBe('s1');
    expect(mocks.hosted).not.toHaveBeenCalled();
    expect(mocks.login).not.toHaveBeenCalled();
  });

  it('signs in with the provider chosen, on the window\'s sign-in screen (the TUI is not suspended for console output)', async () => {
    mocks.answer = 1;
    mocks.login.mockImplementationOnce(async () => { mocks.apiKey = 'key'; return undefined; });
    expect(await selectProviderConversation(config, rl, 's1', '__gateway__', { offerLocal: true })).toBe('s1');
    expect(mocks.login).toHaveBeenCalledWith(config, { google: false, github: true }, expect.objectContaining({ showLink: expect.any(Function) }));
  });

  it('asks nothing of a user who is signed in', async () => {
    mocks.apiKey = 'key';
    await selectProviderConversation(config, rl, 's1', '__gateway__', { offerLocal: true });
    expect(mocks.asked).toEqual([]);
    expect(mocks.hosted).not.toHaveBeenCalled();
  });
});

describe('a provider chosen from the picker', () => {
  it('moves the chat there when the caller asks for no result (the terminal /provider passes none)', async () => {
    expect(await selectProviderConversation(config, rl, 's1', 'codex', { offerLocal: true })).toBe('s1');
    expect(mocks.move).toHaveBeenCalledWith('s1', 'codex', { prompter: rl, background: true });
  });

  it('hands the move\'s result to a caller that asks for it (the editor)', async () => {
    const seen: unknown[] = [];
    await selectProviderConversation(config, rl, 's1', 'codex', { onSwitch: (result) => seen.push(result) });
    expect(mocks.move).toHaveBeenCalledTimes(1);
    expect(seen).toEqual([{ provider: 'codex', outcome: 'switched' }]);
  });
});
