/** A fill with no text does page work (reading the fields, the password policy, typing) and sometimes waits for the user's private answer.
 * The page work gets a deadline; the wait for the person does not count against it. When the deadline passes the fill gives up with the
 * label of the field it was on, so one stuck page cannot hold the tool for ten minutes. */
export const FILL_DEADLINE_MS = 30_000;

export class FillTimeout extends Error {
  constructor(readonly field: string) { super(`fill did not finish: ${field}`); }
}

export type FillClock = {
  /** The field being worked on, named in the timeout message. */
  field: string;
  /** Aborted when the deadline expires; page steps and private prompts must stop with it. */
  signal: AbortSignal;
  /** Runs a wait that is the person's (a private prompt): the deadline stops counting during it. */
  paused<T>(wait: () => Promise<T>): Promise<T>;
};

/** Runs `work`, rejecting with FillTimeout when more than `ms` of non-paused time passes. The clock aborts on expiry so no later page step or private prompt may begin. */
export function withFillDeadline<T>(initialField: string, work: (clock: FillClock) => Promise<T>, ms = FILL_DEADLINE_MS): Promise<T> {
  const controller = new AbortController();
  return new Promise<T>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let left = ms;
    let startedAt = Date.now();
    let pauses = 0;
    let finished = false;
    const arm = (): void => { startedAt = Date.now(); timer = setTimeout(() => { finished = true; const error = new FillTimeout(clock.field); controller.abort(error); reject(error); }, Math.max(0, left)); };
    const clock: FillClock = {
      field: initialField,
      signal: controller.signal,
      async paused(wait) {
        controller.signal.throwIfAborted();
        if (pauses++ === 0) { clearTimeout(timer); left -= Date.now() - startedAt; }
        try { const value = await wait(); controller.signal.throwIfAborted(); return value; }
        finally { if (--pauses === 0 && !finished) arm(); }
      },
    };
    arm();
    Promise.resolve().then(() => work(clock)).then(
      value => { if (!finished) { finished = true; clearTimeout(timer); resolve(value); } },
      error => { if (!finished) { finished = true; clearTimeout(timer); reject(error); } },
    );
  });
}
