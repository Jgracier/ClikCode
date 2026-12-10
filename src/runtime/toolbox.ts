/**
 * ClikCode's own toolbox: the few command-line tools a vendor's installer
 * assumes the machine has (curl, unzip, git, bzip2), provided when it does not.
 *
 * A bare Linux server, container or fresh Mac can run ClikCode and still have
 * none of them, and every vendor installer script starts with `curl ... | sh`
 * or unpacks a zip. ClikCode never uses sudo, so the way to a working install
 * on any such machine is a user-local copy, not a request to the user to
 * install packages first.
 *
 * The copy comes from conda-forge through micromamba, one static binary per
 * OS and CPU whose SHA-256 is pinned here (the release's own digest, checked
 * again before it is run). micromamba then puts `git`, `curl` and `unzip`,
 * with their libraries, into a prefix under ClikCode's state directory. Only
 * the missing tools are installed, once; the prefix's bin directory is
 * appended to PATH (harnessInstallDirs) so a tool the machine already has
 * still wins. Windows is not served here: its vendor installers are
 * PowerShell, and ClikCode's own MinGit (remote/install-windows.ts) is its git.
 */

import { createHash } from 'node:crypto';
import { chmod, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { rootCertificates } from 'node:tls';
import { dirname, join } from 'node:path';
import { stateDirectory } from '../session/store/paths.js';
import { check, lifecycle } from './lifecycle-log.js';

export type ToolName = 'curl' | 'unzip' | 'git' | 'bzip2';

export const MICROMAMBA_RELEASE = '2.10.0-0';
export const MICROMAMBA_URL = 'https://github.com/mamba-org/micromamba-releases/releases/download';

/** micromamba 2.10.0-0, by `<platform>-<arch>` (the release's published digests). */
export const MICROMAMBA: Readonly<Record<string, { asset: string; sha256: string }>> = {
  'linux-x64': { asset: 'micromamba-linux-64', sha256: '701f39c06f8e6a670a0e186c8479b9e5c0502a2f0cda6cef65d83bdd2875e8bd' },
  'linux-arm64': { asset: 'micromamba-linux-aarch64', sha256: '3bb56786e21b9b24024f599fe9185b4a59dc3f9f59937a42311ee583adbbb23c' },
  'darwin-x64': { asset: 'micromamba-osx-64', sha256: '8421462a1ef1df9f7acd114f9e2a24c1332ce4f4e29f44465b4acb44e2755172' },
  'darwin-arm64': { asset: 'micromamba-osx-arm64', sha256: 'c547639f5caf742236641c362746abb4a3505774753ecd08fe341643670c4c01' },
};

export function toolboxPrefix(): string { return join(stateDirectory(), 'tools', 'box'); }
export function toolboxBinDir(): string { return join(toolboxPrefix(), 'bin'); }

/** The places a system keeps its trusted CA certificates. A bare container has none. */
const SYSTEM_CA_FILES = ['/etc/ssl/certs/ca-certificates.crt', '/etc/pki/tls/certs/ca-bundle.crt', '/etc/ssl/ca-bundle.pem', '/etc/ssl/cert.pem'];

/** Whether `path` is there; a stat that fails for another reason (EACCES, EIO) counts as there, so nothing is
 * created or rewritten over it (runtime/lifecycle-log.ts Check). */
async function exists(path: string): Promise<boolean> {
  const found = await check('runtime/toolbox', stat(path).then(() => true), { absentAs: false });
  return !found.known || found.value;
}

/** A CA bundle for curl and micromamba when the machine has none: Node's own
 * trusted roots, which is what let ClikCode reach the network at all. Undefined
 * when the system has its own. */
export async function ensureCaBundle(): Promise<string | undefined> {
  for (const file of SYSTEM_CA_FILES) if (await exists(file)) return undefined;
  const bundle = join(stateDirectory(), 'tools', 'ca-bundle.pem');
  if (!await exists(bundle)) {
    await mkdir(dirname(bundle), { recursive: true });
    await writeFile(bundle, `${rootCertificates.join('\n')}\n`);
  }
  return bundle;
}

/** Whether a tool on PATH actually works. macOS ships /usr/bin/git as a stub
 * that opens the Xcode tools installer when no developer tools are there. */
export async function toolWorks(name: ToolName, deps: { resolve: (binary: string) => Promise<string | undefined>; platform?: NodeJS.Platform; developerTools?: () => Promise<boolean> }): Promise<boolean> {
  const found = await deps.resolve(name);
  if (!found) return false;
  if ((deps.platform ?? process.platform) === 'darwin' && found === '/usr/bin/git') return (await deps.developerTools?.()) ?? false;
  return true;
}

async function download(url: string, sha256: string, destination: string): Promise<void> {
  const response = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(180_000) });
  if (!response.ok) throw new Error(`${url} answered HTTP ${response.status}`);
  const body = Buffer.from(await response.arrayBuffer());
  const got = createHash('sha256').update(body).digest('hex');
  if (got !== sha256) throw new Error(`${url} has SHA-256 ${got}, not the pinned ${sha256}`);
  await mkdir(dirname(destination), { recursive: true });
  const partial = `${destination}.partial`;
  await writeFile(partial, body);
  await chmod(partial, 0o755);
  await rename(partial, destination);
}

export interface ToolboxDeps {
  /** Runs a command, resolving with its exit code and output. */
  run: (command: string, args: string[], env: NodeJS.ProcessEnv) => Promise<{ code: number | null; output: string }>;
  platform?: NodeJS.Platform;
  arch?: string;
}

/** Install `names` into the toolbox prefix with micromamba. Throws with the reason. */
export async function provisionTools(names: readonly ToolName[], deps: ToolboxDeps): Promise<void> {
  const platform = deps.platform ?? process.platform;
  const pin = MICROMAMBA[`${platform}-${deps.arch ?? process.arch}`];
  if (!pin) throw new Error(`ClikCode has no toolbox for ${platform} ${deps.arch ?? process.arch}; install ${names.join(', ')} yourself`);
  const binary = join(stateDirectory(), 'tools', 'micromamba');
  // Not there: fetched. One that cannot be read is not removed and fetched over: the read's error stands.
  const have = await check('runtime/toolbox', readFile(binary).then((bytes) => createHash('sha256').update(bytes).digest('hex') === pin.sha256), { absentAs: false });
  if (!have.known) throw new Error(`${binary} could not be read: ${have.reason}`);
  if (!have.value) {
    await rm(binary, { force: true });
    await download(`${MICROMAMBA_URL}/${MICROMAMBA_RELEASE}/${pin.asset}`, pin.sha256, binary);
  }
  const ca = await ensureCaBundle();
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    MAMBA_ROOT_PREFIX: join(stateDirectory(), 'tools', 'mamba-root'),
    ...(ca ? { MAMBA_SSL_VERIFY: ca, SSL_CERT_FILE: ca } : {}),
  };
  const prefix = toolboxPrefix();
  const verb = await exists(join(prefix, 'conda-meta')) ? 'install' : 'create';
  const result = await deps.run(binary, [verb, '-y', '-q', '-p', prefix, '-c', 'conda-forge', '--override-channels', ...names], env);
  if (result.code !== 0) throw new Error(`micromamba ${verb} ${names.join(' ')} exited ${result.code ?? 'abnormally'}: ${result.output.trim().split('\n').slice(-6).join(' | ')}`);
  lifecycle('toolbox.provisioned', { tools: names.join(','), platform, arch: deps.arch ?? process.arch });
}
