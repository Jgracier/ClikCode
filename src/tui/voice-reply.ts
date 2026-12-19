/** The answer as words, for ClikDeploy's phone, which can read it aloud (its terminal's voice: the person talks, ClikCode answers out
 * loud, and talking over it stops it). A private OSC, written only for that page (CLIKDEPLOY_CLIENT=mobile), which swallows it; it draws
 * nothing on any terminal, and xterm-based ones drop an OSC they do not know.
 *   OSC 7702 ; s ST              a turn's answer begins
 *   OSC 7702 ; d ; <base64> ST   more of it (UTF-8 text, as it streams)
 *   OSC 7702 ; e ST              it ended   (x: it was stopped)
 *   OSC 7702 ; h ST              ClikCode is running in this terminal (written when it starts); q: it has left (on exit)
 * Only text that grows the answer is sent: a replacement that rewrites what was already sent (a retry on another account) is not said
 * twice; its new end is. */
import { stdout } from 'node:process';

export const writesVoiceReply = (env: NodeJS.ProcessEnv = process.env): boolean => env.CLIKDEPLOY_CLIENT === 'mobile';

const osc = (body: string) => `\u001b]7702;${body}\u001b\\`;

/** ClikCode is here (h) or has gone (q): the phone answers by voice at once only where ClikCode is running. Empty off the phone. */
export const voicePresence = (here: boolean, env: NodeJS.ProcessEnv = process.env): string => (writesVoiceReply(env) ? osc(here ? 'h' : 'q') : '');

export class VoiceReply {
  private open = false;
  private sent = '';

  constructor(
    private readonly write: (sequence: string) => void = (sequence) => void stdout.write(sequence),
    private readonly on = writesVoiceReply(),
  ) {}

  start(): void {
    if (!this.on) return;
    this.open = true;
    this.sent = '';
    this.write(osc('s'));
  }

  /** More of the answer (`append`: `text` is the new part, sent as it is) or the answer rewritten
   *  (`replace`: `text` is the whole answer so far, and only what grows it is sent). */
  answer(text: string, mode: 'append' | 'replace' = 'append'): void {
    if (!this.on || !this.open) return;
    if (mode === 'append') {
      this.sent += text;
      if (text) this.piece(text);
      return;
    }
    const grows = text.length > this.sent.length && text.startsWith(this.sent);
    const piece = grows ? text.slice(this.sent.length) : '';
    this.sent = text;
    if (piece) this.piece(piece);
  }

  private piece(text: string): void {
    this.write(osc(`d;${Buffer.from(text, 'utf8').toString('base64')}`));
  }

  end(stopped: boolean): void {
    if (!this.on || !this.open) return;
    this.open = false;
    this.write(osc(stopped ? 'x' : 'e'));
  }
}
