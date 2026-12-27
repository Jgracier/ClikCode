/** Signing in to where a user's private models are (Hugging Face), through ClikDeploy: the same OAuth connection the canvas makes,
 * so a sign-in done in either place counts in both. ClikDeploy keeps the token; ClikCode only opens the link and waits for it. */
import { withSignIn } from '../../../commands/account.js';
import type { HarnessPrompter } from '../../../harness/prompter.js';
import type { HostedSignIn } from '../../../hosted-models/types.js';
import { sleep } from '../../../runtime/sleep.js';
import { SignInCancelled, type SignInScreen } from '../../../login/vendor-sign-in.js';
import { modelSources, request } from './private-models.js';

const POLL_MS = 2_000;
const TIMEOUT_MS = 5 * 60_000;
/** ClikDeploy's page for a sign-in started outside the browser: it says the window can be closed. */
const DONE_PAGE = '/api/connectors/oauth/callback?cli_done=1';

/** Runs the sign-in on `prompter`'s sign-in screen; resolves once ClikDeploy has the connection. */
export async function signInToModelSource(
  signIn: HostedSignIn, prompter: Pick<HarnessPrompter, 'signInScreen' | 'activity'>, wait: (ms: number, signal?: AbortSignal) => Promise<void> = sleep,
): Promise<void> {
  let screen: SignInScreen | undefined;
  const screenOf = prompter.signInScreen?.bind(prompter);
  await withSignIn({
    ...(screenOf ? { signInScreen: (name: string) => { screen = screenOf(name); return screen; } } : {}),
    activity: (message: string) => prompter.activity?.(message),
  }, signIn.name, async () => {
    const signal = screen?.signal;
    const { authorizationUrl } = await request<{ authorizationUrl: string }>(
      `/api/connectors/${encodeURIComponent(signIn.connectorId)}/oauth/start?${new URLSearchParams({ return_to: DONE_PAGE })}`, signal ? { signal } : {});
    if (screen) screen.show({ url: authorizationUrl });
    else prompter.activity?.(`Sign in to ${signIn.name}: ${authorizationUrl}`);
    for (let waited = 0; waited < TIMEOUT_MS; waited += POLL_MS) {
      await wait(POLL_MS, signal);
      if (signal?.aborted) throw new SignInCancelled(signIn.name);
      // One poll with no answer is not the sign-in's failure: the next one asks again.
      const sources = await modelSources(signal).catch(() => undefined); // fallback-ok: retried until the timeout below says so
      if (sources?.some((item) => item.id === signIn.sourceId && item.connected)) return;
    }
    throw new Error(`no answer from ${signIn.name} in 5 minutes`);
  });
  prompter.activity?.(`Signed in to ${signIn.name}. Your private models are in Hosted AI: search for one by name.`);
}
