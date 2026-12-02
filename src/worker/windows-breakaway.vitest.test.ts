import { describe, expect, it } from 'vitest';
import { breakawayAssemblyPath, breakawayLaunch, breakawayLauncherScript, inSshSession, windowsArgument, windowsCommandLine } from './windows-breakaway.js';

/** CommandLineToArgvW's reading of one argument (the rules the C runtime and Node on Windows use). */
function readBack(quoted: string): string {
  let out = '';
  let inQuotes = false;
  let backslashes = 0;
  for (const character of quoted) {
    if (character === '\\') { backslashes += 1; continue; }
    if (character === '"') {
      out += '\\'.repeat(Math.floor(backslashes / 2));
      if (backslashes % 2 === 1) out += '"';
      else inQuotes = !inQuotes;
      backslashes = 0;
      continue;
    }
    out += '\\'.repeat(backslashes) + character;
    backslashes = 0;
    if (!inQuotes && /\s/.test(character)) throw new Error(`unquoted space in ${quoted}`);
  }
  return out + '\\'.repeat(backslashes);
}

describe('windowsArgument', () => {
  it('leaves plain arguments alone', () => {
    expect(windowsArgument('--worker')).toBe('--worker');
    expect(windowsArgument('C:\\Program Files\\x')).toBe('"C:\\Program Files\\x"');
    expect(windowsArgument('C:\\tools\\node.exe')).toBe('C:\\tools\\node.exe');
  });
  it('quotes the empty argument', () => {
    expect(windowsArgument('')).toBe('""');
  });
  it.each([
    'a b', 'say "hi"', 'C:\\dir with space\\', 'trailing\\\\', 'x\\"y', '\\\\"', 'tab\there', '"', 'a\\b c',
  ])('reads back exactly: %j', (argument) => {
    expect(readBack(windowsArgument(argument))).toBe(argument);
  });
  it('joins a command line', () => {
    expect(windowsCommandLine('C:\\Program Files\\nodejs\\node.exe', ['C:\\c\\cli.js', 'worker', 'a b']))
      .toBe('"C:\\Program Files\\nodejs\\node.exe" C:\\c\\cli.js worker "a b"');
  });
});

describe('breakawayLaunch', () => {
  const base = { execPath: 'C:\\node\\node.exe', stateDirectory: 'C:\\Users\\u\\.clikcode', stderrFile: 'C:\\log\\start.log' };

  it('applies only on Windows inside an SSH session', () => {
    expect(inSshSession({})).toBe(false);
    expect(inSshSession({ SSH_CONNECTION: '1.2.3.4 5 6.7.8.9 22' })).toBe(true);
    expect(inSshSession({ SSH_CLIENT: '1.2.3.4 5 22' })).toBe(true);
    expect(breakawayLaunch(['w'], { ...base, platform: 'linux', env: { SSH_CONNECTION: 'x' } })).toBeUndefined();
    expect(breakawayLaunch(['w'], { ...base, platform: 'win32', env: {} })).toBeUndefined();
  });

  it('hands the launcher its inputs in the environment, keeping the rest', () => {
    const launch = breakawayLaunch(['C:\\c\\cli.js', 'worker', 'a b'], { ...base, platform: 'win32', env: { SSH_CONNECTION: 'x', PATH: 'C:\\bin' } });
    expect(launch?.command).toBe('powershell.exe');
    expect(launch?.args.slice(0, -1)).toEqual(['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand']);
    expect(Buffer.from(launch!.args.at(-1)!, 'base64').toString('utf16le')).toBe(breakawayLauncherScript);
    expect(launch?.env).toMatchObject({
      SSH_CONNECTION: 'x', PATH: 'C:\\bin',
      CLIKCODE_BREAKAWAY_COMMAND: 'C:\\node\\node.exe C:\\c\\cli.js worker "a b"',
      CLIKCODE_BREAKAWAY_STDERR: 'C:\\log\\start.log',
      CLIKCODE_BREAKAWAY_ASSEMBLY: breakawayAssemblyPath(base.stateDirectory),
    });
    expect(launch?.env.CLIKCODE_BREAKAWAY_SOURCE).toContain('CREATE_BREAKAWAY_FROM_JOB');
  });

  it('removes its inputs before starting the worker', () => {
    for (const name of ['COMMAND', 'STDERR', 'ASSEMBLY', 'SOURCE']) {
      expect(breakawayLauncherScript.indexOf(`Env:CLIKCODE_BREAKAWAY_${name}`)).toBeLessThan(breakawayLauncherScript.indexOf('::Start('));
    }
  });

  it('keeps one compiled copy per version of its code', () => {
    expect(breakawayAssemblyPath('/s')).toMatch(/\/s\/bin\/breakaway-[0-9a-f]{12}\.dll$/);
  });
});
