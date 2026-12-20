import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// ClikDeploy keeps this file byte for byte (apps/web/src/lib/assistant/roles.ts) and pins the same digest
// (lib/assistant/__tests__/roles-copy.vitest.test.ts). Changing the roles: change this file, copy it there, and update the digest in both.
const ROLES_SHA256 = '7353a74c24e024c268741ad640dca8cf97dc9647346f9b2519f843873d0cc871';

describe('roles.ts', () => {
  it('is the copy ClikDeploy holds', () => {
    const text = readFileSync(fileURLToPath(new URL('./roles.ts', import.meta.url)));
    expect(createHash('sha256').update(text).digest('hex')).toBe(ROLES_SHA256);
  });
});
