import { describe, expect, it } from 'vitest';
import { breakawayHelperPath, breakawayHelperSource, breakawayLaunch, inSshSession, windowsArgument, windowsCommandLine } from './windows-breakaway.js';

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
  const argv = ['C:\\c\\cli.js', 'worker', 'a b'];
  const env = { SSH_CONNECTION: 'x', PATH: 'C:\\bin' };
  const helper = breakawayHelperPath(base.stateDirectory);

  it('applies only on Windows inside an SSH session', () => {
    expect(inSshSession({})).toBe(false);
    expect(inSshSession({ SSH_CONNECTION: '1.2.3.4 5 6.7.8.9 22' })).toBe(true);
    expect(inSshSession({ SSH_CLIENT: '1.2.3.4 5 22' })).toBe(true);
    expect(breakawayLaunch(['w'], { ...base, platform: 'linux', env: { SSH_CONNECTION: 'x' }, exists: () => true })).toBeUndefined();
    expect(breakawayLaunch(['w'], { ...base, platform: 'win32', env: {}, exists: () => true })).toBeUndefined();
  });

  it('runs the compiled helper directly, its inputs in the environment and the rest kept', () => {
    const launch = breakawayLaunch(argv, { ...base, platform: 'win32', env, exists: (path) => path === helper });
    expect(launch).toEqual({
      command: helper, args: [],
      env: { ...env, CLIKCODE_BREAKAWAY_COMMAND: 'C:\\node\\node.exe C:\\c\\cli.js worker "a b"', CLIKCODE_BREAKAWAY_STDERR: 'C:\\log\\start.log' },
    });
  });

  it('starts nothing through a helper that is not installed', () => {
    expect(breakawayLaunch(argv, { ...base, platform: 'win32', env, exists: () => false })).toBeUndefined();
  });

  it('has the helper remove every input before the worker starts', () => {
    const source = breakawayHelperSource;
    expect(source).toContain('CREATE_BREAKAWAY_FROM_JOB');
    for (const name of ['COMMAND', 'STDERR']) expect(source).toContain(`"CLIKCODE_BREAKAWAY_${name}"`);
    expect(source).toMatch(/foreach \(string name in new string\[\] \{[^}]*\}\) Environment\.SetEnvironmentVariable\(name, null\)/);
  });

  it('keeps one compiled copy per version of its code', () => {
    expect(breakawayHelperPath('/s')).toMatch(/\/s\/bin\/breakaway-[0-9a-f]{12}\.exe$/);
  });
});
