/**
 * ONE way for ClikCode to read an agent's email and texts: a LineProvider. Where a message comes from (a Gmail mailbox this
 * machine consented to, a Twilio number or a Mac saved here, the lines ClikDeploy attached to the agent) is a provider row;
 * `read_email_code`, `open_email_link`, texted codes and the sign-in flows call the registry and nothing else, so a source is
 * swapped, added or reordered without touching a consumer. Contract: ClikDeploy docs/agent-lines.md (`list_lines`, `read_line_inbox`).
 *
 * Reading: the providers that hold a line of the asked kind are tried in the configured order. One that has nothing in time
 * (NoLineMessage) or fails (any other error) hands over to the next, each sharing what is left of the wait. Only when every one
 * did not answer does the read fail, with the first provider's error (so its words, and its class, reach the consumer).
 */
import { swallowed } from '../../runtime/lifecycle-log.js';
import { emailVerificationCode, type MailAnchor } from './mail-extract.js';
import { objectOrEmpty, updateJsonFile } from '../../session/store/json-file.js';
import { computerSettingsPath, readComputerSettings } from './settings.js';

const AREA = 'agent/computer/line-provider';

export type LineKind = 'email' | 'text';

/** A place the agent receives on. */
export interface LineInfo {
  /** The provider that holds it. */
  provider: string;
  kind: LineKind;
  /** A mailbox address, an `@domain`, or an E.164 number. */
  line: string;
  /** The account or connection behind it, when there is one. */
  account?: string;
}

/** What arrived, the same whichever provider read it. */
export interface LineMessage {
  /** Stable for the message: what a claim keys on (the mailbox's own id, or sender and time for a text). */
  id: string;
  provider: string;
  kind: LineKind;
  /** Unix ms. */
  at: number;
  from: string;
  /** The line it arrived on. */
  mailbox: string;
  subject: string;
  /** The words (an email's body; a text's text; empty when the source gives none). */
  text: string;
  links: string[];
  /** The same links with their words, for choosing among them. */
  anchors?: MailAnchor[];
  /** A code the provider already read out of it. */
  code?: string;
}

export interface LineQuery {
  kind: LineKind;
  /** One line, as list shows it; else the first of `hints` that is held, else any. */
  address?: string;
  hints?: readonly (string | undefined)[];
  from?: string;
  subject?: string;
  /** The page the message is for: its vendor must be the sender (or named in it). */
  site?: string;
  /** Names the page gives itself, for a vendor that mails from another host. */
  brands?: readonly string[];
  /** Only messages after this (unix ms). Default: the last 15 minutes. */
  since?: number;
  /** How long to wait for one to arrive (default 90 s). */
  waitMs?: number;
  pollMs?: number;
  /** Look in spam too. */
  spam?: boolean;
  /** What the caller is waiting for; a provider that can filter at the source does. */
  want?: 'code' | 'link' | 'key';
  /** Whether a message is the wanted one. Always applied here, to every provider's messages alike. */
  accept?: (message: LineMessage) => boolean;
  /** Take the message for this waiter alone: two agents never get the same one. The provider owns the store. */
  consume?: boolean;
  /** Time the first mailbox of a provider is waited on alone. */
  ownMs?: number;
  signal?: AbortSignal;
}

export interface LineEnv { stateDir: string }

export interface LineProvider {
  /** The name the order is configured by. */
  id: string;
  /** The lines this provider holds right now; none when it is not set up or signed in. A provider that throws is skipped. */
  lines(env: LineEnv): Promise<LineInfo[]>;
  /** The newest wanted message, waiting up to `query.waitMs`; taken for this waiter when `query.consume`. Throws NoLineMessage when none came. */
  read(env: LineEnv, query: LineQuery): Promise<LineMessage>;
  /** Sends email from one of its lines. Optional: not every source can. */
  send?(env: LineEnv, mail: { from: string; to: string; subject: string; body: string }): Promise<{ id?: string }>;
}

/** The one-time code of a message: the one its provider read, else read from its words. */
export const codeOf = (message: { subject: string; text: string; code?: string }): string | undefined => message.code ?? emailVerificationCode(message);

/** Nothing wanted arrived in time. Its message is the consumer's wording; any other error is a provider that failed. */
export class NoLineMessage extends Error {}

/** The order tried when nothing is configured: this machine's own sources first, then every other provider in the order it was added. */
export const DEFAULT_LINE_ORDER: readonly string[] = ['local'];
/** Where the order is configured: computer settings, `lineProviders`. */
export const LINE_ORDER_SETTING = 'lineProviders';

/** Saves the order providers are tried in; undefined goes back to the default. */
export async function setLineOrder(stateDir: string, order: readonly string[] | undefined): Promise<void> {
  await updateJsonFile(computerSettingsPath(stateDir), objectOrEmpty, current => {
    const next = { ...current } as Record<string, unknown>;
    if (order) next[LINE_ORDER_SETTING] = [...order]; else delete next[LINE_ORDER_SETTING];
    return next;
  });
}

const DEFAULT_WAIT_MS = 90_000;

export class LineRegistry {
  private readonly providers = new Map<string, LineProvider>();
  /** Providers that come from elsewhere (the platforms), asked each time so a sign-in made later is seen. */
  constructor(private readonly external: () => readonly LineProvider[] = () => []) {}
  private known(): Map<string, LineProvider> { return new Map([...this.providers, ...this.external().map((provider): [string, LineProvider] => [provider.id, provider])]); }

  register(provider: LineProvider): this {
    this.providers.set(provider.id, provider);
    return this;
  }

  unregister(id: string): boolean { return this.providers.delete(id); }

  /** The configured providers, in order. Unknown names are ignored; unset, the default order and then any other registered. */
  async order(env: LineEnv): Promise<LineProvider[]> {
    const known = this.known();
    const settings = await readComputerSettings(env.stateDir);
    const configured = settings.known ? settings.value[LINE_ORDER_SETTING] : undefined;
    const names = Array.isArray(configured) && configured.every(name => typeof name === 'string')
      ? configured as string[]
      : [...DEFAULT_LINE_ORDER, ...known.keys()];
    return [...new Set(names)].flatMap(name => known.get(name) ?? []);
  }

  /** Every line of every provider (one that fails is left out, logged). */
  async lines(env: LineEnv, kind?: LineKind): Promise<LineInfo[]> {
    const held = await Promise.all((await this.order(env)).map(async provider => {
      try { return await provider.lines(env); } catch (error) { swallowed(AREA, error); return [] as LineInfo[]; }
    }));
    return held.flat().filter(line => !kind || line.kind === kind);
  }

  /** Whether any provider can receive this kind of message. */
  async has(env: LineEnv, kind: LineKind): Promise<boolean> {
    return (await this.lines(env, kind)).length > 0;
  }

  /** The newest wanted message of any provider that holds a line of this kind (see the file's header). */
  async read(env: LineEnv, query: LineQuery): Promise<LineMessage> {
    const ready: LineProvider[] = [];
    for (const provider of await this.order(env)) {
      try { if ((await provider.lines(env)).some(line => line.kind === query.kind)) ready.push(provider); } catch (error) { swallowed(AREA, error); }
    }
    if (!ready.length) throw new NoLineMessage(query.kind === 'email'
      ? 'No mailbox is set up to read email: connect one (email_connect), or sign in to a platform that attaches one to this agent.'
      : 'No phone is set up to read text messages: run clikcode computer sms twilio:+<number>:<account sid> (a Twilio number) or clikcode computer sms <user@host> (a Mac with Text Message Forwarding), or sign in to ClikDeploy with a number attached to the agent.');
    const total = query.waitMs ?? DEFAULT_WAIT_MS;
    const deadline = Date.now() + total;
    let first: unknown;
    for (const [index, provider] of ready.entries()) {
      // Each shares what is left: the last one has all of it.
      const share = index === ready.length - 1 ? Math.max(1, deadline - Date.now()) : Math.max(1, Math.floor((deadline - Date.now()) / (ready.length - index)));
      try {
        const message = await provider.read(env, { ...query, waitMs: share });
        if (!query.accept || query.accept(message)) return message;
        throw new NoLineMessage(`${provider.id} held no message that fits.`);
      } catch (error) {
        if (query.signal?.aborted) throw error;
        first ??= error;
        swallowed(AREA, error);
      }
    }
    throw first;
  }
}
