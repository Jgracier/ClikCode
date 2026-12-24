import type { HarnessSession } from './model.js';

type ModelSelection = Pick<HarnessSession, 'route' | 'provider' | 'nativeHarness' | 'accountId' | 'model' | 'gatewayAgentId'>;

/** Identity of the configuration a model report describes. A worker can
 * finish publishing a report after another process changes the selection. */
export function modelSelectionKey(session: ModelSelection): string {
  return JSON.stringify([session.route, session.provider, session.nativeHarness, session.accountId, session.model, session.gatewayAgentId]);
}

/** A matching report may name a vendor substitution. Older reports have no
 * selection identity, so an explicit model takes precedence over them. */
export function sessionDisplayModel(session: ModelSelection & Pick<HarnessSession, 'reported'>): string | null | undefined {
  const report = session.reported;
  if (report?.model && (report.modelSelection === undefined ? !session.model : report.modelSelection === modelSelectionKey(session))) {
    return report.model;
  }
  return session.model;
}
