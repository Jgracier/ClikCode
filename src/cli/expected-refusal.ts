/** A command refused on purpose (wrong chat, no chat, missing option): the person or agent that ran it is told, and
 * nothing is wrong with ClikCode, so it is not a crash and does not go in crash.log (11 of them an hour looked like one on 2026-12-08). */
export class ExpectedRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ExpectedRefusal';
  }
}

export function isExpectedRefusal(error: unknown): error is ExpectedRefusal {
  return error instanceof ExpectedRefusal;
}
