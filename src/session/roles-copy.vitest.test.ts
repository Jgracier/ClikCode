import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// ClikDeploy keeps this file byte for byte (apps/web/src/lib/assistant/roles.ts) and pins the same digest
// (lib/assistant/__tests__/roles-copy.vitest.test.ts). Changing the roles: change this file, copy it there, and update the digest in both.
const ROLES_SHA256 = '031aa2d95c6a8cac63c542bd7bf1fe2be0d8d9fb52a4c4f4381b0a84f216447b';

describe('roles.ts', () => {
  it('is the copy ClikDeploy holds', () => {
    const text = readFileSync(fileURLToPath(new URL('./roles.ts', import.meta.url)));
    expect(createHash('sha256').update(text).digest('hex')).toBe(ROLES_SHA256);
  });
});
