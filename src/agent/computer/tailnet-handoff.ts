/** This computer's address on the user's own Tailscale network, which the live view's desk listens on (and nowhere else on a network). */
import { networkInterfaces } from 'node:os';
import { quiet } from '../../runtime/lifecycle-log.js';
import { runCli } from './run-cli.js';

const inTailscaleRange = (address: string): boolean => {
  const [a, b] = address.split('.').map(Number);
  return a === 100 && b! >= 64 && b! <= 127;
};

/** This computer's Tailscale IPv4 address, if it is on a tailnet. 100.64.0.0/10 alone proves nothing: it is the carrier-grade
 * NAT range, and an ISP or a phone hotspot hands out addresses in it, so binding to one would serve the handoff to the ISP's
 * network. An address counts only on Tailscale's own interface (`tailscale0` on Linux, "Tailscale" on Windows) or when it is
 * the address `tailscale ip -4` reports (`confirmed`; macOS names the interface utunN) and some interface here holds it. */
export function tailnetAddress(interfaces = networkInterfaces(), confirmed?: string): string | undefined {
  let byName: string | undefined;
  let byConfirmed: string | undefined;
  for (const [name, list] of Object.entries(interfaces)) {
    for (const entry of list ?? []) {
      if (entry.family !== 'IPv4' || entry.internal || !inTailscaleRange(entry.address)) continue;
      if (/^tailscale/i.test(name)) byName ??= entry.address;
      if (confirmed && entry.address === confirmed) byConfirmed ??= entry.address;
    }
  }
  return byConfirmed ?? byName;
}

/** `tailscale ip -4`, asked with a short timeout: the address the Tailscale daemon itself says is this computer's. */
async function tailscaleIp(signal?: AbortSignal): Promise<string | undefined> {
  const candidates = process.platform === 'darwin' ? ['tailscale', '/Applications/Tailscale.app/Contents/MacOS/Tailscale'] : ['tailscale'];
  for (const command of candidates) {
    const result = await runCli(command, ['ip', '-4'], { timeoutMs: 5_000, maxChars: 1_000, ...(signal ? { signal } : {}) });
    if (result.missing) continue;
    const address = result.code === 0 ? result.text.split(/\s+/).find(inTailscaleRange) : undefined;
    if (address) return address;
  }
  return undefined;
}

/** The address to serve a handoff on: Tailscale's interface when it is named as such, else the one the daemon reports. */
export async function findTailnetAddress(options: { interfaces?: ReturnType<typeof networkInterfaces>; ask?: (signal?: AbortSignal) => Promise<string | undefined>; signal?: AbortSignal } = {}): Promise<string | undefined> {
  const interfaces = options.interfaces ?? networkInterfaces();
  const byName = tailnetAddress(interfaces);
  if (byName) return byName;
  const confirmed = await (options.ask ?? tailscaleIp)(options.signal).catch(quiet('agent/computer/tailnet-handoff'));
  return confirmed ? tailnetAddress(interfaces, confirmed) : undefined;
}
