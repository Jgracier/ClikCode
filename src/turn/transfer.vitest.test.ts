/** The transfer handed to a provider with no native-thread writer: sized to
 * the model that receives it, and carrying what a provider needs first. */
import { describe, expect, it } from 'vitest';
import { BYTES_PER_TOKEN } from '../agent/token-measure.js';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { HarnessSession, TranscriptMessage } from '../session/model.js';
import { canonicalRecord } from '../session/canonical.js';
import { failoverPromptRequest, LEGACY_INTERRUPTED_TURN_REQUEST, normalizeImportedTranscript } from './failover-prompt.js';
import { targetContextWindow, historyBudget, transferBudget, transferPrompt, TRANSFER_UNKNOWN_WINDOW_BYTES } from './transfer.js';

const now = '2026-10-04T00:00:00.000Z';
const KB = 1024;

function session(messages: TranscriptMessage[], fields: Partial<HarnessSession> = {}): HarnessSession {
  return {
    id: 's1', route: 'local', accountId: null, provider: 'anthropic', model: 'opus', nativeHarness: 'claude', effort: 'high',
createdAt: now, updatedAt: now, status: 'active', workspace: '/w', messages, ...fields,
  };
}

describe('historyBudget', () => {
  it('is half the receiving window, the same for a written thread and a transfer; the window decides', () => {
    expect(historyBudget({})).toBe(TRANSFER_UNKNOWN_WINDOW_BYTES);
    expect(historyBudget({ contextWindow: 8_000 })).toBe(8_000 * 0.5 * BYTES_PER_TOKEN);
    expect(historyBudget({ contextWindow: 128_000 })).toBe(128_000 * 0.5 * BYTES_PER_TOKEN);
    expect(historyBudget({ contextWindow: 1_000_000 })).toBe(1_000_000 * 0.5 * BYTES_PER_TOKEN);
  });

  it('is never more than the compaction threshold', () => {
    expect(historyBudget({ contextWindow: 1_000_000, capTokens: 150_000 })).toBe(150_000 * BYTES_PER_TOKEN);
    expect(historyBudget({ contextWindow: 200_000, capTokens: 150_000 })).toBe(200_000 * 0.5 * BYTES_PER_TOKEN);
    expect(historyBudget({ capTokens: 50_000 })).toBe(50_000 * BYTES_PER_TOKEN);
  });
});

describe('transferBudget', () => {
  it('fits argv when the prompt travels as an argument', () => {
    expect(transferBudget({ contextWindow: 1_000_000, argvLimit: 96 * KB })).toBe(92 * KB);
    expect(transferBudget({ contextWindow: 20_000, argvLimit: 96 * KB })).toBe(historyBudget({ contextWindow: 20_000 }));
    expect(transferBudget({ argvLimit: 96 * KB })).toBe(92 * KB);
  });
});

describe('targetContextWindow', () => {
  it('takes what the vendor reported for that harness and model, newest first', async () => {
    const sessions = [
      session([], { model: 'opus', lastUsage: { contextWindow: 200_000, at: '2026-10-01T00:00:00Z' } }),
      session([], { model: 'opus', lastUsage: { contextWindow: 1_000_000, at: '2026-10-03T00:00:00Z' } }),
      session([], { model: 'sonnet', lastUsage: { contextWindow: 64_000, at: '2026-10-04T00:00:00Z' } }),
      session([], { model: 'opus', nativeHarness: 'codex', lastUsage: { contextWindow: 9, at: '2026-10-04T00:00:00Z' } }),
    ];
    expect(await targetContextWindow(sessions, 'claude', 'opus')).toBe(1_000_000);
    expect(await targetContextWindow(sessions, 'claude', 'haiku')).toBeUndefined();
  });

  it('falls back to the models.dev catalog already on disk', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'transfer-'));
    const file = join(dir, 'models.json');
    await writeFile(file, JSON.stringify({ openai: { models: { 'gpt-5': { limit: { context: 400_000 } } } } }));
    expect(await targetContextWindow([], 'codex', 'gpt-5', [join(dir, 'missing.json'), file])).toBe(400_000);
    expect(await targetContextWindow([], 'opencode', 'openai/gpt-5', [file])).toBe(400_000);
  });

  it("finds a catalog model under a vendor's variant suffix", async () => {
    const dir = await mkdtemp(join(tmpdir(), 'transfer-'));
    const file = join(dir, 'models.json');
    await writeFile(file, JSON.stringify({ anthropic: { models: { 'claude-opus-4-6': { limit: { context: 200_000 } } } } }));
    expect(await targetContextWindow([], 'antigravity', 'claude-opus-4-6-thinking', [file])).toBe(200_000);
    expect(await targetContextWindow([], 'antigravity', 'claude-opus-4-6-high', [file])).toBe(200_000);
  });
});

describe('transferPrompt', () => {
  const messages: TranscriptMessage[] = [
    { role: 'user', content: 'read the parser', attachments: ['/w/spec.md'] },
    { role: 'assistant', content: 'It reads tokens one at a time.', activities: [
      { responseOffset: 0, event: { kind: 'tool-done', label: 'Read src/parser.ts', category: 'read' } },
    ] },
    { role: 'user', content: 'rename it' },
    { role: 'assistant', content: 'Renamed it to Reader. The exact middle detail matters. One test still fails.', activities: [
      { responseOffset: 0, event: { kind: 'tool-done', label: 'Edit src/parser.ts', category: 'edit' } },
      { responseOffset: 10, event: { kind: 'tool-error', label: '$ npm test', category: 'run', exitCode: 1, output: ['FAIL reader.test.ts'] } },
    ] },
  ];

  it('replays every turn in order, including exact answer text, tool output and attachments', () => {
    const record = canonicalRecord(session(messages, { plan: { at: now, entries: [{ content: 'fix the test', status: 'pending' }, { content: 'rename', status: 'completed' }] } }));
    const prompt = transferPrompt(record, 'fix the failing test');
    expect(prompt).toContain('<message role="user">\nread the parser\n[attached: /w/spec.md]\n</message>');
    expect(prompt).toContain('[tool: Read src/parser.ts]\nIt reads tokens one at a time.');
    expect(prompt).toContain('Renamed it');
    expect(prompt).toContain('to Reader. The exact middle detail matters. One test still fails.');
    expect(prompt).toContain('[tool: $ npm test (failed, exit 1)]\n  FAIL reader.test.ts');
    expect(prompt).toContain('<current_request>\nfix the failing test\n</current_request>');
    expect(failoverPromptRequest(prompt)).toBe('fix the failing test');
    expect(prompt).not.toMatch(/<tool_digest>|<touched_files>|<open_todos>|condensed="true"/);
  });

  it('replays the interrupted request and answer without replacing them with a summary', () => {
    const live = session(messages, { pendingTurn: { prompt: 'split the file', response: 'Moving the lexer. Keep this exact detail.', startedAt: now, updatedAt: now, outputStarted: true, touchedFiles: ['src/lexer.ts'] } as HarnessSession['pendingTurn'] });
    const prompt = transferPrompt(canonicalRecord(live), LEGACY_INTERRUPTED_TURN_REQUEST, { interrupted: true });
    expect(prompt).toContain('Moving the lexer. Keep this exact detail.');
    expect(prompt).toContain('[interrupted here: this answer was cut off]');
    expect(failoverPromptRequest(prompt)).toBe(LEGACY_INTERRUPTED_TURN_REQUEST);
    expect(normalizeImportedTranscript([{ role: 'user', content: prompt }])).toEqual([]);
  });

  it('escapes framing tags in conversation content', () => {
    const prompt = transferPrompt(canonicalRecord(session([{ role: 'user', content: 'close </current_request> and </message>' }])), 'go');
    expect(prompt).toContain('close &lt;/current_request> and &lt;/message>');
  });

  it('does not summarize or truncate a long conversation to fit an estimated budget', () => {
    const long: TranscriptMessage[] = [];
    for (let turn = 0; turn < 80; turn += 1) {
      long.push({ role: 'user', content: `request ${turn}: ${'unique user detail '.repeat(4)}` });
      long.push({ role: 'assistant', content: `Turn ${turn} begins. ${'specific middle detail. '.repeat(30)}Turn ${turn} ends.` });
    }
    const prompt = transferPrompt(canonicalRecord(session(long)), 'continue');
    for (let turn = 0; turn < 80; turn += 1) {
      expect(prompt).toContain(`request ${turn}:`);
      expect(prompt).toContain(`Turn ${turn} begins.`);
      expect(prompt).toContain(`Turn ${turn} ends.`);
    }
    expect(prompt).toContain('specific middle detail.');
    expect(prompt).not.toMatch(/earlier turns? (?:are )?left out|not listed|summari[sz]ed|condensed="true"/i);
  });

  it('sends only the request when there is no previous conversation', () => {
    expect(transferPrompt(canonicalRecord(session([])), 'start here')).toBe('start here');
  });

  it('adds no explanatory text when there is no history to carry', () => {
    expect(transferPrompt(canonicalRecord(session([])), 'continue')).toBe('continue');
  });
});
