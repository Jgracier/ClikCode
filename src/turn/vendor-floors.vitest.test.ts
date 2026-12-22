import { describe, expect, it } from 'vitest';
import { knownVendorMeasures, rememberVendorMeasure } from './vendor-floors.js';

describe('vendor measures', () => {
  it('keeps the highest floor and the smallest window a routed model reported', async () => {
    await rememberVendorMeasure('copilot-t', 'auto', 'c1', { floor: 20_000, window: 922_000 });
    await rememberVendorMeasure('copilot-t', 'auto', 'c1', { window: 272_000 });
    await rememberVendorMeasure('copilot-t', 'auto', 'c1', { window: 922_000, floor: 18_000 });
    await rememberVendorMeasure('copilot-t', 'auto', 'c2', { window: 400_000 });
    expect(knownVendorMeasures('copilot-t', 'auto')).toEqual({ floor: 20_000, window: 272_000 });
  });

  it('does not lend one model\'s window to a model never measured', async () => {
    await rememberVendorMeasure('copilot-u', 'gpt-a', 'c1', { floor: 15_000, window: 128_000 });
    expect(knownVendorMeasures('copilot-u', 'gpt-b')).toEqual({ floor: 15_000 });
  });

  it('keeps where the vendor compacted by itself: each conversation its lowest, the model the median of them', async () => {
    await rememberVendorMeasure('claude-t', 'opus', 'c1', { trigger: 437_192 });
    await rememberVendorMeasure('claude-t', 'opus', 'c1', { trigger: 367_114 });
    await rememberVendorMeasure('claude-t', 'opus', 'c1', { trigger: 369_000 });
    await rememberVendorMeasure('claude-t', 'opus', 'c2', { trigger: 364_510 });
    await rememberVendorMeasure('claude-t', 'opus', 'c3', { trigger: 970_000 });
    expect(knownVendorMeasures('claude-t', 'opus').trigger).toBe(367_114);
    // Another model's point says nothing about this one.
    expect(knownVendorMeasures('claude-t', 'sonnet').trigger).toBeUndefined();
  });
});
