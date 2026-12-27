/** What ClikCode asks of a platform it can sign in to, and nothing else it knows about one.
 *
 * ClikCode is a complete agent on its own: its tools, browser, computer, vault, mail and models need no platform. A platform adds
 * capabilities beside them, each one optional, through this contract (MCP for its tools, OAuth for its consent, plain interfaces for the
 * rest). The core never names a platform: it asks `platforms` (./index.ts) who offers a capability and uses what answers. With none
 * offering, nothing is missing but what only a platform can give. `test/boundary` keeps it so.
 *
 * Every capability is optional and answers for THIS machine now, without a network call: a platform that is not signed in offers none. */
import type { McpServerSpec } from '../agent/mcp/config.js';
import type { ToolDefinition } from '../agent/tool-contract.js';
import type { LineProvider } from '../agent/computer/line-provider.js';
import type { ConsentPlatform } from '../agent/computer/oauth-platform.js';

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
  /** What of the platform is settled when a harness session opens: a session opened differently is not reused. */
  fingerprint(): string;
}

export interface Platform {
  readonly id: string;
  /** Its tools as one MCP server for every harness session, or undefined when this computer cannot use the platform. `permissionMode`:
   * the conversation's mode now, for a server that cannot read it from the worker. */
  mcpServer?(options?: { permissionMode?: string }): McpServerSpec | undefined;
  /** Tools in every session, whatever else is on or deferred. */
  tools?(): Promise<readonly ToolDefinition[]>;
  /** Mailboxes and numbers the platform holds for this machine's agents. */
  lines?: LineProvider;
  /** How an OAuth connection is made to the platform (what starts it, what confirms it, whose callback it is). */
  consent?: ConsentPlatform;
  vault?: AccountVault;
  chat?: ChatLease;
}

export type Capability = Exclude<keyof Platform, 'id'>;
