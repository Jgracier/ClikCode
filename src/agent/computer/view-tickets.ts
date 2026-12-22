/** Tickets for the live view of a browser tab: the only way in. A ticket is random, shown once (only its hash is stored), good for one tab
 * (or, minted at the user's own terminal, for the list of every tab), and short-lived: it lasts TICKET_MS and is extended while a viewer is
 * connected, never past TICKET_MAX_MS. One file per ticket, so the host that checks tickets and the process that mints them never overwrite
 * each other. The first browser to redeem a ticket binds it (an HttpOnly cookie, ticketBinding); no other browser gets in. Nothing here is logged with the ticket in it: the id (a hash prefix) is what the log names. */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { lifecycle, quiet, swallowed } from '../../runtime/lifecycle-log.js';
import { atomicWriteFile } from '../../session/store/files.js';
import { laneDir } from './browser-lane.js';

export const TICKET_MS = 30 * 60_000;
export const TICKET_MAX_MS = 12 * 3_600_000;
const SHAPE = /^[A-Za-z0-9_-]{32,64}$/;

/** `tab`: the live view of the tab with this id. `all`: the list of every tab and a view of any (the user's interactive terminal only). */
export type TicketScope = { kind: 'tab'; targetId: string } | { kind: 'all' };
/** `watch`: the live view only. `control`: may also take the tab (click and type while the agent waits). Control is minted only where the person is
 * the one being handed the tab: their own /browsers or terminal, the copy opened in their desktop browser, and an agent's handoff that asks them for
 * a step. A link an agent shows only to be watched (`show`), or one made from an agent's shell, watches. Every link binds to the first browser that
 * opens it, so the person who opens it is the one who has it. */
export type TicketGrant = 'watch' | 'control';

export interface Ticket {
  /** A hash prefix: names the ticket in logs and files, and cannot be turned back into it. */
  id: string;
  hash: string;
  scope: TicketScope;
  createdAt: number;
  expiresAt: number;
  /** Who asked for it, in words (the agent's chat, the user's terminal): for the log. */
  by: string;
  /** What it allows beyond watching. Absent (a record from before grants): watch only. */
  grant?: TicketGrant;
}

/** Whether this ticket may take the tab: only a control ticket. Anything else, an older record included, watches. */
export const mayTake = (ticket: Pick<Ticket, 'grant'>): boolean => ticket.grant === 'control';

const dir = (stateDir: string, lane?: string): string => path.join(laneDir(stateDir, lane), 'desk', 'tickets');
const hashOf = (ticket: string): string => createHash('sha256').update(ticket).digest('hex');
const file = (stateDir: string, id: string, lane?: string): string => path.join(dir(stateDir, lane), `${id}.json`);
const sameHash = (a: string, b: string): boolean => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
/** Which browser redeemed a ticket first: the hash of the secret in that browser's cookie. Its own file, created exclusively, so two first redemptions at once never both win. */
const bindFile = (stateDir: string, id: string, lane?: string): string => path.join(dir(stateDir, lane), `${id}.bind`);
const BINDING_SHAPE = /^[A-Za-z0-9_-]{43}$/;

/** A new ticket for `scope`. Returns the ticket itself, which is not kept anywhere: whoever asked has the only copy. */
export async function mintTicket(stateDir: string, scope: TicketScope, by: string, now: number = Date.now(), lane?: string, grant: TicketGrant = 'watch'): Promise<{ ticket: string; id: string; expiresAt: number }> {
  const ticket = randomBytes(24).toString('base64url');
  const hash = hashOf(ticket);
  const id = hash.slice(0, 12);
  const record: Ticket = { id, hash, scope, createdAt: now, expiresAt: now + TICKET_MS, by: by.slice(0, 80), grant };
  await fs.mkdir(dir(stateDir, lane), { recursive: true, mode: 0o700 });
  await atomicWriteFile(file(stateDir, id, lane), JSON.stringify(record), { mode: 0o600, durable: false });
  lifecycle('view.ticket.minted', { ticket: id, scope: scope.kind, ...(scope.kind === 'tab' ? { tab: scope.targetId } : {}), by: record.by, grant, minutes: Math.round(TICKET_MS / 60_000) });
  return { ticket, id, expiresAt: record.expiresAt };
}

/** The ticket record for what a viewer presented, or undefined (unknown, wrong, expired). The reason is for the log; it never says which part was wrong. */
export async function checkTicket(stateDir: string, presented: string, now: number = Date.now(), lane?: string): Promise<{ ticket: Ticket } | { refused: 'unknown' | 'expired' }> {
  if (!SHAPE.test(presented)) return { refused: 'unknown' };
  const hash = hashOf(presented);
  let record: Ticket;
  try { record = JSON.parse(await fs.readFile(file(stateDir, hash.slice(0, 12), lane), 'utf8')) as Ticket; }
  catch { return { refused: 'unknown' }; /* fail-open-ok: no such ticket */ }
  if (typeof record.hash !== 'string' || !sameHash(record.hash, hash)) return { refused: 'unknown' };
  if (now >= record.expiresAt) return { refused: 'expired' };
  return { ticket: record };
}

/** The cookie that carries a ticket's binding: named by the ticket's id, never by the ticket. */
export const bindingCookie = (id: string): string => `cv_${id}`;

/** Whether the browser presenting `secret` (its binding cookie) is the one this ticket is bound to: `mine`, `elsewhere` (another browser redeemed it
 * first), or `unbound` (nobody has yet). A link that travels on (forwarded, pasted, read from a transcript) does not work in a second browser. */
export async function ticketBinding(stateDir: string, ticket: Ticket, secret: string | undefined, lane?: string): Promise<'mine' | 'elsewhere' | 'unbound'> {
  let stored: string;
  try { stored = (await fs.readFile(bindFile(stateDir, ticket.id, lane), 'utf8')).trim(); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'unbound'; throw error; }
  return secret !== undefined && BINDING_SHAPE.test(secret) && sameHash(stored, hashOf(secret)) ? 'mine' : 'elsewhere';
}

/** Binds an unbound ticket to the browser redeeming it now: returns the secret for its cookie, or undefined when another browser won the race. */
export async function bindTicket(stateDir: string, ticket: Ticket, lane?: string): Promise<string | undefined> {
  const secret = randomBytes(32).toString('base64url');
  try { await fs.writeFile(bindFile(stateDir, ticket.id, lane), hashOf(secret), { flag: 'wx', mode: 0o600 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') return undefined; throw error; }
  return secret;
}

/** A viewer is connected: the ticket lasts another TICKET_MS from now, but never past TICKET_MAX_MS from when it was made. */
export async function extendTicket(stateDir: string, ticket: Ticket, now: number = Date.now(), lane?: string): Promise<void> {
  const expiresAt = Math.min(ticket.createdAt + TICKET_MAX_MS, now + TICKET_MS);
  if (expiresAt <= ticket.expiresAt) return;
  ticket.expiresAt = expiresAt;
  await atomicWriteFile(file(stateDir, ticket.id, lane), JSON.stringify(ticket), { mode: 0o600, durable: false }).catch(quiet('agent/computer/view-tickets'));
}

/** Ends every ticket of one tab (the agent closed the view, or the tab is gone). Returns how many. */
export async function revokeTicketsFor(stateDir: string, targetId: string, lane?: string): Promise<number> {
  let revoked = 0;
  for (const ticket of await listTickets(stateDir, lane)) {
    if (ticket.scope.kind !== 'tab' || ticket.scope.targetId !== targetId) continue;
    await fs.unlink(file(stateDir, ticket.id, lane)).catch(quiet('agent/computer/view-tickets'));
    await fs.rm(bindFile(stateDir, ticket.id, lane), { force: true }).catch(quiet('agent/computer/view-tickets'));
    lifecycle('view.ticket.revoked', { ticket: ticket.id, tab: targetId });
    revoked++;
  }
  return revoked;
}

export async function listTickets(stateDir: string, lane?: string): Promise<Ticket[]> {
  const names = await fs.readdir(dir(stateDir, lane)).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return [] as string[]; throw error; });
  const out: Ticket[] = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    try { out.push(JSON.parse(await fs.readFile(path.join(dir(stateDir, lane), name), 'utf8')) as Ticket); }
    catch (error) { swallowed('agent/computer/view-tickets', error); }
  }
  return out;
}

/** Forgets the tickets that ran out. Returns how many. */
export async function sweepTickets(stateDir: string, now: number = Date.now(), lane?: string): Promise<number> {
  let gone = 0;
  for (const ticket of await listTickets(stateDir, lane)) {
    if (now < ticket.expiresAt) continue;
    await fs.unlink(file(stateDir, ticket.id, lane)).catch(quiet('agent/computer/view-tickets'));
    await fs.rm(bindFile(stateDir, ticket.id, lane), { force: true }).catch(quiet('agent/computer/view-tickets'));
    gone++;
  }
  return gone;
}
