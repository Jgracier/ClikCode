/** A vendor sign-in the WORKER runs, for windows that are only there for a
 * moment (the canvas's ide-bridge serves one call, then is stopped). The
 * login is the worker's child, so it outlives any window's call: a window
 * attaches to it (`sign-in-state`), answers it (`sign-in-input`), cancels it
 * (`sign-in-cancel`); never starts a second one for the same account while
 * one is pending; and its leaving does not end it. The same ServiceLogin
 * state machine as the accounts service's `/v1/logins` (service/logins.ts). */
import { withLoginArgv } from '../harness/login-argv.js';
import { loginNativeHarness, withSignInScreen } from '../harness/transport/native/login.js';
import { localHarnessForCommand } from '../runtime/lazy-bridge.js';
import { ServiceLogin, type LoginDriver, type LoginView } from '../service/logins.js';
import type { SignInRequest } from '../turn/observer.js';
import type { WorkerEvent } from './protocol.js';

type Vendor = Extract<SignInRequest, { command: string }>;

/** One sign-in per account: the harness and the profile it signs in to. */
export function ownedSignInKey(request: Vendor): string {
  return `${request.command}\n${JSON.stringify(Object.entries(request.environment).sort(([a], [b]) => a.localeCompare(b)))}`;
}

export function ownedSignInDriver(request: Vendor, login: typeof loginNativeHarness = loginNativeHarness): LoginDriver {
  return {
    resolve: () => undefined,
    needsInstall: async () => false,
    install: async () => undefined,
    signIn: async (_command, _options, screen) => {
      const harness = localHarnessForCommand(request.command);
      if (!harness) throw new Error(`unknown harness ${request.command}`);
      await withSignInScreen(screen, () => login(withLoginArgv(harness, request.argv), request.environment));
      return { id: request.command };
    },
  };
}

export function ownedSignIn(request: Vendor, login?: typeof loginNativeHarness): ServiceLogin {
  const owned = new ServiceLogin(request.provider ?? request.command);
  void owned.run(ownedSignInDriver(request, login), request.command, {});
  return owned;
}

export function signInStateEvent(id: string, name: string, view: LoginView): WorkerEvent & { type: 'sign-in-state' } {
  return {
    type: 'sign-in-state', id, name, state: view.state,
    ...(view.verificationUrl ? { verificationUrl: view.verificationUrl } : {}),
    ...(view.userCode ? { userCode: view.userCode } : {}),
    ...(view.inputId ? { inputId: view.inputId } : {}),
    ...(view.prompt ? { prompt: view.prompt } : {}),
    ...(view.choices ? { choices: view.choices } : {}),
    ...(view.secret ? { secret: true } : {}),
    ...(view.acceptsInput ? { acceptsInput: true } : {}),
    ...(view.error ? { error: view.error } : {}),
    ...(view.outcome ? { outcome: view.outcome } : {}),
    ...(view.reason ? { reason: view.reason } : {}),
  };
}
