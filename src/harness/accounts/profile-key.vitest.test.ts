import { describe, expect, it } from 'vitest';

import { supportsKeyPaste } from './profile-key.js';
import { allLocalHarnesses } from '@clikcode/router/ai-local-harness';
import { loginKinds } from '../../service/accounts.js';

describe('one predicate for pasting a key', () => {
  it('a harness offers a key exactly where there is somewhere for it to go, and the service says the same', () => {
    for (const harness of allLocalHarnesses()) {
      expect(loginKinds(harness).includes('api-key'), harness.command).toBe(supportsKeyPaste(harness));
      // Declaring api-key sign-in with nowhere to put the key is the lie this predicate retired.
      if (harness.localAuth.includes('api-key')) expect(supportsKeyPaste(harness), harness.command).toBe(true);
    }
  });
});
