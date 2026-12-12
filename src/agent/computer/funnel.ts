/** The handoff desk on the public internet, through the user's own Tailscale: `tailscale funnel` publishes this computer's desk at
 * `https://<computer>.<tailnet>.ts.net[:port]/`, terminated by Tailscale with a certificate it holds for that name, so a link opens from
 * any device -- one that is not on the tailnet, one that cannot reach 100.x addresses, a phone's own browser -- and needs nothing of
 * ClikDeploy. The desk's random path (handoff-desk.ts) is still the only secret; Tailscale sees the traffic as it would for any
 * Funnel, and no other party does.
 *
 * Funnel is an account setting, not ours: it needs HTTPS certificates on for the tailnet and the `funnel` attribute on this
 * computer. When either is missing nothing is published and the reason is kept, so the link says that it opens only on the
 * tailnet and why, never that it works everywhere. */
import { lifecycle, quiet } from '../../runtime/lifecycle-log.js';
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

/** Publish `localPort` (127.0.0.1) on Funnel's `publicPort`. Undefined with the reason when it cannot be done; nothing is left published then. */
export async function publishDesk(localPort: number, publicPort: number | undefined, signal?: AbortSignal): Promise<{ published: Published } | { why: string }> {
  if (publicPort === undefined) return { why: 'Funnel has no HTTPS port left for this browser lane (it offers 443, 8443 and 10000).' };
  const available = funnelAvailability(await readStatus(signal));
  if (!available.ok) return { why: available.why };
  const result = await runCli('tailscale', ['funnel', '--bg', `--https=${publicPort}`, `http://127.0.0.1:${localPort}`], { timeoutMs: 15_000, maxChars: 4_000, ...(signal ? { signal } : {}) });
  if (result.code !== 0) return { why: `Tailscale refused to publish the desk on Funnel (${result.text.replace(/https?:\/\/\S+/g, '').trim().split('\n')[0]?.slice(0, 160) || 'no reason given'}).` };
  const base = `https://${available.name}${publicPort === 443 ? '' : `:${publicPort}`}`;
  lifecycle('handoff.desk.published', { name: available.name, port: publicPort });
  return {
    published: {
      base,
      async stop() {
        const off = await runCli('tailscale', ['funnel', `--https=${publicPort}`, 'off'], { timeoutMs: 10_000, maxChars: 2_000 });
        if (off.code !== 0) quiet('agent/computer/funnel')(new Error(`funnel off ${publicPort}: ${off.text.slice(0, 120)}`));
      },
    },
  };
}
