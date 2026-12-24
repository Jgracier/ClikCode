import { describe, expect, it } from 'vitest';
import { modelSelectionKey, sessionDisplayModel } from './reported-model.js';
import type { HarnessSession } from './model.js';

describe('model reports belong to the selection that ran', () => {
  const codex = { route: 'local', provider: 'openai', nativeHarness: 'codex', accountId: 'a', model: 'gpt-6.2-sol' } as const;
  const claude = { ...codex, provider: 'anthropic', nativeHarness: 'claude', model: 'opus' } as const;
  const report = (selection: typeof codex | typeof claude, model: string): HarnessSession['reported'] => ({
    at: '2026-12-24T10:30:00.000Z', model, modelSelection: modelSelectionKey(selection),
  });

  it('shows the selected model after switching providers, including old on-disk records', () => {
    expect(sessionDisplayModel({ ...codex, reported: report(claude, 'opus') })).toBe('gpt-6.2-sol');
    expect(sessionDisplayModel({ ...codex, reported: { at: '', model: 'opus' } })).toBe('gpt-6.2-sol');
  });

  it('honors a substitution only while the configuration it describes is selected', () => {
    const reported = report(codex, 'gpt-6.2-other');
    expect(sessionDisplayModel({ ...codex, reported })).toBe('gpt-6.2-other');
    expect(sessionDisplayModel({ ...codex, model: 'gpt-6.2-new', reported })).toBe('gpt-6.2-new');
    expect(sessionDisplayModel({ ...codex, accountId: 'b', reported })).toBe('gpt-6.2-sol');
  });
});
