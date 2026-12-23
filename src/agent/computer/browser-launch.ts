/** Starting ClikCode's browser on whatever machine this is: Chrome, else Edge, else Playwright's own Chromium (fetched
 * once when it is not there), visible or headless. The host process writes what it is doing to a small status file,
 * because it runs detached and the worker that asked for it cannot see its output. */
import { fallback, quiet, swallowed } from '../../runtime/lifecycle-log.js';
import { spawn } from 'node:child_process';
import { existsSync, watch } from 'node:fs';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { BrowserContext, BrowserType } from 'playwright-core';
import { pidIsAlive } from '../../session/store/locks.js';
import { stripAnsi } from '../../tui/render/width.js';
import { atomicWriteFile } from '../../session/store/files.js';
import { laneDir } from './browser-lane.js';
import { admitResourceWorkload, ResourceBusyError } from '../../worker/resource-admission.js';

/** Chrome first; Edge (same engine, preinstalled on Windows) when Chrome is not installed. */
export const BROWSER_CHANNELS = ['chrome', 'msedge'] as const;

export class NoBrowserError extends Error {}

const NOT_INSTALLED = /executable doesn't exist|is not found at|distribution .* is not found/i;
const isNotInstalled = (error: unknown): boolean => NOT_INSTALLED.test(error instanceof Error ? error.message : String(error));

export async function launchFirst<T>(launch: (channel: string) => Promise<T>, channels: readonly string[] = BROWSER_CHANNELS): Promise<T> {
  let first: unknown;
  for (const channel of channels) {
    try { return await launch(channel); }
    catch (error) {
      first ??= error;
      // Only "not installed" moves on; a profile in use or a crash is reported as it is.
      if (!isNotInstalled(error)) throw error;
    }
  }
  throw new NoBrowserError('ClikCode needs Google Chrome or Microsoft Edge installed to open web pages.', { cause: first });
}

// ── visible or headless ─────────────────────────────────────────────────────

const truthy = (value: string | undefined): boolean => /^(?:1|true|yes|on)$/i.test(value?.trim() ?? '');
const falsy = (value: string | undefined): boolean => /^(?:0|false|no|off)$/i.test(value?.trim() ?? '');

/** CLIKCODE_BROWSER_HEADLESS=1 forces headless and =0 forces a window; so does the account setting (`headless` in
 * computer/settings.json). Otherwise a Linux computer with no display (no DISPLAY, no WAYLAND_DISPLAY: a server, a
 * container, an ssh session) runs headless instead of failing to open a window. macOS and Windows always have a display. */
export function shouldRunHeadless(options: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform; setting?: boolean } = {}): boolean {
  const env = options.env ?? process.env;
  if (truthy(env.CLIKCODE_BROWSER_HEADLESS)) return true;
  if (falsy(env.CLIKCODE_BROWSER_HEADLESS)) return false;
  if (options.setting === true) return true;
  return (options.platform ?? process.platform) === 'linux' && !env.DISPLAY && !env.WAYLAND_DISPLAY;
}

/** Set by hiddenDisplayCommand (browser.ts) when the host runs inside xvfb-run; everything the host starts inherits it. */
export const VIRTUAL_DISPLAY_ENV = 'CLIKCODE_BROWSER_VIRTUAL_DISPLAY';

/** The desktop a person can be sitting at, as what a program started from here needs added to its environment to put a window on it
 * (nothing, when the environment already names it); undefined when there is none (a server, a container). macOS and Windows always have
 * one. On Linux it is the DISPLAY or WAYLAND_DISPLAY this process inherited, unless that is ClikCode's own virtual display; failing that,
 * the session's Wayland socket in XDG_RUNTIME_DIR (a worker started by a service has the directory but not the variable). */
export function desktopSession(options: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform; socketExists?: (file: string) => boolean } = {}): Record<string, string> | undefined {
  const env = options.env ?? process.env;
  if ((options.platform ?? process.platform) !== 'linux') return {};
  if ((env.DISPLAY || env.WAYLAND_DISPLAY) && env[VIRTUAL_DISPLAY_ENV] !== '1') return {};
  const socketExists = options.socketExists ?? existsSync;
  return env.XDG_RUNTIME_DIR && socketExists(path.join(env.XDG_RUNTIME_DIR, 'wayland-0')) ? { WAYLAND_DISPLAY: 'wayland-0' } : undefined;
}

/** The person driving this process is somewhere else (ssh, ClikDeploy's remote terminal): a window opened on this computer's desktop is
 * not in front of them, whatever display variables the session inherited. */
export function remoteSession(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.CLIKDEPLOY_REMOTE_TERMINAL === '1' || Boolean(env.SSH_CONNECTION || env.SSH_TTY);
}

// ── what the detached host is doing ─────────────────────────────────────────

type HostStatus = { pid: number; state: 'starting' | 'installing' | 'running' | 'failed'; text?: string; pressure?: { resource: ResourceBusyError['resource']; percent: number } };
export const installMarkerFile = (stateDir: string): string => path.join(stateDir, 'computer', 'chromium-install.json');
export const hostStatusFile = (stateDir: string, lane?: string): string => path.join(laneDir(stateDir, lane), 'host-status.json');

export async function writeHostStatus(stateDir: string, status: HostStatus, options: { required?: boolean } = {}): Promise<void> {
  const file = hostStatusFile(stateDir);
  try {
    await atomicWriteFile(file, JSON.stringify(status), { durable: false });
  } catch (error) {
    if (options.required) throw error;
    swallowed('agent/computer/browser-launch', error);
  }
}

export async function readHostStatus(stateDir: string): Promise<HostStatus | undefined> {
  try {
    const status = JSON.parse(await fs.readFile(hostStatusFile(stateDir), 'utf8')) as HostStatus;
    return Number.isSafeInteger(status.pid) && typeof status.state === 'string' ? status : undefined;
  } catch (error) { return swallowed('agent/computer/browser-launch', error); }
}

/** Changes in `dir`, as events: what a browser start waits on between looks at what the host and Chrome published (the host's
 * status, renamed into place; Chrome's DevToolsActivePort, written once it listens), instead of looking again on a timer. Made
 * before the first look, so a write between that look and the wait is not missed. `poke` counts as a change (a child that exited).
 * `next` rejects when `signal` aborts or the watch fails. */
export function dirChanges(dir: string, signal: AbortSignal): { next(): Promise<void>; poke(): void; close(): void } {
  let pending = false;
  let failure: unknown;
  let wake: (() => void) | undefined;
  const poke = (): void => { pending = true; wake?.(); };
  const watcher = watch(dir, poke);
  watcher.on('error', (error) => { failure = error; poke(); });
  return {
    poke,
    close: () => watcher.close(),
    next: () => new Promise<void>((resolve, reject) => {
      const settle = (): void => {
        wake = undefined;
        signal.removeEventListener('abort', settle);
        if (signal.aborted) reject(signal.reason);
        else if (failure) reject(failure);
        else { pending = false; resolve(); }
      };
      if (pending || signal.aborted || failure) return settle();
      wake = settle;
      signal.addEventListener('abort', settle, { once: true });
    }),
  };
}

/** The status of a host that is still working, or undefined. */
export async function liveHostStatus(stateDir: string): Promise<HostStatus | undefined> {
  const status = await readHostStatus(stateDir);
  return status && pidIsAlive(status.pid) ? status : undefined;
}

// ── fetching Chromium ───────────────────────────────────────────────────────

/** Where Playwright's command line lives (its `exports` do not list it, but package.json is). */
function playwrightCli(): string {
  return path.join(path.dirname(createRequire(import.meta.url).resolve('playwright-core/package.json')), 'cli.js');
}

/** The newest progress line of `playwright-core install`: "Downloading Chromium 141.0.7390.37 ... 100%". */
export function progressLine(chunk: string): string | undefined {
  const lines = chunk.split(/[\r\n]+/).map(line => stripAnsi(line).replace(/[|■□█▒░#]+/g, '').replace(/\s+/g, ' ').trim()).filter(Boolean);
  return lines.at(-1);
}

/** `playwright-core install chromium`, with the newest progress line passed on as it comes. */
export async function installChromium(onProgress: (line: string) => void, cli = playwrightCli()): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath, [cli, 'install', 'chromium'], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env: { ...process.env, FORCE_COLOR: '0' } });
    let tail = '';
    const take = (data: Buffer): void => { const text = data.toString('utf8'); tail = (tail + text).slice(-600); const line = progressLine(text); if (line) onProgress(line); };
    child.stdout.on('data', take);
    child.stderr.on('data', take);
    child.once('error', reject);
    child.once('close', code => code === 0 ? resolve() : reject(new Error(`the download failed (exit ${code}): ${progressLine(tail) ?? 'no details'}`)));
  });
}

type LaunchOptions = Parameters<BrowserType['launchPersistentContext']>[1];

/** Chrome, else Edge, else Playwright's Chromium, fetched once when it is not there. */
export async function launchComputerBrowser(chromium: BrowserType, profile: string, options: NonNullable<LaunchOptions>, stateDir: string, install: (onProgress: (line: string) => void) => Promise<void> = installChromium): Promise<BrowserContext> {
  await admitResourceWorkload('browser');
  const launch = (channel?: string): Promise<BrowserContext> => chromium.launchPersistentContext(profile, { ...options, ...(channel ? { channel } : {}) });
  try { return await launchFirst(launch); }
  catch (error) { if (!(error instanceof NoBrowserError)) throw error; }
  try { return await launch(); }
  catch (error) { if (!isNotInstalled(error)) throw error; }
  const marker = installMarkerFile(stateDir);
  const earlier = await fs.readFile(marker, 'utf8').then(text => JSON.parse(text) as { at: number; ok: boolean }, fallback('agent/computer/browser-launch', undefined));
  // Once: a download that worked but gave no browser is not repeated, and a failed one (offline) waits an hour.
  if (earlier && (earlier.ok || Date.now() - earlier.at < 60 * 60_000)) throw new Error(noBrowserMessage(earlier.ok ? 'the Chromium that was downloaded earlier does not start' : 'the download failed a short while ago'));
  let lastWrite = 0;
  await writeHostStatus(stateDir, { pid: process.pid, state: 'installing', text: 'starting the download' });
  try {
    await install(line => { if (Date.now() - lastWrite > 700) { lastWrite = Date.now(); void writeHostStatus(stateDir, { pid: process.pid, state: 'installing', text: line }); } });
  } catch (error) {
    await fs.writeFile(marker, JSON.stringify({ at: Date.now(), ok: false }), { mode: 0o600 }).catch(quiet('agent/computer/browser-launch'));
    throw new Error(noBrowserMessage(error instanceof Error ? error.message : String(error)));
  }
  await fs.writeFile(marker, JSON.stringify({ at: Date.now(), ok: true }), { mode: 0o600 }).catch(quiet('agent/computer/browser-launch'));
  await writeHostStatus(stateDir, { pid: process.pid, state: 'starting' });
  try { return await launch(); }
  catch (error) { throw new Error(noBrowserMessage(error instanceof Error ? error.message.split('\n')[0]! : String(error))); }
}

export function noBrowserMessage(why: string): string {
  const where = process.platform === 'win32' ? 'Microsoft Edge comes with Windows; Chrome is at https://www.google.com/chrome/' : process.platform === 'darwin' ? 'Install Google Chrome from https://www.google.com/chrome/' : 'Install Google Chrome (https://www.google.com/chrome/) or Chromium from your package manager';
  return `ClikCode needs Google Chrome or Microsoft Edge to open web pages, and neither is installed. It tried to fetch its own Chromium and could not (${why}). ${where}, or run: npx playwright-core install chromium${process.platform === 'linux' ? ' (add --with-deps as root if libraries are missing)' : ''}. Then open the page again.`;
}

/** What the worker tells the agent while the host is fetching Chromium. */
export function installingMessage(status: HostStatus): string {
  return `Neither Chrome nor Edge is installed, so ClikCode is downloading its own Chromium (a few hundred MB, once). Progress: ${status.text ?? 'starting'}. This takes a few minutes: wait, then open the page again.`;
}

export function browserHostFailure(status: HostStatus): Error {
  const pressure = status.pressure;
  return pressure ? new ResourceBusyError(pressure.resource, pressure.percent) : new Error(status.text);
}
