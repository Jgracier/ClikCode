/** A turn that could not run because the account is signed out: typed, so the surface can offer a sign-in instead of showing a
 * bare error. The message is the vendor's / ClikCode's own wording, unchanged (the terminal reads only that). */
export class NotSignedInError extends Error {
  readonly reason = 'not-signed-in' as const;
  constructor(message: string, readonly harness: string, readonly provider: string, readonly name: string, options?: { cause?: unknown }) {
    super(message, options);
  }
}

/** The `turn-error` fields a signed-out failure adds (worker/protocol.ts): absent for any other failure. */
export function notSignedInFields(error: unknown): { reason: 'not-signed-in'; provider: string; harness: string; name: string } | Record<string, never> {
  return error instanceof NotSignedInError ? { reason: error.reason, provider: error.provider, harness: error.harness, name: error.name } : {};
}
