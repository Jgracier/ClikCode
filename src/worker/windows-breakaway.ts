/** Starting a session worker on Windows from inside an SSH session so that
 * it outlives the session.
 *
 * Windows OpenSSH puts every process a session starts into a job object, and
 * kills what is left in it when the session ends. A worker spawned there,
 * even detached, is in that job: when the bridge that started it exits (the
 * window on another machine reconnecting, restarting for a new build, a
 * network drop, the bridge retiring for an update) its session ends and the
 * worker is killed mid-turn without a word. MEASURED 2026-12-02 on
 * DESKTOP-EIPNOC6: two workers died that way with a turn running, each the
 * instant its bridge stopped; a test session whose first process started a
 * detached child and exited lost the child at once, every time, while a child
 * started with CREATE_BREAKAWAY_FROM_JOB lived on outside any job (the
 * session's job allows breakaway).
 *
 * Node cannot ask for CREATE_BREAKAWAY_FROM_JOB, so a small helper program
 * makes the call. It inherits this process's environment and folder, as a
 * direct spawn would, and gives the worker NUL for stdin and stdout and the
 * start log for stderr -- those handles and nothing else it holds (an
 * inherited pipe would keep whoever reads the helper's output waiting on the
 * worker). The helper is compiled once per version of it, when ClikCode is
 * installed or updated on the machine (ensureBreakawayHelper, run by the
 * install's check), into ClikCode's own folder; starting a worker only runs
 * it: PowerShell alone takes seconds to start on a slow machine (3.5 s
 * measured), the helper milliseconds. Without the helper (a checkout that was
 * never installed) the worker is started directly.
 *
 * The Linux counterpart is own-scope.ts userManagerLaunch: the same "a worker
 * started from SSH must not belong to the session" problem, solved by the
 * user's systemd manager starting it. */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

/** The variables the helper reads its inputs from; it removes them before
 * the worker starts, so the worker's environment is exactly this process's. */
const COMMAND_VARIABLE = 'CLIKCODE_BREAKAWAY_COMMAND';
const STDERR_VARIABLE = 'CLIKCODE_BREAKAWAY_STDERR';
const INPUT_VARIABLES = [COMMAND_VARIABLE, STDERR_VARIABLE];
/** For the compile only: where to put the helper, and its source. */
const HELPER_VARIABLE = 'CLIKCODE_BREAKAWAY_HELPER';
const SOURCE_VARIABLE = 'CLIKCODE_BREAKAWAY_SOURCE';

const BREAKAWAY_SOURCE = `using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
public static class ClikCodeBreakaway {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct StartupInfoEx {
    public int cb; public string lpReserved, lpDesktop, lpTitle;
    public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
    public short wShowWindow, cbReserved2; public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
    public IntPtr lpAttributeList;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct ProcessInformation { public IntPtr hProcess, hThread; public int dwProcessId, dwThreadId; }
  [StructLayout(LayoutKind.Sequential)]
  struct SecurityAttributes { public int nLength; public IntPtr lpSecurityDescriptor; public int bInheritHandle; }
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern bool CreateProcess(string application, string commandLine, IntPtr processAttributes, IntPtr threadAttributes,
    bool inheritHandles, uint flags, IntPtr environment, string directory, ref StartupInfoEx startup, out ProcessInformation info);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern IntPtr CreateFile(string name, uint access, uint share, ref SecurityAttributes security, uint disposition, uint flags, IntPtr template);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attribute, IntPtr value, IntPtr size, IntPtr previous, IntPtr returned);
  [DllImport("kernel32.dll")]
  static extern void DeleteProcThreadAttributeList(IntPtr list);
  [DllImport("kernel32.dll")]
  static extern bool CloseHandle(IntPtr handle);
  const uint CREATE_NEW_PROCESS_GROUP = 0x00000200, EXTENDED_STARTUPINFO_PRESENT = 0x00080000,
    CREATE_BREAKAWAY_FROM_JOB = 0x01000000, CREATE_NO_WINDOW = 0x08000000;
  const int STARTF_USESTDHANDLES = 0x100;
  static readonly IntPtr PROC_THREAD_ATTRIBUTE_HANDLE_LIST = (IntPtr)0x20002;
  static readonly IntPtr INVALID_HANDLE = (IntPtr)(-1);
  static IntPtr Open(string name, uint access, uint share, uint disposition) {
    SecurityAttributes security = new SecurityAttributes();
    security.nLength = Marshal.SizeOf(security);
    security.bInheritHandle = 1;
    IntPtr handle = CreateFile(name, access, share, ref security, disposition, 0x80, IntPtr.Zero);
    if (handle == INVALID_HANDLE) throw new Win32Exception(Marshal.GetLastWin32Error());
    return handle;
  }
  /** Starts the command in COMMAND_VARIABLE, stderr to STDERR_VARIABLE; prints its pid. */
  public static int Main() {
    string command = Environment.GetEnvironmentVariable("${COMMAND_VARIABLE}");
    string stderrPath = Environment.GetEnvironmentVariable("${STDERR_VARIABLE}");
    foreach (string name in new string[] { ${INPUT_VARIABLES.map((name) => `"${name}"`).join(', ')} }) Environment.SetEnvironmentVariable(name, null);
    if (String.IsNullOrEmpty(command)) { Console.Error.WriteLine("no command to start"); return 2; }
    try { Console.WriteLine(Start(command, stderrPath)); return 0; }
    catch (Exception error) { Console.Error.WriteLine(error.Message); return 1; }
  }
  /** Starts commandLine outside this process's job; its pid. stdin and stdout
   * are NUL, stderr goes to stderrPath (none: NUL); it inherits those handles
   * and no other this process holds. */
  public static int Start(string commandLine, string stderrPath) {
    IntPtr nul = IntPtr.Zero, stderr = IntPtr.Zero, list = IntPtr.Zero, handles = IntPtr.Zero;
    bool listReady = false;
    try {
      nul = Open("NUL", 0xC0000000, 3, 3);
      // Written, shared for reading and deleting: the window reads it, and removes it once the worker is up.
      stderr = String.IsNullOrEmpty(stderrPath) ? nul : Open(stderrPath, 0x40000000, 7, 2);
      IntPtr[] inherited = stderr == nul ? new IntPtr[] { nul } : new IntPtr[] { nul, stderr };
      handles = Marshal.AllocHGlobal(IntPtr.Size * inherited.Length);
      Marshal.Copy(inherited, 0, handles, inherited.Length);
      IntPtr size = IntPtr.Zero;
      InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref size);
      list = Marshal.AllocHGlobal(size);
      if (!InitializeProcThreadAttributeList(list, 1, 0, ref size)) throw new Win32Exception(Marshal.GetLastWin32Error());
      listReady = true;
      if (!UpdateProcThreadAttribute(list, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST, handles, (IntPtr)(IntPtr.Size * inherited.Length), IntPtr.Zero, IntPtr.Zero))
        throw new Win32Exception(Marshal.GetLastWin32Error());
      StartupInfoEx startup = new StartupInfoEx();
      startup.cb = Marshal.SizeOf(startup);
      startup.dwFlags = STARTF_USESTDHANDLES;
      startup.hStdInput = nul; startup.hStdOutput = nul; startup.hStdError = stderr;
      startup.lpAttributeList = list;
      ProcessInformation info;
      if (!CreateProcess(null, commandLine, IntPtr.Zero, IntPtr.Zero, true,
          CREATE_BREAKAWAY_FROM_JOB | CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP | EXTENDED_STARTUPINFO_PRESENT,
          IntPtr.Zero, null, ref startup, out info))
        throw new Win32Exception(Marshal.GetLastWin32Error());
      CloseHandle(info.hThread);
      CloseHandle(info.hProcess);
      return info.dwProcessId;
    } finally {
      if (listReady) DeleteProcThreadAttributeList(list);
      if (list != IntPtr.Zero) Marshal.FreeHGlobal(list);
      if (handles != IntPtr.Zero) Marshal.FreeHGlobal(handles);
      if (stderr != IntPtr.Zero && stderr != nul) CloseHandle(stderr);
      if (nul != IntPtr.Zero) CloseHandle(nul);
    }
  }
}
`;


/** Compiles the helper to a file of its own, then renames it into place, so
 * two windows doing it at once never run half a file. */
const COMPILE_SCRIPT = [
  "$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'",
  `$helper = $env:${HELPER_VARIABLE}`,
  'New-Item -ItemType Directory -Force -Path (Split-Path -Parent $helper) | Out-Null',
  '$own = "$helper.$PID.exe"',
  `Add-Type -TypeDefinition $env:${SOURCE_VARIABLE} -OutputAssembly $own -OutputType ConsoleApplication`,
  'try { Move-Item -LiteralPath $own -Destination $helper -ErrorAction Stop } catch { Remove-Item -LiteralPath $own -ErrorAction SilentlyContinue }',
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

/** Where this version of the helper is kept. */
export function breakawayHelperPath(stateDirectory: string): string {
  const version = createHash('sha256').update(BREAKAWAY_SOURCE).digest('hex').slice(0, 12);
  return join(stateDirectory, 'bin', `breakaway-${version}.exe`);
}

/** Makes sure this version of the helper is in place, compiling it when it is
 * not (a few seconds, once per version, by Windows' own PowerShell and .NET).
 * Throws what the compile said when it fails. */
export function ensureBreakawayHelper(stateDirectory: string): string {
  const helper = breakawayHelperPath(stateDirectory);
  if (existsSync(helper)) return helper;
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(COMPILE_SCRIPT, 'utf16le').toString('base64')], {
    env: { ...process.env, [HELPER_VARIABLE]: helper, [SOURCE_VARIABLE]: BREAKAWAY_SOURCE },
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, timeout: 120_000,
  });
  if (!existsSync(helper)) throw new Error(`the helper was not built at ${helper}`);
  return helper;
}

/** How to start a worker so it outlives the SSH session it was started from:
 * the installed helper, with `argv` after `execPath`. Undefined where that
 * does not apply: off Windows, not in an SSH session, or no helper installed. */
export function breakawayLaunch(argv: readonly string[], context: {
  platform: NodeJS.Platform; env: NodeJS.ProcessEnv; execPath: string; stateDirectory: string;
  /** Where the worker's stderr goes (its startup failure is read from it); none: discarded. */
  stderrFile?: string;
  exists: (path: string) => boolean;
}): { command: string; args: string[]; env: NodeJS.ProcessEnv } | undefined {
  if (context.platform !== 'win32' || !inSshSession(context.env)) return undefined;
  const helper = breakawayHelperPath(context.stateDirectory);
  if (!context.exists(helper)) return undefined;
  return {
    command: helper, args: [],
    env: { ...context.env, [COMMAND_VARIABLE]: windowsCommandLine(context.execPath, argv), [STDERR_VARIABLE]: context.stderrFile ?? '' },
  };
}

/** For tests: the helper's C# source. */
export const breakawayHelperSource = BREAKAWAY_SOURCE;
