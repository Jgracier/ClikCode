import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { allLocalHarnesses } from '@clikcode/router/ai-local-harness';

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return /\.ts$/.test(name) && !/\.(?:vitest\.)?test\.ts$/.test(name) ? [readFileSync(path, 'utf8')] : [];
  });
}

describe('declared native operations', () => {
  it('every operation a harness declares is read by something: a declared-but-unread flag is a lie about what ClikCode does', () => {
    const code = sources(join(__dirname, '..'));
    const declared = new Set(allLocalHarnesses().flatMap((harness) => harness.nativeOperations ?? []));
    expect(declared.size).toBeGreaterThan(0);
    for (const operation of declared) {
      expect(code.some((text) => text.includes(`nativeOperations?.includes('${operation}')`)), operation).toBe(true);
    }
  });
});
