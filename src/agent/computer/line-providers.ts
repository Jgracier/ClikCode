/** The registry every consumer reads through, with the providers ClikCode ships: this machine's own, then ClikDeploy's attached lines.
 * Adding a source is `lines.register(provider)` (or a row in the `lineProviders` order setting), never a branch in a consumer. */
import { clikDeployLineProvider } from '../../integrations/clikdeploy/lines.js';
import { createLocalLineProvider } from './line-provider-local.js';
import { LineRegistry } from './line-provider.js';

export const lines = new LineRegistry().register(createLocalLineProvider()).register(clikDeployLineProvider());
