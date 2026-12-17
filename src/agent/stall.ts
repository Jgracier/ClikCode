/** The agent loop's one guard against a model repeating itself.
 *
 * A call that fails again and again with the same arguments, while nothing
 * the agent did in between could have changed the outcome, will not start
 * working: the model is told to stop and explain. "Nothing changed" is the
 * point. A test command that fails, an edit, then the same test command is
 * the normal way to work, so any successful write- or exec-class call ends
 * the streak of every earlier failure. A failing call counts only against
 * itself; a read that succeeds forgets only its own failures. */
export const STALL_LIMIT = 3;

/** Failed calls in a row, whatever their arguments, with no successful write or command in between: the agent is
 * retrying variations of calls that cannot work (a fetch of a repo that is not there, a path that does not exist),
 * and every variation resets the per-call count above. MEASURED 2026-12-17: a sub-agent spent 375 calls over
 * three hours so, failing on a git fetch and an edit of a file it never read.
 *
 * A shell command counts half: a build or a test that fails while the agent fixes it is normal work, and a
 * command can succeed without printing anything. Its streak alone reaches this limit only after many more calls
 * than a run of reads and edits that each fail. */
export const FAIL_STREAK_LIMIT = 12;

export class StallGuard {
  private readonly failures = new Map<string, number>();
  private streak = 0;

  /** One step's calls: true when the streak of failures with nothing succeeding in between has reached
   * FAIL_STREAK_LIMIT. A successful write or command starts it over; a successful read does not, because a read
   * that works does not change what the next call does. */
  recordStreak(outcomes: readonly { failed: boolean; mayChangeState: boolean; isShell: boolean }[]): boolean {
    for (const outcome of outcomes) {
      if (!outcome.failed) { if (outcome.mayChangeState) this.streak = 0; continue; }
      this.streak += outcome.isShell ? 0.5 : 1;
    }
    return this.streak >= FAIL_STREAK_LIMIT;
  }

  /** Record one call's outcome. True when this call has now failed `STALL_LIMIT`
   * times in a row with identical arguments and nothing changed in between. */
  record(key: string, outcome: { failed: boolean; mayChangeState: boolean }): boolean {
    if (!outcome.failed) {
      if (outcome.mayChangeState) this.failures.clear();
      else this.failures.delete(key);
      return false;
    }
    const count = (this.failures.get(key) ?? 0) + 1;
    this.failures.set(key, count);
    return count >= STALL_LIMIT;
  }
}

/** The same call giving the same output this many times: the model is checking something that cannot change. */
export const REPEAT_NOTE_AT = 4;
/** And this many: it is not going to stop on its own, so the turn ends with what was done. */
export const REPEAT_STOP_AT = 8;
/** Calls whose identical answers mean no progress. Only pure reads: a shell command may be polling for something that has not happened yet,
 * and that is not a loop. The measured runaways (27 and 53 steps) were reads of one file, repeated. */
export const REPEAT_CHECKED = new Set(['read_file', 'list_dir', 'glob', 'grep']);

/** Counts how often each call has returned exactly the same output. A different output (the file changed, the test now passes)
 * starts the count again, so re-reading after a real change never counts. */
export class RepeatGuard {
  private readonly seen = new Map<string, { output: string; count: number }>();

  /** Record a successful call's output; returns how many times in a row this call has now given exactly it. */
  /** A successful edit or write may change what any read returns: every count starts again. */
  reset(): void { this.seen.clear(); }

  record(key: string, output: string): number {
    const before = this.seen.get(key);
    const count = before && before.output === output ? before.count + 1 : 1;
    this.seen.set(key, { output, count });
    return count;
  }
}
