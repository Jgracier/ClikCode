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
import type { HarnessActivityEvent } from '../harness/prompter.js';
import { toolStatusVerb } from '../harness/protocol/activity-view.js';

export const writesVoiceReply = (env: NodeJS.ProcessEnv = process.env): boolean => env.CLIKDEPLOY_CLIENT === 'mobile';

const osc = (body: string) => `\u001b]7702;${body}\u001b\\`;

/** ClikCode is here (h) or has gone (q): the phone answers by voice at once only where ClikCode is running. Empty off the phone. */
export const voicePresence = (here: boolean, env: NodeJS.ProcessEnv = process.env): string => (writesVoiceReply(env) ? osc(here ? 'h' : 'q') : '');

/** What a call is for, as one spoken phrase: the call's own description (Bash and Agent carry one), else its status verb for a read,
 * edit, search or fetch. Nothing for a shell run without a description, or any call with neither: a program or tool name ("running
 * cd") says nothing about why, so the model's own words, or silence, are better. */
export function spokenTool(event: Pick<HarnessActivityEvent, 'label' | 'category' | 'agent' | 'call'>): string {
  const description = event.call?.input?.description;
  const own = typeof description === 'string' ? description.trim().split(/\r?\n/, 1)[0]!.replace(/[.\s]+$/, '') : '';
  const said = own || (event.category === 'run' && !event.agent ? '' : event.agent || event.category ? toolStatusVerb(event) : '');
  return said ? said[0]!.toUpperCase() + said.slice(1) : '';
}

export class VoiceReply {
  private open = false;
  private sent = '';
  /** Answer text has been sent since the last call began. */
  private narrated = false;
  /** Anything has been sent this turn: a phrase after it starts with a space. */
  private spoke = false;
  private readonly calls = new Set<string>();

  constructor(
    private readonly write: (sequence: string) => void = (sequence) => void stdout.write(sequence),
    private readonly on = writesVoiceReply(),
  ) {}

  start(): void {
    if (!this.on) return;
    this.open = true;
    this.sent = '';
    this.narrated = false;
    this.spoke = false;
    this.calls.clear();
    this.write(osc('s'));
  }

  /** The answer so far, whole. */
  answer(text: string): void {
    if (!this.on || !this.open || text.length <= this.sent.length) return;
    const grows = text.startsWith(this.sent);
    const piece = grows ? text.slice(this.sent.length) : '';
    this.sent = text;
    if (piece) { this.narrated = true; this.piece(piece); }
  }

  /** A call began: say what it does, once per call (a call arrives in several frames), unless the answer said something since the
   * last call began -- it narrated this step itself. So a run of silent calls is heard step by step instead of as silence. */
  tool(id: string, phrase: string): void {
    if (!this.on || !this.open || !phrase || this.calls.has(id)) return;
    this.calls.add(id);
    const narrated = this.narrated;
    this.narrated = false;
    if (!narrated) this.piece(`${this.spoke ? ' ' : ''}${phrase}. `);
  }

  private piece(text: string): void {
    this.spoke = true;
    this.write(osc(`d;${Buffer.from(text, 'utf8').toString('base64')}`));
  }

  end(stopped: boolean): void {
    if (!this.on || !this.open) return;
    this.open = false;
    this.write(osc(stopped ? 'x' : 'e'));
  }
}
