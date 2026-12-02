/** Review and remove saved logins. Everything is asked through the user's own
 * prompt, so the usernames are shown to them and never returned to a caller:
 * the result is a count. */
import type { TurnObserver } from '../../turn/observer.js';
import { allSavedLogins, removeSavedLogin } from './credential-vault.js';
import { uniqueLabels } from './login-fields.js';
import { LoginError } from './login-error.js';
import { askPrivateChoice } from './private-login-prompt.js';

const DONE = 'Done';

/** A choice, where the user closing the list is an answer (leave), not a failure. A request that
 * ended (`signal` aborted) still throws. */
async function choose(observer: TurnObserver, prompt: string, options: readonly string[], signal?: AbortSignal): Promise<string | undefined> {
  try { return await askPrivateChoice(observer, 'Saved logins', prompt, options, signal); }
  catch (error) { if (error instanceof LoginError && !signal?.aborted) return undefined; throw error; }
}

export async function manageSavedLogins(observer: TurnObserver, stateDir: string, signal?: AbortSignal): Promise<string> {
  let removed = 0;
  for (;;) {
    const logins = await allSavedLogins(stateDir);
    if (!logins.length) return removed ? `Removed ${removed} saved login${removed === 1 ? '' : 's'}. None remain.` : 'No saved logins.';
    const labels = uniqueLabels(logins.map(login => `${login.site} · ${login.label}`));
    const picked = await choose(observer, 'Choose a login to remove', [...labels, DONE], signal);
    const login = picked && picked !== DONE ? logins[labels.indexOf(picked)] : undefined;
    if (!login) break;
    const sure = await choose(observer, 'Remove the selected login?', ['Remove', 'Keep'], signal);
    if (sure === 'Remove' && await removeSavedLogin(stateDir, login.id)) removed++;
  }
  return removed ? `Removed ${removed} saved login${removed === 1 ? '' : 's'}.` : 'No saved logins were removed.';
}
