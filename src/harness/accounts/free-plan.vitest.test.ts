import { describe, expect, it } from 'vitest';
import { localHarnessForCommand } from '@clikcode/router/ai-local-harness';
import { freePlanModels, planIsFree } from './free-plan.js';
import { opencodeVerboseModels } from './opencode-discovery.js';
import { antigravityQuotaReading } from './cli-usage-probes.js';

const harness = (command: string) => localHarnessForCommand(command)!;

describe('which models a free plan runs', () => {
  it('knows a free plan by the name its vendor gives it', () => {
    for (const name of ['Free', 'KIRO FREE', 'free_limited_copilot', 'free-tier', 'Free Plan', 'TEAMS_TIER_DEVIN_FREE', 'free']) expect(planIsFree({ name })).toBe(true);
    for (const name of ['Pro', 'plus', 'SuperGrok', 'max', 'Copilot Business']) expect(planIsFree({ name })).toBe(false);
    expect(planIsFree(undefined)).toBe(false);
  });

  it('takes `:free` ids and what the vendor list marks free, on any plan', () => {
    const free = freePlanModels(harness('kilo'), undefined, { models: ['kilo/a:free', 'kilo/kilo-auto/free', 'kilo/paid'], free: ['kilo/kilo-auto/free'] });
    expect([...free].sort()).toEqual(['kilo/a:free', 'kilo/kilo-auto/free']);
  });

  // Command Code, 2026-10-06: its `:free` ids answered "Insufficient credits"
  // at zero credits like any other, so the suffix is not free there.
  it('takes the suffix only where the harness says it means free', () => {
    expect(freePlanModels(harness('command'), undefined, { models: ['inclusionai/ling-3.1-flash:free'] }).size).toBe(0);
  });

  // Cursor, 2026-10-06: a Free account ran only Auto (`default`, the one
  // model AvailableModels does not file as named); the ACP id carries settings.
  it('on Cursor Free, the models the plan names, matched without their settings', () => {
    const models = ['default[]', 'composer-2.5[fast=true]', 'gpt-5.5[context=272k]'];
    expect([...freePlanModels(harness('cursor'), { plan: { name: 'Free', models: ['default'] } }, { models })]).toEqual(['default[]']);
    expect(freePlanModels(harness('cursor'), { plan: { name: 'Pro' } }, { models }).size).toBe(0);
  });

  // Grok, Kiro, Devin, Codex, Copilot list only what the account's plan runs.
  it('on a vendor that lists only the plan\'s models, every listed one when the plan is free', () => {
    expect([...freePlanModels(harness('grok'), { plan: { name: 'Free' } }, { models: ['grok-4.7'] })]).toEqual(['grok-4.7']);
    expect(freePlanModels(harness('grok'), { plan: { name: 'SuperGrok' } }, { models: ['grok-4.7', 'grok-4.6'] }).size).toBe(0);
    // Cursor's list is not the plan's: a free plan alone marks nothing there.
    expect(freePlanModels(harness('cursor'), { plan: { name: 'Free' } }, { models: ['gpt-5.5[]'] }).size).toBe(0);
  });
});

describe('`models --verbose` (OpenCode, Kilo)', () => {
  const block = (id: string, meta: object) => `${id}\n${JSON.stringify(meta, null, 2)}`;
  it('reads every model, and which are free by the vendor\'s flag, else a zero price', () => {
    const printed = [
      block('kilo/kilo-auto/free', { isFree: true, cost: { input: 0, output: 0 } }),
      block('kilo/kilo-auto/balanced', { isFree: false, cost: { input: 0, output: 0 } }),
      block('opencode/big-pickle', { cost: { input: 0, output: 0 } }),
      block('opencode/gpt-6', { cost: { input: 1.25, output: 10 } }),
      block('anthropic/claude-x', {}),
    ].join('\n');
    expect(opencodeVerboseModels(printed)).toEqual({
      models: ['kilo/kilo-auto/free', 'kilo/kilo-auto/balanced', 'opencode/big-pickle', 'opencode/gpt-6', 'anthropic/claude-x'],
      free: ['kilo/kilo-auto/free', 'opencode/big-pickle'],
      modelInfo: {
        'kilo/kilo-auto/free': { cost: { input: 0, output: 0 } },
        'kilo/kilo-auto/balanced': { cost: { input: 0, output: 0 } },
        'opencode/big-pickle': { cost: { input: 0, output: 0 } },
        'opencode/gpt-6': { cost: { input: 1.25, output: 10 } },
      },
    });
  });
});

// Antigravity's fetchAvailableModels, abridged from a free-tier account on
// 2026-10-06: two pools, each named by its families; tool models (no
// display name, no reset) are not a pool.
describe('Antigravity quota pools', () => {
  it('reads one advisory window per reset, the spent one with no fraction', () => {
    const reading = antigravityQuotaReading({
      'gemini-3.6-flash-low': { displayName: 'Gemini 3.6 Flash (Low)', quotaInfo: { remainingFraction: 0.8598712, resetTime: '2026-10-09T13:12:35Z' } },
      'gemini-3.1-pro-high': { displayName: 'Gemini 3.1 Pro (High)', quotaInfo: { remainingFraction: 0.8598712, resetTime: '2026-10-09T13:12:35Z' } },
      'claude-sonnet-4-6': { displayName: 'Claude Sonnet 4.6 (Thinking)', quotaInfo: { remainingFraction: 1, resetTime: '2026-10-13T15:58:46Z' } },
      'gpt-oss-120b-medium': { displayName: 'GPT-OSS 120B (Medium)', quotaInfo: { resetTime: '2026-10-13T15:58:46Z' } },
      chat_23310: { quotaInfo: { remainingFraction: 1 } },
    });
    expect(reading?.label).toBe('Gemini 86% left · Claude/GPT-OSS 0% left');
    expect(reading?.windows.every((window) => window.advisory)).toBe(true);
  });
});
