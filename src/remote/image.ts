/** A pasted image belongs on the machine whose chat will read it. */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { copyToMachine, spawnSsh, runSsh } from './ssh.js';
import { isWindowsOs, powershell, psQuote, shellQuote, type RemoteScript } from './shell.js';
import { failureText } from '../harness/protocol/stderr-line.js';
import { quiet } from '../runtime/lifecycle-log.js';

/** A saved image's path on the machine: POSIX, or a Windows drive path. */
const IMAGE_PATH = /^(?:\/[^\n]*\/|[A-Za-z]:\\[^\n]*\\)clikcode-image\.[^/\\]+[/\\]image\.(?:png|jpe?g|gif|webp)$/;

/** Windows: a private folder under the user's temp, its path printed. The bytes follow by scp (copyToMachine): a large stream on a command's stdin stalls in Windows OpenSSH. */
const windowsFolderScript: RemoteScript = powershell([
  "$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'",
  "$dir = Join-Path ([IO.Path]::GetTempPath()) ('clikcode-image.' + [IO.Path]::GetRandomFileName().Replace('.', ''))",
  '$null = New-Item -ItemType Directory -Path $dir',
  '[Console]::Out.WriteLine($dir)',
].join('\n'));

async function uploadToWindows(target: string, suffix: string, bytes: Buffer): Promise<string> {
  const made = await runSsh(target, windowsFolderScript, { timeoutMs: 30_000 });
  const dir = made.stdout.trim().split(/\r?\n/).pop() ?? '';
  const file = `${dir}\\image.${suffix}`;
  if (made.code !== 0 || !IMAGE_PATH.test(file)) throw new Error(failureText(made.stderr) || 'Could not save the image on the remote machine.');
  const local = await mkdtemp(join(tmpdir(), 'clikcode-image-'));
  try {
    const source = join(local, `image.${suffix}`);
    await writeFile(source, bytes, { mode: 0o600 });
    const sent = await copyToMachine(target, source, file.replace(/\\/g, '/'));
    if (sent.code !== 0) throw new Error(failureText(sent.stderr) || 'Could not save the image on the remote machine.');
  } catch (error) {
    await removeRemoteImage(target, file, 'windows').catch(quiet('remote/image'));
    throw error;
  } finally {
    await rm(local, { recursive: true, force: true });
  }
  return file;
}

export async function uploadRemoteImage(target: string, name: string, bytes: Buffer, os?: string): Promise<string> {
  const suffix = name.toLowerCase().match(/\.(png|jpe?g|gif|webp)$/)?.[1] ?? 'png';
  if (isWindowsOs(os)) return uploadToWindows(target, suffix, bytes);
  const script = [
    'set -eu',
    'umask 077',
    'dir=$(mktemp -d "${TMPDIR:-/tmp}/clikcode-image.XXXXXXXX")',
    `file="$dir/image.${suffix}"`,
    'cat > "$file"',
    'printf "%s\\n" "$file"',
  ].join('\n');
  return new Promise<string>((resolve, reject) => {
    const child = spawnSsh(target, script);
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      reject(new Error('Image upload timed out; no message was sent.'));
    }, 60_000);
    timer.unref?.();
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk: Buffer) => { stderr = `${stderr}${chunk.toString('utf8')}`.slice(-16_000); });
    child.stdin.on('error', () => undefined);
    child.once('error', (error) => { clearTimeout(timer); reject(error); });
    child.once('close', (code) => {
      clearTimeout(timer);
      const path = stdout.trim();
      if (code !== 0 || !IMAGE_PATH.test(path)) {
        reject(new Error(failureText(stderr) || 'Could not save the image on the remote machine.'));
      } else resolve(path);
    });
    child.stdin.end(bytes);
  });
}

export async function removeRemoteImage(target: string, path: string, os?: string): Promise<void> {
  if (!IMAGE_PATH.test(path)) return;
  if (isWindowsOs(os)) {
    await runSsh(target, powershell(`$f = ${psQuote(path)}; Remove-Item -LiteralPath $f -Force -ErrorAction SilentlyContinue; Remove-Item -LiteralPath (Split-Path $f) -ErrorAction SilentlyContinue`), { timeoutMs: 10_000 });
    return;
  }
  const folder = dirname(path);
  await runSsh(target, `rm -f ${shellQuote(path)}; rmdir ${shellQuote(folder)} 2>/dev/null || true`, { timeoutMs: 10_000 });
}
