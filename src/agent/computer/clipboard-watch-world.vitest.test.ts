/** The browser tests that would catch this are opt-in (CLIKCODE_COMPUTER_SMOKE=1), so a type-check clean-up once dropped the main-world
 * argument and every Copy-button capture read nothing for nine days. This keeps the rule in the ordinary run. */
import { readFile } from 'node:fs/promises';
import { expect, it } from 'vitest';

it('evaluates every copy hook and read in the site\'s own world', async () => {
  const source = await readFile(new URL('./clipboard-watch.ts', import.meta.url), 'utf8');
  const calls = [...source.matchAll(/page\.evaluate\(([\s\S]*?)\)(?:\.catch|;)/g)].map(m => m[0]);
  expect(calls.length).toBeGreaterThanOrEqual(6);
  for (const call of calls) expect(call).toContain('MAIN_WORLD');
});
