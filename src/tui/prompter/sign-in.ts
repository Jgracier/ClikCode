/** The sign-in screen a vendor login draws into the waiting band: link, code and key prompts. */
import chalk from 'chalk';
import { lifecycle } from '../../runtime/lifecycle-log.js';
import type { LoginLink, SignInScreen } from '../../gateway/login/vendor-sign-in.js';
import { deliverLoginLink, loginDeliveryLine, type LoginLinkDelivery } from '../../gateway/login/url.js';
import { loginPortForwardHint } from '../../gateway/login/link-info.js';
import { stdout as output } from 'node:process';
import type { TerminalHarnessPrompter } from '../prompter.js';
import type { DraftWithPastes } from '../render/held-pastes.js';

/** A vendor sign-in on screen (commands/account.ts withSignIn): its link
 * and code above the waiting band, a code or key typed into the waiting
 * composer, a choice in the picker, Esc cancelling it. Inside a running
 * turn (a sign-in the turn asked for) it borrows the turn's band and Esc
 * rather than starting a wait, which would reset the turn; stop() gives
 * them back. */
export function signInScreen(this: TerminalHarnessPrompter, name: string): SignInScreen {
  lifecycle('window.signin.start', { name });
  const controller = new AbortController();
  const label = `waiting for you to sign in to ${name}`;
  const cancel = (): void => controller.abort();
  // The sign-in belongs to the conversation it was asked in: its link is
  // drawn in this window's band, and the window can move on to another
  // conversation (prompter.render) while it waits.
  const owner = this.currentSession?.id;
  let stopped = false;
  // Taken down at once, not when the vendor's login notices the abort: the
  // link must be off this window's band before it draws the next conversation.
  const withdraw = (): void => { cancel(); screenStop(); };
  this.signInOwner = { session: owner, withdraw };
  // The band: the link's lines, then the key offered beside it (alongside).
  let linkLines: string[] = [];
  let hint: string | undefined;
  const band = (): void => {
    this.signInLines = [...linkLines, ...(hint ? [hint] : [])];
    this.updateWaiting();
  };
  /** The link opened or copied (url.ts deliverLoginLink), and how: shown again, it is not delivered twice. */
  let delivered: { url: string; how?: LoginLinkDelivery } | undefined;
  const show = (link: LoginLink): void => {
    const draw = (): void => {
      linkLines = [
        `${chalk.bold(`Sign in to ${name}`)}${link.code ? ` · confirm the code ${chalk.bold(link.code)}` : ''}`,
        link.url,
        ...(loginPortForwardHint(link.url) ? [chalk.dim(loginPortForwardHint(link.url)!)] : []),
        chalk.dim(loginDeliveryLine(delivered?.how)),
      ];
      band();
    };
    if (delivered?.url !== link.url) {
      const now = { url: link.url } as { url: string; how?: LoginLinkDelivery };
      delivered = now;
      // Said once it is known: a browser that did not open is not reported as opened.
      void deliverLoginLink(link.url, (text) => output.write(text)).then((how) => {
        now.how = how;
        if (delivered === now && linkLines.length && !stopped) draw();
      });
    }
    draw();
  };
  // The link is no longer the sign-in's (the person chose another way in): off the band.
  const hide = (): void => {
    linkLines = [];
    band();
  };
  // A code or key typed under the link: the waiting composer takes it, and
  // the band says what it is for.
  // What was typed before the sign-in asked: set aside for the code, and
  // put back once it is answered (or the sign-in ends unanswered). The
  // code itself is the sign-in's and never joins it.
  let aside: DraftWithPastes | undefined;
  const putBack = (): void => {
    if (aside) this.composer.set(aside);
    aside = undefined;
  };
  // Beside the vendor's sign-in (alongside): a line under its link, and
  // the composer left as it is -- the wait's label still says what it waits on.
  const ask = (prompt: string, secret: boolean, optional?: boolean, alongside?: boolean): Promise<string> => new Promise((resolve) => {
    const live = this.turn;
    hint = alongside ? chalk.dim(`${prompt} · paste it and press Enter`) : undefined;
    if (live && !alongside) {
      aside ??= this.composer.take();
      live.label = `${prompt} · type it and press Enter`;
    }
    this.signInInput = {
      secret, optional, alongside,
      submit: (text) => {
        this.signInInput = undefined;
        hint = undefined;
        putBack();
        if (this.turn) this.turn.label = label;
        band();
        resolve(text);
      },
    };
    band();
  });
  const turn = this.turn;
  const saved = turn ? { label: turn.label, cancel: turn.cancel, cancelled: turn.cancelled } : undefined;
  // A choice is the picker. Outside a turn the wait is this sign-in's own,
  // so it steps aside for the picker and comes back after.
  const choose = async (title: string, choices: readonly string[]): Promise<number | undefined> => {
    if (!turn) this.stopWaiting(false);
    try {
      return await this.select(title, choices.map((choice, index) => ({ label: choice, value: index })));
    } finally {
      if (!turn && !controller.signal.aborted) { this.startWaiting(label, cancel); this.pauseClock(); }
    }
  };
  this.signingIn = true;
  if (turn) {
    turn.label = label;
    turn.cancel = cancel;
    turn.cancelled = false;
    this.pauseClock();
    this.scheduleWaitingTick();
    this.updateWaiting();
  } else { this.startWaiting(label, cancel); this.pauseClock(); }
  const screenStop = (): void => {
    if (stopped) return;
    stopped = true;
    this.signInLines = [];
    this.signInOwner = undefined;
    // An unanswered code is dropped (the draft set aside for it comes back over it); what was typed for the conversation stays
    // in the composer, for the turn or the prompt that opens next.
    this.signInInput = undefined;
    putBack();
    this.signingIn = false;
    // Not repainted here: the outcome line withSignIn writes next paints,
    // and a paint between them drew the composer empty for a frame
    // while a message sent under the sign-in waited for its turn.
    // The message whose first use opened it is still on its way: its
    // prompt stays drawn into the turn that starts next.
    if (!turn) {
      const prompt = this.submittedPrompt;
      if (this.turn) this.stopWaiting(false);
      this.submittedPrompt = prompt;
      return;
    }
    if (this.turn !== turn) { this.schedulePaint(); return; }
    // The user's time in the browser is not the turn's, nor its going quiet.
    this.resumeClock();
    turn.label = saved!.label;
    turn.cancel = saved!.cancel;
    turn.cancelled = saved!.cancelled;
    this.scheduleWaitingTick();
    this.updateWaiting();
  };
  return {
    signal: controller.signal, show, hide, ask, choose,
    withdraw,
    stop: screenStop,
  };
}
