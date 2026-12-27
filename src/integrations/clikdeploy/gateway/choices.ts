/** The account's AI choices (what real-time voice speaks and hears with), read and saved at ClikDeploy: the same route, the same options and the same
 * account setting the web bar and the phone use (GET/PUT /api/user/ai-choices). The terminal keeps no copy. */
import { fallback } from '../../../runtime/lifecycle-log.js';
import type Conf from 'conf';
import { gatewayConnection } from '../../../platform/gateway-connection.js';
import { CLIKCODE_USER_AGENT } from '../../../version.js';

export interface ChoiceOption { model: string; name: string; vendor?: string; price?: string; limits?: string; available?: boolean | null }
export interface ChoiceSlot { slot: string; label: string; choice: { source: 'account' | 'default'; selected?: ChoiceOption; why?: string }; options: ChoiceOption[] }

async function call(options: { config: Conf; fetchImpl?: typeof fetch }, init: { method?: 'PUT'; body?: unknown } = {}): Promise<ChoiceSlot[]> {
  const { baseUrl, apiKey } = gatewayConnection(options.config);
  const response = await (options.fetchImpl ?? fetch)(`${new URL(baseUrl).origin}/api/user/ai-choices`, {
    ...(init.method ? { method: init.method, body: JSON.stringify(init.body) } : {}),
    headers: { authorization: `Bearer ${apiKey}`, accept: 'application/json', 'user-agent': CLIKCODE_USER_AGENT, ...(init.method ? { 'content-type': 'application/json' } : {}) },
    signal: AbortSignal.timeout(15_000),
  });
  const body = await response.json().catch(fallback('gateway/choices', {})) as { slots?: ChoiceSlot[]; error?: string | { message?: string } };
  if (!response.ok || !Array.isArray(body.slots)) {
    const said = typeof body.error === 'string' ? body.error : body.error?.message;
    throw new Error(said ?? `ClikDeploy did not return your choices (HTTP ${response.status})`);
  }
  return body.slots;
}

export const readChoices = (options: { config: Conf; fetchImpl?: typeof fetch }): Promise<ChoiceSlot[]> => call(options);
/** Save one pick; `model` null puts the slot back on the default. The server refuses a model it does not offer. */
export const saveChoice = (options: { config: Conf; fetchImpl?: typeof fetch }, slot: string, model: string | null): Promise<ChoiceSlot[]> => call(options, { method: 'PUT', body: { slot, model } });
