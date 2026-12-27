/** Whether ClikDeploy now holds an active connection for a connector: asked of ClikDeploy, never read from what a command printed. */
import { runCli } from '../../agent/computer/run-cli.js';
import { firstJsonObject, say } from '../../agent/computer/delivery-support.js';

type Shown = { status?: string; message?: string; data?: { connection?: { status?: string } | null; accounts?: { status?: string }[] } };
/** Whether ClikDeploy now holds an active connection for the connector: asked of ClikDeploy, not read from the connect command's output. */
export async function connectionState(integration: string, signal?: AbortSignal): Promise<{ connected: boolean; reason?: string }> {
  const shown = await runCli('clikdeploy', ['integrations', 'show', integration], { signal, timeoutMs: 60_000, maxChars: 4_000_000 });
  if (shown.missing) return { connected: false, reason: 'the clikdeploy command is not installed on this computer' };
  const parsed = firstJsonObject<Shown>(shown.text);
  if (!parsed) return { connected: false, reason: `could not read the connection back (${say(shown.text) || 'no answer'})` };
  if (parsed.status === 'error') return { connected: false, reason: `could not read the connection back (${(parsed.message ?? 'error').split('\n')[0]})` };
  const statuses = [parsed.data?.connection?.status, ...(parsed.data?.accounts ?? []).map(account => account.status)].filter(Boolean);
  if (statuses.includes('active')) return { connected: true };
  return { connected: false, reason: statuses.length ? `${integration} shows a connection with status "${statuses[0]}", not active` : `ClikDeploy shows no connection for ${integration}` };
}

