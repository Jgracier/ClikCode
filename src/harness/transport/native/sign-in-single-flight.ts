/** One sign-in per account at a time, across every window and process on the machine.
 *
 * A vendor login ends when its credential file changes and is present (login.ts), which cannot tell whose write it saw. Two logins on
 * one profile -- the terminal and the phone bridge each answering the same "not signed in" -- each took the other's write for its own,
 * each went on to store the account, and one login ended up as several records. The first request takes the account's lease and runs;
 * the rest wait on it, and when it ends use what it left (`landedSince`) instead of opening a login of their own. One that ended
 * with nothing signed in hands the account to the next waiter, who then runs. A held lease is refreshed while its holder lives and
 * is lost when it dies (session/store/locks.ts tryLease), so a login that was killed never blocks the account. */
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { SignInCancelled } from '../../../gateway/login/vendor-sign-in.js';
import { lifecycle } from '../../../runtime/lifecycle-log.js';
import { sleep } from '../../../runtime/sleep.js';
import { stateDirectory } from '../../../session/store/paths.js';
import { tryLease } from '../../../session/store/locks.js';

const POLL_MS = 500;

export interface SignInFlight {
  /** What one sign-in is for: the harness and the profile it signs in to. */
  key: string;
  displayName: string;
  /** Whether the credential is on disk now and differs from when this request began: another sign-in landed it. */
  landedSince: () => Promise<boolean>;
  signal?: AbortSignal | undefined;
  /** Where the lease files live, and how often a waiter looks. Tests set both. */
  dir?: string;
  pollMs?: number;
}

/** `'ran'`: this request ran the sign-in. `'joined'`: another one had it under way and its credential is used. */
export async function singleFlightSignIn(flight: SignInFlight, run: () => Promise<void>): Promise<'ran' | 'joined'> {
  const lockPath = join(flight.dir ?? join(stateDirectory(), 'locks'), `signin-${createHash('sha256').update(flight.key).digest('hex').slice(0, 16)}.lock`);
  let announced = false;
  for (;;) {
    if (flight.signal?.aborted) throw new SignInCancelled(flight.displayName);
    const lease = await tryLease(lockPath);
    if (lease) {
      try {
        // The one ahead may have landed its credential between the last look and now.
        if (announced && await flight.landedSince().catch(() => false)) return 'joined'; // fallback-ok: unreadable is not signed in; this one then runs
        await run();
        return 'ran';
      } finally {
        await lease.release();
      }
    }
    if (await flight.landedSince().catch(() => false)) return 'joined'; // fallback-ok: unreadable is not signed in; keeps waiting
    if (!announced) {
      announced = true;
      lifecycle('signin.joined', { key: flight.key.split('|')[0] });
    }
    await sleep(flight.pollMs ?? POLL_MS);
  }
}
