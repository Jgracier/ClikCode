import { describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { classifyRouteFailure, holdRoute, parseRoutes, resetAfter, routeCooldowns } from './route-plan.js';

describe('which failures move a run to the next route', () => {
  it.each([
    ['API Error: 429 {"error":{"type":"rate_limit_error","message":"Too many requests"}}', 429],
    ['You have hit your usage limit. Your limit resets in 40 minutes.', undefined],
    ['402 insufficient credit balance for this model', 402],
    ['claude-sonnet-5-5 has no provider that can serve it right now. Retry shortly.', 529],
  ])('a limit: %s', (text, status) => expect(classifyRouteFailure(text, status)).toBe('limit'));
  it.each([
    ['The model glm-9 is not available on this account.', undefined],
    ['model_not_found: no provider serves qwen-x', 404],
    ["There's an issue with the selected model (deepseek-v4-flash). It may not exist or you may not have access to it. Run --model to pick a different model.", undefined],
  ])('a model that is not served: %s', (text, status) => expect(classifyRouteFailure(text, status)).toBe('not-served'));
  it.each([
    'API Error: 500 internal error from the upstream provider',
    'Invalid MCP configuration: server clikcode failed to start',
    'ECONNREFUSED 127.0.0.1:9',
  ])('a real fault stays a fault: %s', text => expect(classifyRouteFailure(text)).toBe('fault'));
});

describe('when a limited route can be tried again', () => {
  const now = Date.parse('2026-12-12T12:00:00Z');
  it('uses the vendor\'s own hint, else a window by kind', () => {
    expect(resetAfter('retry-after: 90', 'limit', now)).toBe(now + 90_000);
    expect(resetAfter('limit resets in 40 minutes', 'limit', now)).toBe(now + 40 * 60_000);
    expect(resetAfter('429 too many requests', 'limit', now)).toBe(now + 2 * 60_000);
    expect(resetAfter('overloaded, retry shortly', 'limit', now)).toBe(now + 2 * 60_000);
    expect(resetAfter('usage limit reached', 'limit', now)).toBe(now + 30 * 60_000);
    expect(resetAfter('model not served', 'not-served', now)).toBe(now + 30 * 60_000);
  });
  it('holds a route until its reset and forgets it after', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'route-hold-'));
    await holdRoute(dir, 'gateway:m1', 'limit', now + 60_000, now);
    expect(Object.keys(await routeCooldowns(dir, now))).toEqual(['gateway:m1']);
    expect(await routeCooldowns(dir, now + 61_000)).toEqual({});
    await fs.rm(dir, { recursive: true, force: true });
  });
});

describe('the routes file', () => {
  it('reads an ordered list and refuses anything else', () => {
    expect(parseRoutes('[{"kind":"gateway","model":"claude-sonnet-5-5"},{"kind":"subscription"}]')).toEqual([{ kind: 'gateway', model: 'claude-sonnet-5-5' }, { kind: 'subscription' }]);
    expect(() => parseRoutes('[]')).toThrow(/at least one/);
    expect(() => parseRoutes('[{"kind":"gateway"}]')).toThrow(/Route 1/);
    expect(() => parseRoutes('[{"kind":"gateway","model":"a"},{"kind":"gateway","model":"a"}]')).toThrow(/twice/);
  });
});
