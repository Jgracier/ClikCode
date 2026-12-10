/** Running something on another machine: plain OpenSSH, never a prompt.
 *
 * Every connection is `ssh -o BatchMode=yes -o ConnectTimeout=10 -- <target>
 * <script>`. BatchMode means ssh never asks for a password or a passphrase
 * and never asks to trust a new host key interactively: a login that needs
 * one fails, and ClikCode says so. A new machine's host key is accepted and
 * remembered the first time (accept-new); a changed one is refused. ClikCode
 * handles no passwords and sends no secrets. Keys, an agent, or Tailscale SSH
 * (which needs neither) are how a login succeeds. `--` ends ssh's options, and the target was checked not
 * to start with `-` anyway (shell.ts). */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { userInfo } from 'node:os';
import { encodedPowerShell, isPowerShell, remoteShell, targetHost, targetUser, validateSshTarget, type RemoteScript } from './shell.js';
import { failureText } from '../harness/protocol/stderr-line.js';

const SSH_OPTIONS: readonly string[] = [
  '-o', 'BatchMode=yes',
  '-o', 'ConnectTimeout=10',
  // A machine's first connection trusts its host key and remembers it, as
  // answering "yes" would; a key that CHANGED is still refused (host-key).
  '-o', 'StrictHostKeyChecking=accept-new',
  // A dropped network is noticed within a minute, not at TCP's leisure.
  '-o', 'ServerAliveInterval=15',
  '-o', 'ServerAliveCountMax=3',
];

/** The stdio pipe ssh and scp are given: 'overlapped'. Windows OpenSSH (the
 * inbox 9.5 and the GitHub 10.x builds alike) writing into Node's default
 * child pipe never exits once it has written anything -- the command done,
 * the channel closed, ssh.exe still running until something kills it. Every
 * login check from a Windows machine sat out its timeout that way. An
 * overlapped pipe it exits from at once; elsewhere it is the same as 'pipe'.
 * Async spawn only: spawnSync aborts the process on an overlapped pipe. */
export const SSH_PIPE = 'overlapped' as const;

export interface SshResult { code: number; stdout: string; stderr: string }

/** Why ssh itself failed (exit 255), from what it printed. */
type SshFailure = 'auth' | 'unreachable' | 'host-key' | 'other';

export function sshFailure(result: SshResult): SshFailure | undefined {
  if (result.code !== 255) return undefined;
  const text = result.stderr;
  // Tailscale SSH refuses by its tailnet policy, then closes: `tailscale: tailnet policy does not permit you to SSH as user "x"`.
  if (/Permission denied|Authentication failed|Too many authentication failures|no matching host key|publickey|tailnet policy does not permit/i.test(text) && !/host key verification failed/i.test(text)) return 'auth';
  if (/Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED/i.test(text)) return 'host-key';
  if (/Could not resolve|Connection timed out|Connection refused|No route to host|Network is unreachable|Operation timed out|timed out|Name or service not known|nodename nor servname/i.test(text)) return 'unreachable';
  return 'other';
}

/** The words for an ssh failure, with what to do about it. */
export function sshFailureMessage(target: string, result: SshResult): string {
  const failure = sshFailure(result);
  // The line that says why, not ssh's closing `Connection closed by ...` after it.
  const lines = result.stderr.trim().split('\n').map((line) => line.trim()).filter(Boolean);
  const said = failureText(lines.filter((line) => !/^Connection (closed|reset) by /i.test(line)).join('\n')) || lines.pop() || '';
  if (failure === 'auth') return `${target} refused the login (${said || 'permission denied'}). ClikCode never asks for passwords: add your SSH key to that machine (ssh-copy-id ${target}), or turn on Tailscale SSH there.`;
  if (failure === 'unreachable') return `${target} could not be reached (${said || 'no answer'}). Check that it is on and online.`;
  if (failure === 'host-key') return `${target}'s host key is not trusted yet (${said}). Connect once with \`ssh ${target}\` to check and accept it.`;
  return `ssh ${target} failed: ${said || `exit ${result.code}`}`;
}

/** The argv for `script` on `target` (no shell involved locally). */
export function sshArgv(target: string, script: RemoteScript, extra: readonly string[] = []): string[] {
  return [...SSH_OPTIONS, ...extra, '--', validateSshTarget(target), remoteShell(script)];
}

/** Starts `script` on `target` with its stdio piped (the board's bridge). */
export function spawnSsh(target: string, script: RemoteScript): ChildProcessWithoutNullStreams {
  return spawn('ssh', sshArgv(target, script, ['-T']), { stdio: [SSH_PIPE, SSH_PIPE, SSH_PIPE] }) as ChildProcessWithoutNullStreams;
}

/** Copies the local file `from` to `to` on `target` over scp (sftp). For bytes
 * going to a Windows machine: Windows OpenSSH stalls a large stream on the
 * stdin of a command (about 135 KB in), where its sftp server does not. `to`
 * is taken literally by the far side; a Windows path may use `/`. */
export function copyToMachine(target: string, from: string, to: string, timeoutMs = 120_000): Promise<SshResult> {
  return new Promise((resolve) => {
    const child = spawn('scp', [...SSH_OPTIONS, '-q', '--', from, `${validateSshTarget(target)}:${to}`], { stdio: ['ignore', SSH_PIPE, SSH_PIPE] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk: Buffer) => { stderr = `${stderr}${chunk.toString('utf8')}`.slice(-16_000); });
    const timer = setTimeout(() => child.kill('SIGTERM'), timeoutMs);
    timer.unref?.();
    child.once('error', (error) => { clearTimeout(timer); resolve({ code: 255, stdout, stderr: error.message }); });
    child.once('close', (code) => { clearTimeout(timer); resolve({ code: code ?? 1, stdout, stderr }); });
  });
}

/** The line a script ends with on stderr: its own exit status. */
const EXIT_MARK = '__clikcode_exit=';

/** `script`, then its exit status said in-band (on stderr, so what it prints
 * is left as it is). ssh's own exit status cannot be relied on: Tailscale SSH
 * to a Mac runs the command under /usr/bin/login, which exits 0 whatever the
 * command did -- every failed install step there read as done. */
export function reportingExit(script: RemoteScript): string {
  if (isPowerShell(script)) return encodedPowerShell(POWERSHELL_RUNNER);
  // Under sh too: the login shell may be one without `$?` (fish).
  return remoteShell(`${remoteShell(script)}; echo "${EXIT_MARK}$?" >&2`);
}

/** What a PowerShell script is run by. It arrives on stdin, not in the
 * command line (cmd.exe stops at 8191 characters): read whole and run as a
 * script block, so a long script is no different from a short one. A script
 * ends a step with `throw 'clik-exit:N'` -- `exit` would end this runner
 * before it said how the script ended -- and the runner says it on stderr
 * as the sh form does. Output is UTF-8, as the other side's reader decodes it. */
export const POWERSHELL_RUNNER = [
  "$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue';$c=0",
  "try{[Console]::OutputEncoding=New-Object Text.UTF8Encoding $false}catch{}",
  "try{",
  "$r=New-Object IO.StreamReader([Console]::OpenStandardInput(),(New-Object Text.UTF8Encoding $false))",
  "$s=$r.ReadToEnd()",
  "& ([scriptblock]::Create($s))",
  "}catch{$m=$_.Exception.Message;if($m -match '^clik-exit:(\\d+)$'){$c=[int]$matches[1]}else{[Console]::Error.WriteLine($m);$c=1}}",
  `[Console]::Error.WriteLine('${EXIT_MARK}'+$c)`,
  "exit $c",
].join(';');

/** The script's exit status from its stderr (the mark taken out), else ssh's:
 * 255 stays ssh's own failure; no mark after a 0 is a script that did not get
 * to its end (the connection dropped), not one that succeeded. */
export function scriptResult(code: number, stdout: string, stderr: string): SshResult {
  const at = stderr.lastIndexOf(EXIT_MARK);
  if (code === 255) return { code, stdout, stderr: at >= 0 ? stderr.slice(0, at) : stderr };
  if (at < 0) return { code: code || 1, stdout, stderr: code ? stderr : `${stderr}${stderr && !stderr.endsWith('\n') ? '\n' : ''}the command did not finish on the other machine` };
  const said = Number.parseInt(stderr.slice(at + EXIT_MARK.length), 10);
  return { code: Number.isFinite(said) ? said : code, stdout, stderr: stderr.slice(0, at) };
}

/** Runs `script` on `target` and collects what it printed. Never throws for
 * a failed command: the caller reads `code` (255 is ssh's own failure), the
 * script's own exit status however the other side's ssh reports it. */
export function runSsh(target: string, script: RemoteScript, options: { timeoutMs?: number; onLine?: (line: string) => void } = {}): Promise<SshResult> {
  return new Promise((resolve) => {
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn('ssh', [...SSH_OPTIONS, '-T', '--', validateSshTarget(target), reportingExit(script)], { stdio: [SSH_PIPE, SSH_PIPE, SSH_PIPE] }) as ChildProcessWithoutNullStreams;
    } catch (error) {
      resolve({ code: 255, stdout: '', stderr: error instanceof Error ? error.message : String(error) });
      return;
    }
    // A PowerShell script is sent on stdin (see POWERSHELL_RUNNER); an sh one needs nothing.
    child.stdin.on('error', () => {});
    child.stdin.end(isPowerShell(script) ? script.powershell : undefined);
    let stdout = '';
    let stderr = '';
    let pending = '';
    child.stdout.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      stdout += text;
      if (!options.onLine) return;
      pending += text;
      for (let at = pending.indexOf('\n'); at >= 0; at = pending.indexOf('\n')) {
        options.onLine(pending.slice(0, at));
        pending = pending.slice(at + 1);
      }
    });
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
    const timer = options.timeoutMs ? setTimeout(() => { stderr += '\nssh: timed out'; child.kill('SIGTERM'); }, options.timeoutMs) : undefined;
    timer?.unref();
    child.once('error', (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      resolve({ code: 255, stdout, stderr: error.code === 'ENOENT' ? 'ssh is not installed on this machine (OpenSSH client)' : error.message });
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      resolve(scriptResult(code ?? 255, stdout, stderr));
    });
  });
}

/** Who ssh logs in as for `target` when it names no user: `User` from
 * ~/.ssh/config (read by `ssh -G`, which does not connect), else the local
 * user name. The default offered when a login is refused. */
export async function defaultLoginUser(target: string): Promise<string> {
  const named = targetUser(target);
  if (named) return named;
  const local = (() => { try { return userInfo().username; } catch { return process.env.USER ?? 'root'; } })(); // fallback-ok: display: a default offered, the user may change it
  const configured = await new Promise<string | undefined>((resolve) => {
    let out = '';
    let child;
    try {
      child = spawn('ssh', ['-G', '--', validateSshTarget(targetHost(target))], { stdio: ['ignore', SSH_PIPE, 'ignore'] });
    } catch { resolve(undefined); return; }
    child.stdout.on('data', (chunk: Buffer) => { out += chunk.toString('utf8'); });
    child.once('error', () => resolve(undefined));
    child.once('close', () => resolve(/^user (\S+)$/m.exec(out)?.[1]));
  });
  return configured || local;
}
