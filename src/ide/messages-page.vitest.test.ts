import { describe, expect, it } from 'vitest';
import { MESSAGES_PAGE_MAX, messagesPage } from './messages-page.js';

const chat = (n: number) => Array.from({ length: n }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `m${i}`, ...(i === 3 ? { automatic: true } : {}) }));

describe('messagesPage', () => {
  it('is the end of the chat by default, and the page before an index after that', () => {
    const last = messagesPage(chat(1000), undefined, 100);
    expect(last).toMatchObject({ from: 900, total: 1000 });
    expect(last.messages[0]!.content).toBe('m900');
    expect(last.messages.at(-1)!.content).toBe('m999');
    const earlier = messagesPage(chat(1000), 900, 100);
    expect(earlier).toMatchObject({ from: 800, total: 1000 });
    expect(earlier.messages.at(-1)!.content).toBe('m899');
  });

  it('stops at the start of the chat, and an index past the end is the end', () => {
    expect(messagesPage(chat(50), 30, 200)).toMatchObject({ from: 0, total: 50 });
    expect(messagesPage(chat(50), 30, 200).messages).toHaveLength(30);
    expect(messagesPage(chat(50), 9999, 10).from).toBe(40);
    expect(messagesPage(chat(50), 0, 10).messages).toEqual([]);
  });

  it('caps a page, marks automatic messages and keeps only the text', () => {
    expect(messagesPage(chat(5000), undefined, 99999).messages).toHaveLength(MESSAGES_PAGE_MAX);
    const page = messagesPage([{ role: 'user', content: 'a', activities: [{ big: 1 }] }, { role: 'assistant', content: 'b', automatic: true }] as never);
    expect(page.messages).toEqual([{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b', automatic: true }]);
  });
});
