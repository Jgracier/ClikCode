import { expect, it, vi } from 'vitest';
import type { HarnessSession } from '../../../session/model.js';

const emitted = vi.hoisted(() => vi.fn());
vi.mock('../../../harness/output.js', async (original) => ({ ...await original<object>(), emitHarnessOutput: emitted }));
const { conversationHandlers } = await import('./conversation.js');

it('shows a still-valid saved summary alongside the whole conversation, and omits an obsolete one', async () => {
  const session = {
    id: 'history', route: 'local', accountId: null, provider: 'xai', model: null,
    effort: 'medium', createdAt: '', updatedAt: '', status: 'active',
    messages: [
      { role: 'user', content: 'first question' }, { role: 'assistant', content: 'First answer here.' },
      { role: 'user', content: 'second question' }, { role: 'assistant', content: 'Second answer here.' },
    ],
    summary: { text: 'Opening summary', through: 1, hash: '5973fe87ab34df588057c226288ee2f4', source: 'clikcode', at: '' },
  } as HarnessSession;
  await conversationHandlers.history({ session } as never);
  expect(emitted.mock.lastCall?.[0]).toMatchObject({ summary: session.summary, messages: session.messages });
  session.messages![0]!.content = 'changed opening';
  await conversationHandlers.history({ session } as never);
  expect(emitted.mock.lastCall?.[0]).toMatchObject({ summary: undefined, messages: session.messages });
});
