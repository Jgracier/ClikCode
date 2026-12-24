import { utimes, writeFile, readFile } from 'node:fs/promises';
import { beforeEach, describe, expect, it } from 'vitest';
import type { HarnessSession, TranscriptMessage } from '../session/model.js';
import { readState } from '../session/state/read.js';
import { writeState } from '../session/state/write.js';
import { resetHarnessStateCaches } from '../session/state/index-file.js';
import { sessionFilePath, sessionLogPath } from '../session/store/paths.js';
import { conversationGroups } from './conversations.js';
import { conversationView, corpusBuilds, corpusCacheSize, resetCorpusCache, sessionDoc, setCorpusCacheCharsForTests } from './corpus.js';
import { MAX_MENTIONS, MAX_SNIPPETS, parseQuery, parseSince, recencyBoost, searchConversations, titleMatch } from './engine.js';
import { hitSnippets, mentionCount, snippet } from './format.js';
import { maskSecrets } from './secrets.js';
import { deleteConversations } from '../session/state/deletions.js';
import { cachedChatLog, chatLogStats, resetChatLogCache } from '../session/store/chat-log.js';

const NOW = Date.parse('2026-10-04T12:00:00Z');
const daysAgo = (days: number): string => new Date(NOW - days * 86_400_000).toISOString();

function chat(id: string, messages: TranscriptMessage[], extra: Partial<HarnessSession> = {}): HarnessSession {
  return {
    id, route: 'local', accountId: null, provider: 'anthropic', model: 'sonnet', effort: 'medium', permissionMode: 'ask',
createdAt: daysAgo(30), updatedAt: daysAgo(1), status: 'active', nativeHarness: 'claude',
    messages, ...extra,
  } as HarnessSession;
}

const user = (content: string): TranscriptMessage => ({ role: 'user', content });
const assistant = (content: string, activities?: TranscriptMessage['activities']): TranscriptMessage => ({ role: 'assistant', content, ...(activities ? { activities } : {}) });

async function store(...sessions: HarnessSession[]): Promise<void> {
  const state = await readState();
  state.sessions.push(...sessions);
  await writeState(state);
}

beforeEach(async () => {
  resetCorpusCache();
  resetHarnessStateCaches();
  const state = await readState();
  deleteConversations(state, state.sessions.map((session) => session.id));
  await writeState(state);
});

describe('query parsing', () => {
  it('reads words, a phrase across any whitespace, and since', () => {
    const query = parseQuery('  "Recursive  Self improvement" ')!;
    expect(query.words).toEqual(['recursive', 'self', 'improvement']);
    expect('recursive\nself   improvement'.match(query.phrase)).toHaveLength(1);
    expect('recursive self-improvement'.match(query.phrase)).toHaveLength(1);
    expect(parseQuery('   ')).toBeUndefined();
    expect(parseSince('2d', NOW)).toBe(NOW - 2 * 86_400_000);
    expect(parseSince('12h', NOW)).toBe(NOW - 12 * 3_600_000);
    expect(parseSince('2026-10-01', NOW)).toBe(Date.parse('2026-10-01'));
    expect(parseSince('soon', NOW)).toBeUndefined();
  });
});

describe('searchConversations', () => {
  it('ranks the exact phrase above all-words, then by mentions', async () => {
    await store(
      chat('words-only', [user('self review of the recursive improvement plan'), assistant('improvement: recursive self checks'), user('recursive, self, improvement'), assistant('recursive / self / improvement')], { updatedAt: daysAgo(0) }),
      chat('one-exact', [user('Recursive self improvement once.')], { updatedAt: daysAgo(3) }),
      chat('two-exact', [user('recursive self improvement'), assistant('Yes, RECURSIVE SELF IMPROVEMENT.')], { updatedAt: daysAgo(3) }),
      chat('none', [user('nothing to see')]),
    );
    const result = (await searchConversations('recursive self improvement', { now: NOW }))!;
    expect(result.hits.map((hit) => hit.conversationId)).toEqual(['two-exact', 'one-exact', 'words-only']);
    expect(result.hits[0]!.mentions).toHaveLength(2);
    expect(result.hits[0]!.exactCount).toBe(2);
    expect(result.hits[2]!.exactCount).toBe(0);
    // One mention per message holding all the words.
    expect(result.hits[2]!.mentions.length).toBe(4);
  });

  it('boosts recent conversations with the same mentions', async () => {
    await store(
      chat('old', [user('the flaky deploy again')], { updatedAt: daysAgo(40) }),
      chat('new', [user('the flaky deploy again')], { updatedAt: daysAgo(1) }),
    );
    const result = (await searchConversations('flaky deploy', { now: NOW }))!;
    expect(result.hits.map((hit) => hit.conversationId)).toEqual(['new', 'old']);
    expect(recencyBoost(NOW, NOW)).toBeCloseTo(2.5);
    expect(recencyBoost(NOW - 7 * 86_400_000, NOW)).toBeCloseTo(1.75);
  });

  it('records each mention as conversation, message and offset', async () => {
    await store(chat('anchors', [user('first line\nthe needle here'), assistant('no'), user('needle and needle')]));
    const hit = (await searchConversations('needle', { now: NOW }))!.hits[0]!;
    expect(hit.mentions.map((mention) => [mention.sessionId, mention.messageIndex, mention.offset])).toEqual([
      ['anchors', 0, 15], ['anchors', 2, 0], ['anchors', 2, 11],
    ]);
  });

  it('searches stored tool calls, not only what was said', async () => {
    await store(chat('tools', [user('run the tests'), assistant('Done.', [
      { responseOffset: 0, event: { kind: 'tool-done', label: '$ pnpm vitest run', id: 't1', output: ['FAIL src/flux-capacitor.test.ts'] } },
    ])]));
    const hit = (await searchConversations('flux-capacitor', { now: NOW }))!.hits[0]!;
    expect(hit.mentions[0]!.messageIndex).toBe(1);
    const doc = (await sessionDoc('tools'))!;
    expect(hit.mentions[0]!.offset).toBeGreaterThanOrEqual(doc.messages[1]!.contentLength);
    expect(snippet(doc.messages[1]!, hit.mentions[0]!)).toContain('assistant (tool call)');
  });

  it('groups branches by conversation, counts a shared message once, titles it from the newest', async () => {
    const shared = [user('the parrot protocol'), assistant('parrot protocol explained')];
    await store(chat('root', shared, { name: 'Old title', updatedAt: daysAgo(5), conversationId: 'root' }));
    await store(chat('fork', [...shared, user('more parrot protocol')], { name: 'New title', updatedAt: daysAgo(1), conversationId: 'root', parentSessionId: 'root' }));
    // The fork holds its own copy of the shared history (it used to be a reference into its parent's).
    expect((await readFile(sessionLogPath('fork'), 'utf8')).split('\n').filter((line) => line.includes('"add"'))).toHaveLength(3);
    const result = (await searchConversations('parrot protocol', { now: NOW }))!;
    expect(result.hits).toHaveLength(1);
    const hit = result.hits[0]!;
    expect(hit.conversationId).toBe('root');
    expect(hit.title).toBe('New title');
    expect(hit.sessionId).toBe('fork');
    expect(hit.mentions.map((mention) => [mention.sessionId, mention.messageIndex])).toEqual([['fork', 0], ['fork', 1], ['fork', 2]]);
  });

  it('leaves out blank chats and the excluded conversation', async () => {
    await store(
      chat('blank', []),
      chat('mine', [user('banana split')]),
      chat('theirs', [user('banana split')]),
    );
    const result = (await searchConversations('banana', { now: NOW, excludeConversationId: 'mine' }))!;
    expect(result.hits.map((hit) => hit.conversationId)).toEqual(['theirs']);
  });

  it('groups as readState reads: an old status is active, and folded branches are no conversation', async () => {
    await store(
      chat('old', [user('plum')], { status: 'open' } as unknown as Partial<HarnessSession>),
      chat('folded', [user('plum')], { foldedInto: 'old' } as Partial<HarnessSession>),
    );
    const groups = await conversationGroups();
    expect(groups.map((group) => group.id)).toEqual(['old']);
    expect(groups[0]!.newest.status).toBe('active');
  });

  it('filters by since', async () => {
    await store(chat('old', [user('kiwi')], { updatedAt: daysAgo(10) }), chat('new', [user('kiwi')], { updatedAt: daysAgo(1) }));
    const result = (await searchConversations('kiwi', { now: NOW, sinceMs: NOW - 2 * 86_400_000 }))!;
    expect(result.hits.map((hit) => hit.conversationId)).toEqual(['new']);
  });
});

describe('titles, phrase mentions and the merged numbering', () => {
  it('ranks a conversation titled with the query first, then a title holding every word, then body mentions', async () => {
    const many = Array.from({ length: 30 }, (_, index) => user(`prod deployment step ${index}`));
    await store(
      chat('busy', many, { name: 'Release notes', updatedAt: daysAgo(0) }),
      chat('words', [user('nothing here')], { name: 'Deployment for prod, take two', updatedAt: daysAgo(20) }),
      chat('named', [user('ship it'), assistant('prod is up; the deployment finished')], { name: 'Prod  Deployment', updatedAt: daysAgo(9) }),
    );
    const result = (await searchConversations('prod deployment', { now: NOW }))!;
    expect(result.hits.map((hit) => [hit.conversationId, hit.titleMatch])).toEqual([['named', 'exact'], ['words', 'words'], ['busy', undefined]]);
    // Found by its title alone: no mentions, still a hit.
    expect(result.hits[1]!.mentions).toEqual([]);
    expect(mentionCount(result.hits[1]!, 2)).toBe('no mentions in its messages');
    expect(titleMatch('prod-deployment', parseQuery('Prod Deployment')!)).toBe('exact');
    expect(titleMatch('Production', parseQuery('prod deployment')!)).toBeUndefined();
  });

  it('counts and shows only phrase matches when there are any, and says which it counted', async () => {
    await store(chat('mixed', [
      assistant('the background job and earlier work, started in a turn'),
      assistant('background work, an earlier turn, you started it'),
      user('[ClikCode] Background work you started in an earlier turn was stopped.'),
      assistant('ok'),
      user('[ClikCode] Background work you started in an earlier turn was stopped again.'),
    ]), chat('words-only', [user('work you started in the background, an earlier turn')]));
    const result = (await searchConversations('Background work you started in an earlier turn', { now: NOW }))!;
    const [hit, words] = result.hits;
    expect(hit!.conversationId).toBe('mixed');
    expect(hit!.mentions.map((mention) => mention.position)).toEqual([2, 4]);
    expect(hit!.mentions.every((mention) => mention.exact)).toBe(true);
    expect(mentionCount(hit!, 8)).toBe('2 mentions of the phrase');
    const snippets = hitSnippets(hit!);
    expect(snippets).toEqual([
      '@mixed:2 user: [ClikCode] Background work you started in an earlier turn was stopped.',
      '@mixed:4 user: [ClikCode] Background work you started in an earlier turn was stopped again.',
    ]);
    expect(mentionCount(words!, 8)).toBe('1 message with all the words (not the phrase)');
  });

  it('searches one conversation when asked', async () => {
    await store(chat('a', [user('kumquat')]), chat('b', [user('kumquat'), user('kumquat again')]));
    const result = (await searchConversations('kumquat', { now: NOW, conversationId: 'b' }))!;
    expect(result.hits.map((hit) => [hit.conversationId, hit.mentions.length])).toEqual([['b', 2]]);
    expect(result.searched).toBe(1);
  });

  it('numbers a forked conversation once: the newest chat first, then what other branches add', async () => {
    const shared = [user('start the quokka plan'), assistant('quokka plan started'), user('step two'), assistant('done two'), user('step three'), assistant('done three')];
    await store(chat('trunk', [...shared, user('trunk quokka ending')], { conversationId: 'trunk', updatedAt: daysAgo(5) }));
    await store(chat('side', [...shared.slice(0, 4), user('side quokka idea'), assistant('side done')], { conversationId: 'trunk', parentSessionId: 'trunk', updatedAt: daysAgo(1) }));
    const group = (await conversationGroups()).find((item) => item.id === 'trunk')!;
    const view = await conversationView(group);
    // The newest chat (side) is the main line; trunk adds its own last three.
    expect(view.mainLength).toBe(6);
    expect(view.entries.map((entry) => `${entry.sessionId}:${entry.index}`)).toEqual(['side:0', 'side:1', 'side:2', 'side:3', 'side:4', 'side:5', 'trunk:4', 'trunk:5', 'trunk:6']);
    expect(view.entries[6]!.forkAfter).toBe(3);
    expect(view.positions.get('trunk')).toEqual([0, 1, 2, 3, 6, 7, 8]);
    const hit = (await searchConversations('quokka', { now: NOW }))!.hits[0]!;
    expect(hit.mentions.map((mention) => [mention.position, mention.sessionId, mention.messageIndex])).toEqual([
      [0, 'side', 0], [1, 'side', 1], [4, 'side', 4], [8, 'trunk', 6],
    ]);
    // Unchanged files: the same view, not rebuilt.
    expect(await conversationView(group)).toBe(view);
  });
});

describe('the transcript cache', () => {
  it('reads a transcript once while its file is unchanged, and again when it changes', async () => {
    // Adapted 2026-12-23: a search kept what it read here, which held every conversation in memory at once. It reads
    // each one as it is on disk now (`what a search holds`); a read of one conversation (sessionDoc) is cached.
    await store(chat('cached', [user('mango')]));
    await sessionDoc('cached');
    const built = corpusBuilds();
    await sessionDoc('cached');
    expect(corpusBuilds()).toBe(built);
    // Changed on disk by another process: new size and mtime.
    const path = sessionFilePath('cached');
    const file = JSON.parse(await readFile(path, 'utf8'));
    file.messages.push({ role: 'user', content: 'papaya' });
    await writeFile(path, JSON.stringify(file));
    const hit = (await searchConversations('papaya', { now: NOW }))!.hits[0];
    expect(hit?.conversationId).toBe('cached');
    expect((await sessionDoc('cached'))!.messages.map((message) => message.text)).toEqual(['mango', 'papaya']);
    expect(corpusBuilds()).toBe(built + 1);
  });

  it('holds transcripts up to a character budget, dropping the least recently used', async () => {
    await store(chat('lru-a', [user('a'.repeat(40))]), chat('lru-b', [user('b'.repeat(40))]), chat('lru-c', [user('c'.repeat(40))]));
    setCorpusCacheCharsForTests(100);
    try {
      await sessionDoc('lru-a');
      await sessionDoc('lru-b');
      await sessionDoc('lru-a');
      await sessionDoc('lru-c');
      expect(corpusCacheSize()).toEqual({ docs: 2, chars: 80, views: 0 });
      // `a` was used after `b`, so `b` went: reading `a` again builds nothing.
      const built = corpusBuilds();
      await sessionDoc('lru-a');
      expect(corpusBuilds()).toBe(built);
      await sessionDoc('lru-b');
      expect(corpusBuilds()).toBe(built + 1);
    } finally { setCorpusCacheCharsForTests(32 * 1024 * 1024); }
  });

  it('matches without regard to case and points at the original text', async () => {
    await store(chat('cased', [user('We Deployed the KIWI build')]));
    const hit = (await searchConversations('kiwi build', { now: NOW }))!.hits[0];
    expect(hit?.conversationId).toBe('cased');
    const mention = hit!.mentions[0]!;
    expect('We Deployed the KIWI build'.slice(mention.offset, mention.offset + mention.length)).toBe('KIWI build');
  });

  it('notices a change by mtime even at the same size', async () => {
    await store(chat('same-size', [user('alpha one')]));
    await sessionDoc('same-size');
    // The chat's message log, edited in place (layout adapted 2026-10-20: it was `<id>.json`).
    const path = sessionLogPath('same-size');
    await writeFile(path, (await readFile(path, 'utf8')).replace('alpha one', 'omega one'));
    const later = new Date(Date.now() + 5000);
    await utimes(path, later, later);
    expect((await sessionDoc('same-size'))!.messages[0]!.text).toBe('omega one');
  });

  it('keys a fork on its own files only: it holds its own copy', async () => {
    // Adapted 2026-10-20: a fork was a reference into its parent's file, so the parent's file was
    // part of its key. In the message log a fork holds its own copy and the parent's changes are not its.
    const shared = [user('alpha one'), assistant('beta two')];
    await store(chat('parent', shared, { conversationId: 'parent' }));
    await store(chat('child', [...shared, user('gamma')], { conversationId: 'parent', parentSessionId: 'parent' }));
    await sessionDoc('child');
    const built = corpusBuilds();
    await sessionDoc('child');
    expect(corpusBuilds()).toBe(built);
    const later = new Date(Date.now() + 5000);
    await utimes(sessionLogPath('parent'), later, later);
    expect((await sessionDoc('child'))!.messages.map((message) => message.text)).toEqual(['alpha one', 'beta two', 'gamma']);
    expect(corpusBuilds()).toBe(built);
    await utimes(sessionLogPath('child'), later, later);
    await sessionDoc('child');
    expect(corpusBuilds()).toBe(built + 1);
  });
});

describe('what a search holds', () => {
  it('reads each chat a message at a time and keeps none of it: no parsed log, no cached text', async () => {
    await store(
      chat('hold-a', [user('the walrus plan'), assistant('walrus plan ready')]),
      chat('hold-b', [user('walrus again')]),
      chat('hold-c', [user('nothing here')]),
    );
    // Storing them read their logs in this process: a search starts from none.
    resetChatLogCache();
    resetCorpusCache();
    const fullReads = chatLogStats().fullReads;
    const result = (await searchConversations('walrus', { now: NOW }))!;
    expect(result.hits.map((hit) => [hit.conversationId, hit.mentions.length])).toEqual([['hold-a', 2], ['hold-b', 1]]);
    // 2026-12-23: a search kept every conversation it looked through in memory twice, its parsed log
    // (chat-log.ts) and its text (corpus.ts), until the MCP server ran out of heap mid-call ("Connection closed").
    expect(chatLogStats().fullReads).toBe(fullReads);
    for (const id of ['hold-a', 'hold-b', 'hold-c']) expect(cachedChatLog(id)).toBeUndefined();
    expect(corpusCacheSize()).toEqual({ docs: 0, chars: 0, views: 0 });
    // What a result shows of a mention is taken while its message is read.
    expect(result.hits[0]!.mentions[0]!.snippet).toBe('user: the walrus plan');
  });

  it('counts every mention and lists a bounded number of them, with a snippet for each of the first messages', async () => {
    // A query as common as "e" occurs hundreds of millions of times across real conversations; each listed, they filled the heap.
    const many = Array.from({ length: 30 }, (_, index) => user(`${'e '.repeat(100)}message ${index}`));
    await store(chat('common', many), chat('words', [user('alpha and then beta'), user('beta, later alpha')]));
    const hit = (await searchConversations('e', { now: NOW }))!.hits.find((item) => item.conversationId === 'common')!;
    // 102 in each of 30 messages: 100, and the two of "message".
    expect([hit.exactCount, hit.mentionTotal, hit.messageTotal]).toEqual([3060, 3060, 30]);
    // The first MAX_MENTIONS (ten messages' worth), then the first of each message up to the MAX_SNIPPETS-th.
    expect(hit.mentions.length).toBe(MAX_MENTIONS + (MAX_SNIPPETS - Math.ceil(MAX_MENTIONS / 102)));
    expect(hitSnippets(hit, MAX_SNIPPETS).map((line) => line.split(' ')[0])).toEqual(Array.from({ length: MAX_SNIPPETS }, (_, index) => `@common:${index}`));
    expect(mentionCount(hit, 1)).toBe('3060 mentions');
    const words = (await searchConversations('alpha beta', { now: NOW }))!.hits[0]!;
    expect([words.exactCount, words.mentionTotal, words.messageTotal, words.mentions.length]).toEqual([0, 2, 2, 2]);
  });

  it('keeps the views it reads within the same budget as the text they hold', async () => {
    await store(chat('view-a', [user('a'.repeat(60))]), chat('view-b', [user('b'.repeat(60))]), chat('view-c', [user('c'.repeat(60))]));
    setCorpusCacheCharsForTests(100);
    try {
      const groups = await conversationGroups();
      for (const id of ['view-a', 'view-b', 'view-c']) await conversationView(groups.find((group) => group.id === id)!);
      // A view holds its chats' text. Kept by count (32 of them), views held text past the budget the cache keeps.
      expect(corpusCacheSize()).toEqual({ docs: 1, chars: 60, views: 1 });
    } finally { setCorpusCacheCharsForTests(32 * 1024 * 1024); }
  });
});

describe('maskSecrets', () => {
  it('masks keys, tokens, private keys, bearer and JWTs', () => {
    const text = [
      'key sk-ant-api03-abcdefghijklmnopqrstuvwx',
      'gh token ghp_abcdefghijklmnopqrstuvwxyz0123',
      'Authorization: Bearer abc.def-123456789',
      'jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
      'OPENAI_API_KEY=abcd1234efgh5678',
      '"X-Brain-Key: 2c727b912e0c9911b9c4d34f23b439bb"',
      '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA\n-----END OPENSSH PRIVATE KEY-----',
      'AKIAIOSFODNN7EXAMPLE',
    ].join('\n');
    const masked = maskSecrets(text);
    for (const secret of ['abcdefghijklmnopqrstuvwx', 'ghp_abcdef', 'abc.def-123456789', 'eyJhbGci', 'abcd1234efgh5678', '2c727b912e0c', 'b3BlbnNzaC1rZXktdjEAAAAA', 'AKIAIOSFODNN7EXAMPLE']) {
      expect(masked).not.toContain(secret);
    }
    expect(masked).toContain('OPENAI_API_KEY=[secret]');
  });

  it('keeps what only looks key-ish', () => {
    const text = 'commit 3c78a4725f0e9d1c2b3a4f5e6d7c8b9a0f1e2d3c, the token is expired, token: tokenFor(user), password field';
    expect(maskSecrets(text)).toBe(text);
  });

  it('masks every snippet', async () => {
    await store(chat('leaky', [user('use sk-proj-ABCDEFGHIJKLMNOP1234567890 for the canary deploy')]));
    const hit = (await searchConversations('canary', { now: NOW }))!.hits[0]!;
    const doc = (await sessionDoc('leaky'))!;
    const shown = snippet(doc.messages[0]!, hit.mentions[0]!);
    expect(shown).toContain('canary');
    expect(shown).not.toContain('ABCDEFGHIJKLMNOP');
  });
});
