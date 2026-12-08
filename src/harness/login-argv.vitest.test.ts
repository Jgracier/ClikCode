import { describe, expect, it } from 'vitest';
import { withLoginArgv } from './login-argv.js';
import type { AiLocalHarnessDefinition } from './definition.js';

const codex = { command: 'codex', loginArgv: ['login'], loginRemoteArgv: ['login', '--device-auth'] } as unknown as AiLocalHarnessDefinition;

describe('withLoginArgv', () => {
  it('its own sign-in keeps the device form for plain SSH; a different command does not inherit it', () => {
    expect(withLoginArgv(codex, codex.loginArgv!).loginRemoteArgv).toEqual(['login', '--device-auth']);
    const other = withLoginArgv(codex, ['auth', 'connect', 'x']);
    expect(other.loginArgv).toEqual(['auth', 'connect', 'x']);
    expect(other.loginRemoteArgv).toBeUndefined();
  });
});
