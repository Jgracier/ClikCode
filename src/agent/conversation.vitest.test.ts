import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ConversationStore } from './conversation.js';
import type { ConversationItem } from './model-client.js';

let stateDir: string;

beforeEach(async () => { stateDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ck-conversation-'))); });
afterEach(async () => { await fs.rm(stateDir, { recursive: true, force: true }); });

describe("a stored tool call's signature from its vendor", () => {
  it('is read back as it was written, and a call without one is unchanged', async () => {
    const items: ConversationItem[] = [
      { type: 'text', role: 'user', text: 'go' },
      { type: 'tool_call', id: 'c1', name: 'ls', args: { path: '.' }, signature: { value: 'sig-a', model: 'gemini-x' } },
      { type: 'tool_call', id: 'c2', name: 'pwd', args: {} },
      { type: 'tool_result', id: 'c1', name: 'ls', output: 'a' },
      { type: 'tool_result', id: 'c2', name: 'pwd', output: '/' },
    ];
    const store = new ConversationStore(stateDir, 's1');
    await store.append(...items);
    expect(await new ConversationStore(stateDir, 's1').load()).toEqual(items);
  });

  it('is well formed, or the line is not a call: a value that is not text is never handed to a model client', async () => {
    const store = new ConversationStore(stateDir, 's2');
    await store.append({ type: 'text', role: 'user', text: 'go' });
    const line = (signature: unknown): string => `${JSON.stringify({ kind: 'item', at: new Date().toISOString(), item: { type: 'tool_call', id: 'c1', name: 'ls', args: {}, signature } })}\n`;
    await fs.appendFile(store.file, [line('sig-a'), line({ value: 42, model: 'gemini-x' }), line({ value: '', model: 'gemini-x' }), line({ value: 'sig-a' })].join(''));
    expect(await new ConversationStore(stateDir, 's2').load()).toEqual([{ type: 'text', role: 'user', text: 'go' }]);
  });
});
