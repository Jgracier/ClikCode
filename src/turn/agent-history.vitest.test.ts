/** A conversation moved onto ClikCode's own agent (the Gateway, ClikCode
 * Local) arrives with its history: the model the agent runs on is told what
 * the conversation did before it, however many harnesses did it. These run a
 * real turn against a real OpenAI-compatible HTTP server standing in for the
 * model and read what the model was sent. */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BYTES_PER_TOKEN } from '../agent/token-measure.js';
import { runSessionTurn } from './session-turn.js';
import { COMPACT_REQUEST } from './compaction.js';
import { readState } from '../session/state/read.js';
import { writeState } from '../session/state/write.js';
import { redoFrom } from '../session/redo.js';
import { ConversationStore } from '../agent/conversation.js';
import { agentItemsFromTurn, agentSeedBudget, seedAgentConversation } from './agent-history.js';
import { canonicalRecord } from '../session/canonical.js';
import type { HarnessSession, TranscriptMessage } from '../session/model.js';

const engine = vi.hoisted(() => ({ ensureLocalModel: vi.fn() }));
vi.mock('../local-models/index', async (importOriginal) => ({
  ...await importOriginal<typeof import('../local-models/index.js')>(),
  ensureLocalModel: engine.ensureLocalModel,
  releaseLocalModelsOnExit: () => undefined,
}));
// The bridge loads the bundled router; the catalog's own functions stand in.
vi.mock('../runtime/lazy-bridge', async (importOriginal) => {
  const router = await import('@clikcode/router/ai-local-harness') as Record<string, unknown>;
  const original = await importOriginal<Record<string, unknown>>();
  return Object.fromEntries(Object.keys(original).map((name) => [name, router[name] ?? original[name]]));
});

const config = { get: () => undefined } as never;
type Sent = { role: string; content?: unknown }[];

/** The text of everything the model was sent, in order, one string per message. */
const said = (messages: Sent): string[] => messages.map((message) => (typeof message.content === 'string' ? message.content : JSON.stringify(message.content ?? '')));

async function fakeModel(requests: Sent[]): Promise<{ server: Server; url: string }> {
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      requests.push((JSON.parse(body) as { messages: Sent }).messages);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Understood.' } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`);
      res.end('data: [DONE]\n\n');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, url: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1` };
}

const claude = { harness: 'claude', route: 'local' as const, provider: 'anthropic', model: 'opus' };
const codex = { harness: 'codex', route: 'local' as const, provider: 'openai', model: 'gpt-6-sol' };
const turn = (request: string, answer: string, origin: TranscriptMessage['origin'], label?: string): TranscriptMessage[] => [
  { role: 'user', content: request, origin },
  { role: 'assistant', content: answer, origin, ...(label ? { activities: [{ responseOffset: 0, event: { kind: 'tool-done' as const, label, category: 'edit' as const, id: `${request}-call` } }] } : {}) },
];

const onAgent = (workspace: string, messages: TranscriptMessage[], extra: Partial<HarnessSession> = {}): HarnessSession => ({
  id: 's1', conversationId: 's1', route: 'clikcode-local', accountId: null, provider: 'clikcode-local', model: 'test-model', effort: 'auto',
  permissionMode: 'auto', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
  status: 'active', workspace, title: 'already named', name: 'already named', nameSource: 'user', messages, ...extra,
} as HarnessSession);

describe('a conversation taken up by ClikCode\'s own agent', () => {
  const previousHome = process.env.CLIKCODE_HOME;
  let home: string;
  let model: { server: Server; url: string } | undefined;
  let requests: Sent[];

  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), 'cc-agent-history-'));
    process.env.CLIKCODE_HOME = home;
    requests = [];
    model = await fakeModel(requests);
    engine.ensureLocalModel.mockResolvedValue({ baseUrl: model.url, model: 'test-model', contextWindow: 32768 });
  });
  afterEach(async () => {
    model?.server.closeAllConnections();
    if (model) await new Promise((resolve) => model!.server.close(resolve));
    model = undefined;
    if (previousHome === undefined) delete process.env.CLIKCODE_HOME;
    else process.env.CLIKCODE_HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
  });
  async function start(messages: TranscriptMessage[], extra: Partial<HarnessSession> = {}): Promise<void> {
    const state = await readState();
    state.sessions.push(onAgent(home, messages, extra));
    await writeState(state);
  }
  const stored = async (): Promise<HarnessSession> => (await readState()).sessions.find((item) => item.id === 's1')!;

  it('tells the model what other harnesses did before it, in order, before the new prompt', async () => {
    await start([
      ...turn('Fix the parser', 'Fixed it in src/parser.ts.', claude, 'Edit src/parser.ts'),
      ...turn('Now add tests', 'Added tests.', claude),
    ]);
    await runSessionTurn(config, 's1', 'What were we doing?', undefined, {});
    expect(requests).toHaveLength(1);
    const text = said(requests[0]!);
    const at = (needle: string): number => text.findIndex((entry) => entry.includes(needle));
    for (const needle of ['Fix the parser', 'Fixed it in src/parser.ts.', 'Edit src/parser.ts', 'Now add tests', 'Added tests.']) {
      expect(at(needle), needle).toBeGreaterThan(-1);
    }
    expect(at('Fix the parser')).toBeLessThan(at('Fixed it in src/parser.ts.'));
    expect(at('Fixed it in src/parser.ts.')).toBeLessThan(at('Now add tests'));
    expect(at('Now add tests')).toBeLessThan(at('What were we doing?'));
    // The turns go in as they happened: no note at the change of provider.
    expect(text.filter((entry) => entry.includes('the following turns ran on'))).toHaveLength(0);
    expect(text.at(-1)).toContain('What were we doing?');
    const session = await stored();
    expect(session.agentThreadTurns).toBe(3);
    expect(session.messages?.at(-1)?.content).toBe('Understood.');
  }, 30_000);

  it('does not repeat itself on the turn after', async () => {
    await start(turn('Fix the parser', 'Fixed it in src/parser.ts.', claude));
    await runSessionTurn(config, 's1', 'First question', undefined, {});
    await runSessionTurn(config, 's1', 'Second question', undefined, {});
    const second = said(requests[1]!);
    expect(second.filter((entry) => entry.includes('Fix the parser'))).toHaveLength(1);
    expect(second.filter((entry) => entry.includes('First question'))).toHaveLength(1);
    expect((await stored()).agentThreadTurns).toBe(3);
  }, 30_000);

  it('brings in what ran elsewhere while the conversation was away, and only that', async () => {
    await start(turn('Fix the parser', 'Fixed it in src/parser.ts.', claude));
    await runSessionTurn(config, 's1', 'Agent question', undefined, {});
    // Away on Codex for two turns, then back.
    const away = await readState();
    const session = away.sessions.find((item) => item.id === 's1')!;
    session.messages = [...session.messages!, ...turn('Add a retry', 'Retries added in src/net.ts.', codex, 'Edit src/net.ts'), ...turn('Run the suite', 'All green.', codex)];
    await writeState(away);
    await runSessionTurn(config, 's1', 'Welcome back', undefined, {});
    const text = said(requests[1]!);
    for (const needle of ['Add a retry', 'Retries added in src/net.ts.', 'Edit src/net.ts', 'Run the suite', 'All green.']) {
      expect(text.some((entry) => entry.includes(needle)), needle).toBe(true);
    }
    // What it ran itself, and what ran before, are there once.
    expect(text.filter((entry) => entry.includes('Agent question'))).toHaveLength(1);
    expect(text.filter((entry) => entry.includes('Fix the parser'))).toHaveLength(1);
    expect(text.filter((entry) => entry.includes('Add a retry'))).toHaveLength(1);
    expect(text.at(-1)).toContain('Welcome back');
  }, 30_000);

  it('starts the memory over when the conversation is cut back', async () => {
    await start([...turn('One', 'First.', claude), ...turn('Two', 'Second.', claude)]);
    await runSessionTurn(config, 's1', 'Three', undefined, {});
    const state = await readState();
    const session = state.sessions.find((item) => item.id === 's1')!;
    await redoFrom(state, session, 2, { keepFiles: true, stateDir: join(home), who: 'ClikCode', turnIsRunning: async () => false });
    await writeState(state);
    expect(session.agentThreadTurns).toBeUndefined();
    expect((await readdir(join(home, 'sessions', 's1'))).some((name) => name.endsWith('.discarded'))).toBe(true);
    await runSessionTurn(config, 's1', 'Two again', undefined, {});
    const text = said(requests.at(-1)!);
    expect(text.some((entry) => entry.includes('First.'))).toBe(true);
    expect(text.some((entry) => entry.includes('Second.'))).toBe(false);
    expect(text.some((entry) => entry.includes('Three'))).toBe(false);
  }, 30_000);

  it('/compact lets the memory go, and the next turn takes up the newest turns that fit in half the threshold', async () => {
    // 20k tokens set: the first seed may carry up to that (bounded by half the 32k window), a compacted one half of it.
    const old = 'x'.repeat(12_000 * BYTES_PER_TOKEN);
    await start([...turn(`Old ${old}`, 'Old answer.', claude), ...turn('Recent', 'Recent answer.', claude)]);
    const settings = await readState();
    settings.globalSettings.compactAt = 20_000;
    await writeState(settings);
    // What the memory holds (the model's view of it is fitted again on every request).
    const memory = async (): Promise<string> => JSON.stringify(await new ConversationStore(home, 's1').load());
    await runSessionTurn(config, 's1', 'Before', undefined, {});
    expect(await memory()).toContain('Old xxx');

    await runSessionTurn(config, 's1', COMPACT_REQUEST, undefined, {});
    expect(requests).toHaveLength(1);
    const compacted = (await readState()).sessions.find((item) => item.id === 's1')!;
    expect(compacted.agentThreadTurns).toBeUndefined();
    expect(compacted.compaction?.rewrite).toBe(true);
    expect((await readdir(join(home, 'sessions', 's1'))).some((name) => name.endsWith('.discarded'))).toBe(true);

    await runSessionTurn(config, 's1', 'After', undefined, {});
    expect(await memory()).not.toContain('Old xxx');
    for (const needle of ['Recent answer.', 'Before', 'After']) expect(await memory()).toContain(needle);
    expect(said(requests.at(-1)!).at(-1)).toContain('After');
    const after = (await readState()).sessions.find((item) => item.id === 's1')!;
    expect(after.compaction?.rewrite).toBeUndefined();
    expect(after.agentThreadTurns).toBe(4);
  }, 30_000);
});

describe('what the agent\'s memory is told', () => {
  let stateDir: string;
  beforeEach(() => { stateDir = mkdtempSync(join(tmpdir(), 'cc-agent-seed-')); });
  afterEach(() => { rmSync(stateDir, { recursive: true, force: true }); });
  const session = (messages: TranscriptMessage[], extra: Partial<HarnessSession> = {}): HarnessSession => onAgent(stateDir, messages, extra);

  it('writes a turn as the request with its calls as a user-side note, then the answer in its own words', () => {
    const [turnOne] = canonicalRecord(session(turn('Fix it', 'Done.', claude, 'Edit a.ts'))).turns;
    expect(agentItemsFromTurn(turnOne!)).toEqual([
      // The calls are told on the user side: a weak model copies a line it finds in its own past answers.
      { type: 'text', role: 'user', text: "Fix it\n\n(ClikCode note, not the user's words: answering this, the assistant ran Edit a.ts.)" },
      { type: 'text', role: 'assistant', text: 'Done.' },
    ]);
  });

  it('writes nothing for a conversation the agent has no turns to add to', async () => {
    expect(await seedAgentConversation({ session: session([]), stateDir })).toEqual({ total: 0, seeded: 0 });
  });

  it('takes a memory from before the count was kept as complete, and an empty one as holding nothing', async () => {
    const chat = session([...turn('One', 'A.', claude), ...turn('Two', 'B.', claude)]);
    const store = new ConversationStore(stateDir, 's1');
    await store.append({ type: 'text', role: 'user', text: 'something it ran' });
    expect(await seedAgentConversation({ session: chat, stateDir })).toEqual({ total: 2, seeded: 0 });
    // A stale count over an empty memory: the memory is what is empty.
    const empty = session([...turn('One', 'A.', claude)], { id: 's2', agentThreadTurns: 5 });
    expect(await seedAgentConversation({ session: empty, stateDir })).toEqual({ total: 1, seeded: 1 });
  });

  describe('how much of a long conversation a switch hands the agent', () => {
    const seededBytes = async (contextWindow: number | undefined): Promise<{ bytes: number; text: string }> => {
      // ~1.5 MB of conversation: far past any budget below.
      const long = Array.from({ length: 1_500 }, (_, index) => turn(`Request ${index}`, `Answer ${index} ${'y'.repeat(900)}`, claude)).flat();
      await seedAgentConversation({ session: session(long), stateDir, ...(contextWindow ? { contextWindow } : {}) });
      const items = await new ConversationStore(stateDir, 's1').load();
      const text = items.map((item) => (item.type === 'text' ? item.text : '')).join('\n');
      return { bytes: Buffer.byteLength(text, 'utf8'), text };
    };

    it('is derived from the target model\'s window: a very large window is handed what it can carry, newest turns kept', async () => {
      const window = 2_000_000;
      expect(agentSeedBudget(window)).toBe(window * 0.5 * BYTES_PER_TOKEN);
      const { bytes, text } = await seededBytes(window);
      // The whole ~1.5 MB conversation fits half of a 2M window: nothing is left out.
      expect(bytes).toBeGreaterThan(1_300_000);
      expect(text).toContain('Answer 0 ');
      expect(text).not.toMatch(/earlier turns? (is|are) not in this thread/);
    });

    it('is half the window where the conversation is longer than that, keeping the newest, with no mention of what it left out', async () => {
      const window = 100_000;
      expect(agentSeedBudget(window)).toBe(window * 0.5 * BYTES_PER_TOKEN);
      const { bytes, text } = await seededBytes(window);
      expect(bytes).toBeLessThanOrEqual(window * 0.5 * BYTES_PER_TOKEN + 2_000);
      expect(bytes).toBeGreaterThan(window * 0.5 * BYTES_PER_TOKEN * 0.5);
      expect(text).toContain('Request 1499');
      expect(text).not.toContain('Answer 0 ');
      expect(text).not.toMatch(/not in this thread|hindsight|ClikCode:/);
    });
  });

  describe('a local model is handed what it can read in about a minute, not what its window could hold', () => {
    const long = (): TranscriptMessage[] => Array.from({ length: 1_500 }, (_, index) => turn(`Request ${index}`, `Answer ${index} ${'y'.repeat(900)}`, claude)).flat();
    const seeded = async (extra: { contextWindow?: number; readableTokens?: number }): Promise<string> => {
      await seedAgentConversation({ session: session(long()), stateDir, ...extra });
      const items = await new ConversationStore(stateDir, 's1').load();
      return items.map((item) => (item.type === 'text' ? item.text : '')).join('\n');
    };

    it('takes the smaller of the window\'s share and what it reads in the time', () => {
      expect(agentSeedBudget(262_144, 15_000)).toBe(15_000 * BYTES_PER_TOKEN);
      // A window smaller than the reading budget stays the bound.
      expect(agentSeedBudget(8_000, 15_000)).toBe(8_000 * 0.5 * BYTES_PER_TOKEN);
      // Hosted: no reading bound, so the window alone, as before.
      expect(agentSeedBudget(262_144)).toBe(262_144 * 0.5 * BYTES_PER_TOKEN);
      expect(agentSeedBudget(262_144, 0)).toBe(262_144 * 0.5 * BYTES_PER_TOKEN);
    });

    it('seeds far less than the window would allow, newest turns first, with no mention of what it left out', async () => {
      const window = 262_144;
      const readable = 15_000;
      const text = await seeded({ contextWindow: window, readableTokens: readable });
      const bytes = Buffer.byteLength(text, 'utf8');
      expect(bytes).toBeLessThanOrEqual(readable * BYTES_PER_TOKEN + 2_000);
      expect(bytes).toBeLessThan(window * 0.5 * BYTES_PER_TOKEN / 4);
      expect(text).toContain('Request 1499');
      expect(text).not.toContain('Answer 0 ');
      expect(text).not.toMatch(/not in this thread|hindsight|ClikCode:/);
    });

    it('is unchanged for a model that reads fast: the same window and no reading bound hand it the window\'s share', async () => {
      const text = await seeded({ contextWindow: 262_144 });
      // ~1.5 MB of conversation against the window's share: the newest turns fill nearly all of it.
      expect(Buffer.byteLength(text, 'utf8')).toBeGreaterThan(262_144 * 0.5 * BYTES_PER_TOKEN * 0.9);
    });
  });

  it('keeps the newest turns when the model\'s window is small, with no mention of what it left out', async () => {
    const long = Array.from({ length: 40 }, (_, index) => turn(`Request ${index}`, `Answer ${index} ${'x'.repeat(400)}`, claude)).flat();
    const chat = session(long);
    await seedAgentConversation({ session: chat, stateDir, contextWindow: 2_000 });
    const items = await new ConversationStore(stateDir, 's1').load();
    const text = items.map((item) => (item.type === 'text' ? item.text : '')).join('\n');
    expect(text).toContain('Request 39');
    expect(text).not.toContain('Request 0\n');
    expect(text).not.toMatch(/not in this thread|hindsight|ClikCode:/);
  });
});
