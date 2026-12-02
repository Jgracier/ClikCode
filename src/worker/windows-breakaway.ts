/** Starting a session worker on Windows from inside an SSH session so that
 * it outlives the session.
 *
 * Windows OpenSSH puts every process a session starts into a job object that
 * is killed when the session ends. A worker spawned there, even detached, is
 * in that job: when the connection that started it closes (a window on
 * another machine reconnecting, restarting for a new build, a network drop,
 * the bridge retiring for an update) the worker is killed mid-turn without a
 * word. MEASURED 2026-12-02 on DESKTOP-EIPNOC6: two workers died that way
 * with a turn running, each the instant its bridge's session closed. Of three
 * test processes started in one session, a detached `spawn` died with it;
 * CreateProcess with CREATE_BREAKAWAY_FROM_JOB and a WMI-created process both
 * lived on (the session's job allows breakaway).
 *
 * Node cannot ask for CREATE_BREAKAWAY_FROM_JOB, so a short PowerShell
 * launcher makes the call: it inherits this process's environment and folder,
 * as a direct spawn would, and hands the worker's stderr to the start log.
 * The C# it calls is compiled once per version of it, into ClikCode's own
 * folder, because compiling it takes seconds on a slow machine.
 *
 * The Linux counterpart is own-scope.ts userManagerLaunch: the same "a worker
 * started from SSH must not belong to the session" problem, solved by the
 * user's systemd manager starting it. */
import { createHash } from 'node:crypto';
import { join } from 'node:path';

const BREAKAWAY_SOURCE = `using System;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
public static class ClikCodeBreakaway {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct StartupInfo {
    public int cb; public string lpReserved, lpDesktop, lpTitle;
    public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
    public short wShowWindow, cbReserved2; public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct ProcessInformation { public IntPtr hProcess, hThread; public int dwProcessId, dwThreadId; }
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern bool CreateProcess(string application, string commandLine, IntPtr processAttributes, IntPtr threadAttributes,
    bool inheritHandles, uint flags, IntPtr environment, string directory, ref StartupInfo startup, out ProcessInformation info);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool SetHandleInformation(IntPtr handle, uint mask, uint flags);
  [DllImport("kernel32.dll")]
  static extern bool CloseHandle(IntPtr handle);
  const uint CREATE_NEW_PROCESS_GROUP = 0x00000200, CREATE_BREAKAWAY_FROM_JOB = 0x01000000, CREATE_NO_WINDOW = 0x08000000;
  const int STARTF_USESTDHANDLES = 0x100;
  const uint HANDLE_FLAG_INHERIT = 1;
  /** Starts commandLine outside this process's job, stderr to stderrPath (none: discarded); its pid. */
  public static int Start(string commandLine, string stderrPath) {
    StartupInfo startup = new StartupInfo();
    startup.cb = Marshal.SizeOf(startup);
    FileStream stderr = null;
    if (!String.IsNullOrEmpty(stderrPath)) {
      stderr = new FileStream(stderrPath, FileMode.Create, FileAccess.Write, FileShare.ReadWrite | FileShare.Delete);
      IntPtr handle = stderr.SafeFileHandle.DangerousGetHandle();
      if (!SetHandleInformation(handle, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT)) throw new Win32Exception(Marshal.GetLastWin32Error());
      startup.dwFlags = STARTF_USESTDHANDLES;
      startup.hStdError = handle;
    }
    try {
      ProcessInformation info;
      if (!CreateProcess(null, commandLine, IntPtr.Zero, IntPtr.Zero, stderr != null,
          CREATE_BREAKAWAY_FROM_JOB | CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP, IntPtr.Zero, null, ref startup, out info))
        throw new Win32Exception(Marshal.GetLastWin32Error());
      CloseHandle(info.hThread);
      CloseHandle(info.hProcess);
      return info.dwProcessId;
    } finally {
      if (stderr != null) stderr.Dispose();
    }
  }
}
`;

/** The variables the launcher reads its inputs from; it removes them before
 * the worker starts, so the worker's environment is exactly this process's. */
const COMMAND_VARIABLE = 'CLIKCODE_BREAKAWAY_COMMAND';
const STDERR_VARIABLE = 'CLIKCODE_BREAKAWAY_STDERR';
const ASSEMBLY_VARIABLE = 'CLIKCODE_BREAKAWAY_ASSEMBLY';
const SOURCE_VARIABLE = 'CLIKCODE_BREAKAWAY_SOURCE';

/** Loads the compiled launcher, compiling it first if this version has not
 * been (to a file of its own, then renamed into place, so two windows doing
 * it at once never load half a file), then starts the command. Any failure
 * exits non-zero, and the caller starts the worker directly instead. */
const LAUNCHER_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  `$command = $env:${COMMAND_VARIABLE}; $stderr = $env:${STDERR_VARIABLE}; $assembly = $env:${ASSEMBLY_VARIABLE}; $source = $env:${SOURCE_VARIABLE}`,
  ...[COMMAND_VARIABLE, STDERR_VARIABLE, ASSEMBLY_VARIABLE, SOURCE_VARIABLE].map((name) => `Remove-Item -LiteralPath Env:${name} -ErrorAction SilentlyContinue`),
  'if (-not (Test-Path -LiteralPath $assembly)) {',
  '  $folder = Split-Path -Parent $assembly',
  '  New-Item -ItemType Directory -Force -Path $folder | Out-Null',
  '  $own = "$assembly.$PID.dll"',
  '  Add-Type -TypeDefinition $source -OutputAssembly $own -OutputType Library',
  '  try { Move-Item -LiteralPath $own -Destination $assembly -ErrorAction Stop } catch { Remove-Item -LiteralPath $own -ErrorAction SilentlyContinue }',
  '}',
  'Add-Type -LiteralPath $assembly',
  '[ClikCodeBreakaway]::Start($command, $stderr)',
].join('\n');

/** One argument as Windows programs read their command line back
 * (CommandLineToArgvW and the C runtime): quoted when it has a space, tab or
 * quote, a quote escaped, backslashes doubled only before a quote. */
export function windowsArgument(argument: string): string {
  if (argument !== '' && !/[\s"]/.test(argument)) return argument;
  let quoted = '"';
  let backslashes = 0;
  for (const character of argument) {
    if (character === '\\') { backslashes += 1; continue; }
    quoted += character === '"' ? `${'\\'.repeat(backslashes * 2 + 1)}"` : `${'\\'.repeat(backslashes)}${character}`;
    backslashes = 0;
  }
  return `${quoted}${'\\'.repeat(backslashes * 2)}"`;
}

/** A whole command line for CreateProcess. */
export function windowsCommandLine(program: string, args: readonly string[]): string {
  return [program, ...args].map(windowsArgument).join(' ');
}

/** Whether this process runs in a Windows OpenSSH session, whose job kills
 * what it started when the session ends. */
export function inSshSession(env: NodeJS.ProcessEnv): boolean {
  return Boolean(env.SSH_CONNECTION || env.SSH_CLIENT);
}

/** Where this version of the launcher's compiled code is kept. */
export function breakawayAssemblyPath(stateDirectory: string): string {
  const version = createHash('sha256').update(BREAKAWAY_SOURCE).digest('hex').slice(0, 12);
  return join(stateDirectory, 'bin', `breakaway-${version}.dll`);
}

/** How to start a worker so it outlives the SSH session it was started from:
 * through the launcher, with `argv` after `execPath`. Undefined where that
 * does not apply: off Windows, or not in an SSH session. */
export function breakawayLaunch(argv: readonly string[], context: {
  platform: NodeJS.Platform; env: NodeJS.ProcessEnv; execPath: string; stateDirectory: string;
  /** Where the worker's stderr goes (its startup failure is read from it); none: discarded. */
  stderrFile?: string;
}): { command: string; args: string[]; env: NodeJS.ProcessEnv } | undefined {
  if (context.platform !== 'win32' || !inSshSession(context.env)) return undefined;
  return {
    command: 'powershell.exe',
    args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(LAUNCHER_SCRIPT, 'utf16le').toString('base64')],
    env: {
      ...context.env,
      [COMMAND_VARIABLE]: windowsCommandLine(context.execPath, argv),
      [STDERR_VARIABLE]: context.stderrFile ?? '',
      [ASSEMBLY_VARIABLE]: breakawayAssemblyPath(context.stateDirectory),
      [SOURCE_VARIABLE]: BREAKAWAY_SOURCE,
    },
  };
}

/** For tests: the launcher's script, to run it under a real PowerShell. */
export const breakawayLauncherScript = LAUNCHER_SCRIPT;
