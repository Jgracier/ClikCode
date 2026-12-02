/** The status line's usage is the chat on screen's: a chat on another machine (or this one's record of a chat moved there)
 * never draws this machine's account reading over the one that machine sends. */
import { describe, expect, it, vi } from 'vitest';
import type { HarnessSession, HarnessState } from '../../../session/model.js';

vi.mock('../../../harness/accounts/account-usage.js', async (original) => ({
  ...await original<object>(),
  nativeUsageReading: async () => ({ label: '42% left', windows: undefined }),
}));
const active = vi.hoisted(() => ({ active: undefined as unknown }));
vi.mock('../../../tui/active-terminal.js', () => ({ TERMINAL: active }));
const { createUsageRefresher } = await import('./window.js');

const session = (id: string, extra: Partial<HarnessSession> = {}) => ({ id, route: 'local', ...extra }) as HarnessSession;
const state = { sessions: [], accounts: [] } as unknown as HarnessState;

function window(shown?: HarnessSession) {
  const usage = vi.fn();
  const terminal = { currentSession: shown, usage };
  active.active = terminal;
  return { refresh: createUsageRefresher({} as never, terminal as never), usage };
}

describe('the status line usage', () => {
  it('shows the reading of the chat on screen', async () => {
    const { refresh, usage } = window(session('a'));
    refresh(session('a'), state);
    await vi.waitFor(() => expect(usage).toHaveBeenCalledWith('42% left', undefined));
  });

  it('draws nothing for a chat that is not on screen: another machine’s chat is', async () => {
    const { refresh, usage } = window(session('remote-chat'));
    refresh(session('a'), state);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(usage).not.toHaveBeenCalled();
  });

  it('draws nothing for a chat moved to another machine, under the same id', async () => {
    const movedTo = { machine: 'desktop-eipnoc6', sessionId: 'a', at: new Date().toISOString() };
    const { refresh, usage } = window(session('a'));
    refresh(session('a', { movedTo }), state);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(usage).not.toHaveBeenCalled();
  });
});
