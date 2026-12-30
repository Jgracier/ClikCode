/** What ClikCode asks of a platform it can sign in to, and nothing else it knows about one.
 *
 * ClikCode is a complete agent on its own: its tools, browser, computer, vault, mail and models need no platform. A platform adds
 * capabilities beside them, each one optional, through this contract (MCP for its tools, OAuth for its consent, plain interfaces for the
 * rest). The core never names a platform: it asks `platforms` (./index.ts) who offers a capability and uses what answers. With none
 * offering, nothing is missing but what only a platform can give. `test/boundary` keeps it so.
 *
 * Every capability is optional and answers for THIS machine now, without a network call: a platform that is not signed in offers none. */
import type { Page } from 'playwright-core';
import type { McpServerSpec } from '../agent/mcp/config.js';
import type { ToolDefinition } from '../agent/tool-contract.js';
import type { LineProvider } from '../agent/computer/line-provider.js';
import type { ConsentPlatform } from '../agent/computer/oauth-platform.js';
import type { GatewayService } from './gateway.js';
import type { Delivery } from '../agent/computer/delivery-support.js';
import type { Destination, Template } from '../agent/computer/secret-destinations.js';

export type AccountEntryType = 'secret' | 'login' | 'record';
export interface AccountEntry {
  /** Absent means a secret. */
  type?: AccountEntryType;
  name: string; owner?: string; vendor?: string; env?: string; url?: string; page?: string; aliases?: string[]; createdAt: string; rotatedAt?: string; pushedAt: string;
}
export interface PushResult { sent: number; logins: number; records: number; added: number; updated: number; same: number; older: string[]; account: string }

/** This computer's secrets, kept on the person's account with the platform: pushed up by the person, read back when a name is missing here. */
export interface AccountVault {
  read(name: string): Promise<string | undefined>;
  push(stateDir: string, options?: { only?: readonly string[]; force?: boolean }): Promise<PushResult>;
  pull(stateDir: string): Promise<{ added: number; updated: number; same: number; account: string }>;
  list(): Promise<AccountEntry[]>;
  remove(name: string): Promise<boolean>;
  /** Forget values held in memory (a read is kept a minute). */
  forget(): void;
}

/** A conversation's own lease on the platform: a key the platform handed it for its turns. */
export interface ChatLease {
  /** The turn holds the lease while it runs; release ends it. Nothing held: release does nothing. */
  hold(sessionId: string): { release(): Promise<void> };
  /** The platform hands this conversation a lease (before its worker starts). Throws a message for one that is not valid. */
  accept(sessionId: string, handed: unknown): void;
  /** The conversation is a lean one: a chat bar, not a coding session. */
  lean(sessionId: string | undefined): boolean;
  /** The conversation is the platform's own check (a release's live test): its turns tell no Orchestrator they finished. */
  quiet(sessionId: string): boolean;
  /** What of the platform is settled when a harness session opens: a session opened differently is not reused. */
  fingerprint(): string;
}

export interface Platform {
  readonly id: string;
  /** Its tools as one MCP server for every harness session, or undefined when this computer cannot use the platform. `permissionMode`:
   * the conversation's mode now, for a server that cannot read it from the worker. */
  mcpServer?(options?: { permissionMode?: string }): McpServerSpec | undefined;
  /** The hidden command that starts its tool server (the one `mcpServer` names), and what it runs. */
  serve?: { command: string; run(signal: AbortSignal): Promise<void> };
  /** Tools in every session, whatever else is on or deferred. */
  tools?(): Promise<readonly ToolDefinition[]>;
  /** Mailboxes and numbers the platform holds for this machine's agents. */
  lines?: LineProvider;
  /** How an OAuth connection is made to the platform (what starts it, what confirms it, whose callback it is). */
  consent?: ConsentPlatform;
  vault?: AccountVault;
  chat?: ChatLease;
  /** A hosted model service (an OpenAI-compatible gateway) with its account, sign-in and the features that need the account. */
  gateway?: GatewayService;
  /** Destinations for a captured key that the platform delivers and confirms. */
  secrets?: SecretRoutes;
  authenticator?: Authenticator;
}

export type Capability = Exclude<keyof Platform, 'id'>;

/** The per-account values a connector declares for its address (a Knack app_id, a Kommo subdomain). `required`: false for one the
 * connection does not need. */
export type DeclaredValues = Record<string, { label?: string; description?: string; required?: boolean; optional?: boolean; default?: string }>;

/** What a plan may check against the platform before anything is sent. Left out, nothing is asked of the platform. */
export interface ConnectorLookups {
  declared?: (integration: string) => Promise<DeclaredValues | undefined>;
  authKind?: (integration: string) => Promise<string | undefined>;
}

/** One delivery handed to the platform that owns the destination: the command already filled, the key apart, never on a command line. */
export interface SecretSend {
  stateDir: string; destination: Destination; template: Template; label: string;
  program: string; args: string[]; stdin?: string;
  /** The slots as filled (vault references already read). */
  params: Record<string, string>; given: Record<string, string>;
  /** The captured key. */
  secret: string;
  /** The per-account values that go with the key, vault references already read. */
  connectionValues?: Record<string, string>;
  /** The login saved with the key, which names the account it belongs to. */
  owner?: string; retryDelayMs?: number; signal?: AbortSignal;
}

/** What handing a browser's session to a platform may be told. */
export interface HandOptions {
  signal?: AbortSignal;
  /** The connector signs in with Google (auth.session.signIn): when the browser holds no session, its login page's "Sign in with
   * Google" button is pressed and Google's account chooser followed (the browser's own Google sign-in), never anything typed. */
  signIn?: 'google';
  /** Where the session goes instead of the person's own connection (connect_connector): capture_secret's destinations. */
  sendTo?: readonly Destination[];
  stateDir?: string;
  /** The Google account to choose in the chooser (the profile email). */
  email?: string;
  /** How long to wait for the session cookies after Google hands back (default 20 s). */
  waitMs?: number;
}

/** Destinations a platform delivers: its own commands, and the proof, asked of the platform, that a key arrived. */
export interface SecretRoutes {
  /** Destinations it adds beside the built-in ones (the user's own win by name). */
  readonly destinations: Readonly<Record<string, Template>>;
  /** A saved destination of this kind, completed (read back to prove it arrived). */
  adopt(template: Template, slots: readonly string[]): Template;
  /** A plan item with its own parts moved out of `with` into `connectionValues`. */
  reshape(item: Destination): Destination;
  /** Whether this platform delivers the destination. */
  owns(template: Template): boolean;
  /** The first problem with one plan item that only this platform can see; undefined when sound. */
  problem(item: Destination, template: Template, at: string, lookups?: ConnectorLookups): Promise<string | undefined>;
  send(request: SecretSend): Promise<Delivery>;
  /** Whether a connection to the service now exists, asked of the platform and not read from what a command printed. */
  state(id: string, signal?: AbortSignal): Promise<{ connected: boolean; reason?: string }>;
  /** Hands a browser's signed-in session (the cookies a connector's spec names) to the platform as the connection. */
  handBrowserSession(page: Page, integration: string, options?: HandOptions): Promise<{ ok: boolean; message: string }>;
  declaredValues(id: string, signal?: AbortSignal): Promise<DeclaredValues | undefined>;
  authKind(id: string, signal?: AbortSignal): Promise<string | undefined>;
}

/** Authenticator seeds a platform keeps for this person: it hands out the rolling code and never the seed. */
export interface Authenticator {
  /** The destination that hands a seed to it. */
  readonly destination: string;
  code(account: string, signal?: AbortSignal): Promise<{ code: string; secondsRemaining: number } | { error: string }>;
  accounts(signal?: AbortSignal): Promise<string[]>;
  /** The stored account that belongs to a site, when exactly one does. */
  accountFor(siteUrl: string, accounts: readonly string[]): string | undefined;
}
