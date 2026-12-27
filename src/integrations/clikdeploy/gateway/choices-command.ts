import type Conf from 'conf';
import { readChoices, saveChoice } from '../../../platform/gateway.js';
import { emitResult } from '../../../cli/structured-output.js';

/** `clikcode gateway choices [slot] [model|default]`: what the account speaks and hears with, what the Gateway offers now (with prices), and one place to change it. */
export async function gatewayChoices(config: Conf, slot?: string, model?: string): Promise<void> {
  if (slot && model !== undefined) {
    const slots = await saveChoice({ config }, slot, model === 'default' ? null : model);
    emitResult({ saved: { slot, model: model === 'default' ? null : model }, slots });
    return;
  }
  const slots = await readChoices({ config });
  emitResult({ slots: slot ? slots.filter((entry) => entry.slot === slot) : slots });
}
