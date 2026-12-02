import { describe, expect, it } from 'vitest';
import { isWindowsOs, powershell, psQuote, remoteShell } from './shell.js';
import { reportingExit, scriptResult, sshArgv } from './ssh.js';

const decode = (command: string): string => Buffer.from(command.split(' ').pop()!, 'base64').toString('utf16le');

describe('PowerShell scripts', () => {
  it('are sent as one encoded word, never quoted for a shell', () => {
    const command = remoteShell(powershell(`Write-Output 'it''s "ok"'; $x = 1`));
    expect(command.startsWith('powershell -NoProfile -NonInteractive')).toBe(true);
    expect(command.split(' ').pop()).toMatch(/^[A-Za-z0-9+/=]+$/);
    expect(decode(command)).toBe(`Write-Output 'it''s "ok"'; $x = 1`);
  });
  it('run under a runner that reads the script from stdin and says how it ended', () => {
    const runner = decode(reportingExit(powershell('Write-Output 1')));
    expect(runner).toContain('OpenStandardInput');
    expect(runner).toContain('__clikcode_exit=');
    expect(runner).not.toContain('Write-Output 1');
  });
  it('go to ssh as the last argument', () => {
    expect(sshArgv('u@h', powershell('Get-Date')).at(-1)).toMatch(/^powershell /);
  });
  it('read the exit mark the runner prints like the sh form does', () => {
    expect(scriptResult(0, 'a\r\n', '__clikcode_exit=6\r\n').code).toBe(6);
  });
});

describe('psQuote', () => {
  it('doubles single quotes and expands nothing', () => {
    expect(psQuote(`a'b $env:X "q"`)).toBe(`'a''b $env:X "q"'`);
  });
  it('refuses NUL', () => { expect(() => psQuote('a\0b')).toThrow(); });
});

describe('isWindowsOs', () => {
  it('knows Tailscale and probe names', () => {
    expect(isWindowsOs('windows')).toBe(true);
    expect(isWindowsOs('Windows_NT')).toBe(true);
    expect(isWindowsOs('macOS')).toBe(false);
    expect(isWindowsOs(undefined)).toBe(false);
  });
});
