/** Interpret only explicit authentication signals; arbitrary successful
 * output (for example, an account's usage report) must remain indeterminate. */
export function nativeStatusSignedIn(nativeStatus: string): boolean | undefined {
  try {
    const parsed = JSON.parse(nativeStatus) as {
      loggedIn?: unknown; logged_in?: unknown; isAuthenticated?: unknown; planName?: unknown; amountRemaining?: unknown;
    };
    if (!parsed || typeof parsed !== 'object') return undefined;
    if (parsed.loggedIn === false || parsed.logged_in === false || parsed.isAuthenticated === false) return false;
    if (parsed.loggedIn === true || parsed.logged_in === true || parsed.isAuthenticated === true) return true;
    // Auggie's `account status --json` is a credit report with no loggedIn
    // field; receiving it at all means the account answered while signed in.
    if (typeof parsed.planName === 'string' || 'amountRemaining' in parsed) return true;
    return undefined;
  } catch { /* fail-open-ok: non-JSON output is checked by the explicit text rules below */ }
  const normalized = nativeStatus.toLowerCase();
  if (/\b(not(?: currently)? (?:logged in|signed in|authenticated)|signed out|logged out|unauthenticated|login required)\b/.test(normalized)) return false;
  if (/\b(logged in|signed in|authenticated)\b/.test(normalized)) return true;
  return undefined;
}
