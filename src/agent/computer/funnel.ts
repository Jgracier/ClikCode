/** The handoff desk on the public internet, through the user's own Tailscale: `tailscale funnel` publishes this computer's desk at
 * `https://<computer>.<tailnet>.ts.net[:port]/`, terminated by Tailscale with a certificate it holds for that name, so a link opens from
 * any device -- one that is not on the tailnet, one that cannot reach 100.x addresses, a phone's own browser -- and needs nothing of
 * ClikDeploy. The desk's random path (handoff-desk.ts) is still the only secret; Tailscale sees the traffic as it would for any
 * Funnel, and no other party does.
 *
 * Publishing is the person's choice (`clikcode computer public on`, settings.ts publicLinksAllowed); off, nothing is published. Funnel
 * itself is an account setting, not ours: it needs HTTPS certificates on for the tailnet and the `funnel` attribute on this computer.
 * When either is missing nothing is published and the reason is kept, so the link says that it opens only on the tailnet and why,
 * never that it works everywhere.
 *
 * Funnel runs in the foreground, as a child of the browser host: Tailscale drops a foreground Funnel when its command ends, so the
 * desk is public only while the host that serves it lives, and a host that crashed (or a lane that stopped) leaves nothing on the
 * internet. The host's scope ends the child with it (browser-host.ts endScopeLeftovers). */
import { spawn } from 'node:child_process';
import { lifecycle } from '../../runtime/lifecycle-log.js';
import { runCli } from './run-cli.js';

/** The HTTPS ports Funnel may serve on. The first lane takes 443; each other lane the next one. */
export const FUNNEL_PORTS = [443, 8443, 10000] as const;

interface TailscaleStatus {
  BackendState?: string;
  CertDomains?: string[] | null;
  Self?: { DNSName?: string; Capabilities?: string[]; CapMap?: Record<string, unknown> | null };
}

export type FunnelAvailability = { ok: true; name: string } | { ok: false; why: string };

const FUNNEL_CAP = /(^|\/)funnel$/;

/** Whether this computer can publish through Funnel now, from what `tailscale status --json` says. Pure: the caller runs the CLI. */
export function funnelAvailability(status: TailscaleStatus | undefined): FunnelAvailability {
  if (!status) return { ok: false, why: 'Tailscale did not answer, so the link opens only where this computer is reachable.' };
  if (status.BackendState !== 'Running') return { ok: false, why: `Tailscale is ${status.BackendState ? status.BackendState.toLowerCase() : 'not running'} on this computer.` };
  const name = status.Self?.DNSName?.replace(/\.$/, '');
  if (!name) return { ok: false, why: 'This computer has no Tailscale DNS name (MagicDNS is off).' };
  if (!status.CertDomains?.includes(name)) return { ok: false, why: 'HTTPS certificates are not switched on for this tailnet (Tailscale admin console, DNS, HTTPS Certificates).' };
  const caps = [...(status.Self?.Capabilities ?? []), ...Object.keys(status.Self?.CapMap ?? {})];
  if (!caps.some(cap => FUNNEL_CAP.test(cap))) return { ok: false, why: 'Funnel is not allowed for this computer (add the `funnel` node attribute to the tailnet policy).' };
  return { ok: true, name };
}

async function readStatus(signal?: AbortSignal): Promise<TailscaleStatus | undefined> {
  const result = await runCli('tailscale', ['status', '--json'], { timeoutMs: 8_000, maxChars: 2_000_000, ...(signal ? { signal } : {}) });
  if (result.missing || result.code !== 0) return undefined;
  try { return JSON.parse(result.text) as TailscaleStatus; } catch { return undefined; } // fallback-ok: unreadable status is "Tailscale did not answer", said in the reason
}

/** The HTTPS port for the lane at `index` among the lanes, or undefined when Funnel has no port left for it. */
export const funnelPortFor = (index: number): number | undefined => FUNNEL_PORTS[index];

export interface Published {
  /** `https://name[:port]`, no trailing slash. */
  readonly base: string;
  stop(): Promise<void>;
}

/** Publish `localPort` (127.0.0.1) on Funnel's `publicPort`, for as long as the returned `stop` is not called and this process lives.
 * Undefined with the reason when it cannot be done; nothing is left published then. Ready when Tailscale says the address is
 * available on the internet; its own refusal (the command ending) is the reason otherwise. */
export async function publishDesk(localPort: number, publicPort: number | undefined, signal?: AbortSignal): Promise<{ published: Published } | { why: string }> {
  if (publicPort === undefined) return { why: 'Funnel has no HTTPS port left for this browser lane (it offers 443, 8443 and 10000).' };
  const available = funnelAvailability(await readStatus(signal));
  if (!available.ok) return { why: available.why };
  // A Funnel an earlier ClikCode left running in the background (`--bg` outlived its host) on this port is ended first: from here on
  // a Funnel lives only as long as the host that asked for it.
  await withdrawBackground(localPort);
  const child = spawn('tailscale', ['funnel', `--https=${publicPort}`, `http://127.0.0.1:${localPort}`], { stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = new Promise<void>(resolve => child.once('close', () => resolve()));
  const ready = await new Promise<{ ok: true } | { why: string }>(resolve => {
    let said = '';
    const done = (outcome: { ok: true } | { why: string }): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      child.stdout.off('data', hear); child.stderr.off('data', hear);
      resolve(outcome);
    };
    const hear = (chunk: Buffer): void => { said += chunk.toString('utf8'); if (/Available on the internet/i.test(said)) done({ ok: true }); };
    const onAbort = (): void => done({ why: 'Publishing was stopped.' });
    const timer = setTimeout(() => done({ why: 'Tailscale did not publish the desk on Funnel within 15 seconds.' }), 15_000);
    child.stdout.on('data', hear); child.stderr.on('data', hear);
    child.once('error', error => done({ why: `Tailscale could not be run (${error.message.slice(0, 120)}).` }));
    child.once('close', () => done({ why: `Tailscale refused to publish the desk on Funnel (${said.replace(/https?:\/\/\S+/g, '').trim().split('\n')[0]?.slice(0, 160) || 'no reason given'}).` }));
    if (signal?.aborted) onAbort(); else signal?.addEventListener('abort', onAbort, { once: true });
  });
  if ('why' in ready) { child.kill('SIGTERM'); return ready; }
  // What it prints from here on (each visit) is not read.
  child.stdout.resume(); child.stderr.resume();
  child.once('close', code => lifecycle('handoff.desk.unpublished', { port: publicPort, code: code ?? undefined }));
  const base = `https://${available.name}${publicPort === 443 ? '' : `:${publicPort}`}`;
  lifecycle('handoff.desk.published', { name: available.name, port: publicPort });
  return {
    published: {
      base,
      async stop() {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
        await exited;
      },
    },
  };
}

/** Background Funnels (from `--bg`) that send to `localPort`: ended, each by its HTTPS port. Only the ones pointing at this desk's port. */
async function withdrawBackground(localPort: number): Promise<void> {
  const result = await runCli('tailscale', ['funnel', 'status', '--json'], { timeoutMs: 8_000, maxChars: 200_000 });
  if (result.missing || result.code !== 0) return;
  let config: { Web?: Record<string, { Handlers?: Record<string, { Proxy?: string }> }> };
  try { config = JSON.parse(result.text) as typeof config; } catch { return; } // fallback-ok: an unreadable status names no Funnel of ours
  const target = new RegExp(`^http://(127\\.0\\.0\\.1|localhost):${localPort}/?$`);
  for (const [hostPort, web] of Object.entries(config.Web ?? {})) {
    if (!Object.values(web.Handlers ?? {}).some(handler => target.test(handler.Proxy ?? ''))) continue;
    const port = hostPort.split(':').at(-1);
    const off = await runCli('tailscale', ['funnel', `--https=${port}`, 'off'], { timeoutMs: 10_000, maxChars: 2_000 });
    lifecycle('handoff.desk.background_funnel_ended', { port, ok: off.code === 0 });
  }
}
