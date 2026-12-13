/** What a ClikDeploy refusal of this chat's key means, in plain words, from the code the platform's 401 carries (BEARER_EXPIRED: the key
 * ended; BEARER_INVALID: never known, or revoked) and from whose key it was: the one a canvas turn handed this chat, or this machine's. */

export const CHAT_KEY_ENDED = 'This chat\'s ClikDeploy key has ended: the canvas turn that handed it is over, or it was revoked. Send a new message from the ClikDeploy canvas so it hands this chat a fresh one. Nothing was run with another key.';
export const SIGN_IN_AGAIN = 'ClikDeploy refused the saved sign-in (it expired or was revoked). Sign in again with `clikdeploy login` or `clikcode gateway login`; the ClikDeploy tools use the new sign-in on their next call.';
export const NOT_SUPER_ADMIN = 'The ClikDeploy key this chat uses is not a super admin\'s. Sign in as the super admin with `clikdeploy login`, then try again.';

/** The platform's refusal code in an error or body text (`"code":"BEARER_EXPIRED"`), when it sent one. */
export function refusalCode(text: string): string | undefined {
  return /"code"\s*:\s*"([A-Z][A-Z0-9_]*)"/.exec(text)?.[1];
}

/** The words for a refused key: `handed` is a key a canvas turn handed this chat. */
export function keyRefusal(status: number, text: string, handed: boolean): string {
  if (status === 403) return NOT_SUPER_ADMIN;
  const code = refusalCode(text);
  const why = code === 'BEARER_EXPIRED' ? ' (it expired)' : code === 'BEARER_INVALID' ? ' (ClikDeploy no longer knows it)' : '';
  return handed ? CHAT_KEY_ENDED.replace('has ended:', `has ended${why}:`) : SIGN_IN_AGAIN;
}
