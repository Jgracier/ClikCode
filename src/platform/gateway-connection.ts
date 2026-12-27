/** The hosted model service's base URL and the credential for it, or the error that says how to connect.
 * Everything that talks to the service (its model list, its usage, its turns) resolves them here, identically. */
import type Conf from 'conf';
import { harnessCommand } from '../session/state/paths.js';
import { gatewayService } from './gateway.js';

export function gatewayConnection(config: Conf): { baseUrl: string; apiKey: string } {
  const service = gatewayService();
  const baseUrl = service.getApiUrl(config).replace(/\/$/, '');
  const apiKey = service.getApiKeyForUrl(config, baseUrl);
  if (!apiKey) throw new Error(`${service.label} is not connected; run \`${harnessCommand()} gateway login\` first`);
  return { baseUrl, apiKey };
}
