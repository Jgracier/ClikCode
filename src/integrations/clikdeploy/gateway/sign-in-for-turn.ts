/** Signing in to the Gateway because a turn was refused as signed out (401/403 from its API).
 *
 * The same outcome a vendor's refusal gets (turn/vendor-sign-in.ts signInForTurn): sign in once,
 * on the screen the user is at, and run the turn again. The Gateway's sign-in is its own device
 * flow (commands/gateway.ts gatewayLogin): a link to open, then a poll until the browser
 * finishes. A terminal or the editor runs it on its sign-in screen; a worker, which has none,
 * asks one window showing the conversation to run it (TurnObserver.signIn), as it does a
 * vendor's. With no one watching, nothing is asked and the refusal stands. */
import Conf from 'conf';
import { gatewayLogin } from './login.js';
import { withSignIn } from '../../../commands/account.js';
import { turnCancelledError } from '../../../agent/cancellation.js';
import { SignInCancelled, type SignInScreen } from '../../../login/vendor-sign-in.js';
import { SignInEnded, type TurnObserver } from '../../../turn/observer.js';
import { GATEWAY_LABEL } from '../../../session/route.js';
import { sleep as sleepFor } from '../../../runtime/sleep.js';

type Login = typeof gatewayLogin;

/** The one Google-or-GitHub choice. `offerLocal`: a model on this computer beside them, which needs no sign-in (the provider picker). */
const SIGN_IN_CHOICES = ['Continue with Google', 'Continue with GitHub'] as const;
const LOCAL_CHOICE = 'Use a model on this computer · free, works offline, no sign-in';

/** The Gateway's device sign-in on `screen`: Google or GitHub, then its link,
 * polled until the browser finishes. Without a screen, Google, and the link
 * goes to `show`. `local`: the person chose a model on this computer instead (offered only with `offerLocal`). */
export async function gatewaySignIn(
  config: Conf, screen: SignInScreen | undefined, show: (line: string) => void, signal?: AbortSignal, login: Login = gatewayLogin, offerLocal = false,
): Promise<'signed-in' | 'local'> {
  const stops = [screen?.signal, signal].filter((stop): stop is AbortSignal => stop !== undefined);
  const sleep = (ms: number): Promise<void> => sleepFor(ms, stops.length ? AbortSignal.any(stops) : undefined, turnCancelledError);
  const choice = screen ? await screen.choose(`Sign in to ${GATEWAY_LABEL}`, [...SIGN_IN_CHOICES, ...(offerLocal ? [LOCAL_CHOICE] : [])], 0) : 0;
  if (choice === undefined) throw new SignInCancelled(GATEWAY_LABEL);
  if (choice === SIGN_IN_CHOICES.length) return 'local';
  await login(config, { google: choice === 0, github: choice === 1 }, {
    log: () => undefined,
    sleep,
    showLink: (url) => {
      if (screen) screen.show({ url });
      else show(`Sign in to ${GATEWAY_LABEL}: ${url}`);
    },
  });
  return 'signed-in';
}

/** A window running the Gateway's sign-in its worker asked for (worker/window-sign-in.ts). */
export async function gatewaySignInHere(screen: SignInScreen | undefined): Promise<void> {
  await gatewaySignIn(new Conf({ projectName: 'clikcode', configFileMode: 0o600 }), screen, () => undefined);
}

/** The Gateway's sign-in where the person is, run here: on `prompter`'s sign-in screen when it has one (withSignIn says how it ended),
 * else its link said in an activity line. The turn's sign-in (below, with no window of its own) and the provider picker both use it. */
export async function gatewaySignInWhereShown(
  config: Conf, prompter: { activity?(message: string): void; signInScreen?(name: string): SignInScreen },
  signal?: AbortSignal, login: Login = gatewayLogin, offerLocal = false,
): Promise<'signed-in' | 'local'> {
  const screenOf = prompter.signInScreen?.bind(prompter);
  if (!screenOf) return gatewaySignIn(config, undefined, (line) => prompter.activity?.(line), signal, login, offerLocal);
  let screen: SignInScreen | undefined;
  return withSignIn({
    signInScreen: (name: string) => { screen = screenOf(name); return screen; },
    activity: (message: string) => prompter.activity?.(message),
  }, GATEWAY_LABEL, () => gatewaySignIn(config, screen, (line) => prompter.activity?.(line), signal, login, offerLocal));
}

/** True when the Gateway is signed in afterwards; false when there was no one to ask or the
 * sign-in did not finish (what went wrong has been said where it ran). */
export async function signInGatewayForTurn(
  config: Conf, prompter: TurnObserver | undefined, signal?: AbortSignal, login: Login = gatewayLogin,
): Promise<boolean> {
  if (!prompter) return false;
  const shown = Boolean((prompter as { signInScreen?: unknown }).signInScreen);
  try {
    if (prompter.signIn) await prompter.signIn({ kind: 'gateway', name: GATEWAY_LABEL }, signal);
    else await gatewaySignInWhereShown(config, prompter, signal, login);
    return true;
  } catch (error) {
    if (signal?.aborted) throw turnCancelledError();
    if (!shown && !(error instanceof SignInEnded)) prompter.activity(`sign-in to ${GATEWAY_LABEL} did not finish: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}
