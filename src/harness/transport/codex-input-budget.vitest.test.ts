import { describe, expect, it } from 'vitest';
import { assertCodexPromptWithinLimit, CODEX_APP_SERVER_INPUT_LIMIT_BYTES, CODEX_PROMPT_HEADROOM_BYTES } from './codex-input-budget.js';

describe('Codex app-server input budget', () => {
  it('reserves room for the notes added after thread take-up', () => {
    expect(CODEX_PROMPT_HEADROOM_BYTES).toBe(16 * 1024);
  });

  it('accepts text at the Codex hard limit and rejects text beyond it before RPC', () => {
    expect(() => assertCodexPromptWithinLimit('x'.repeat(CODEX_APP_SERVER_INPUT_LIMIT_BYTES))).not.toThrow();
    expect(() => assertCodexPromptWithinLimit('x'.repeat(CODEX_APP_SERVER_INPUT_LIMIT_BYTES + 1))).toThrow('exceed Codex’s input limit');
  });
});
