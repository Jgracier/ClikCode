import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { bindTicket, checkTicket, mayTake, extendTicket, listTickets, mintTicket, revokeTicketsFor, sweepTickets, ticketBinding, TICKET_MAX_MS, TICKET_MS } from './view-tickets.js';

let dir = '';
beforeEach(() => { dir = mkdtempSync(path.join(tmpdir(), 'clikcode-tickets-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

it('a ticket opens one tab, and only the hash of it is kept', async () => {
  const made = await mintTicket(dir, { kind: 'tab', targetId: 'AAAA0001' }, 'agent chat', 1_000);
  const checked = await checkTicket(dir, made.ticket, 2_000);
  expect('ticket' in checked && checked.ticket.scope).toEqual({ kind: 'tab', targetId: 'AAAA0001' });
  const folder = path.join(dir, 'computer', 'desk', 'tickets');
  for (const name of readdirSync(folder)) expect(readFileSync(path.join(folder, name), 'utf8')).not.toContain(made.ticket);
  expect(await checkTicket(dir, `${made.ticket.slice(0, -1)}${made.ticket.endsWith('x') ? 'y' : 'x'}`, 2_000)).toEqual({ refused: 'unknown' });
  expect(await checkTicket(dir, 'short', 2_000)).toEqual({ refused: 'unknown' });
});

it('a ticket runs out after its time, is extended while a viewer is connected, and never lasts past its cap', async () => {
  const made = await mintTicket(dir, { kind: 'tab', targetId: 'AAAA0001' }, 'agent chat', 0);
  expect(await checkTicket(dir, made.ticket, TICKET_MS)).toEqual({ refused: 'expired' });
  const live = await checkTicket(dir, made.ticket, TICKET_MS - 1);
  if (!('ticket' in live)) throw new Error('should be live');
  await extendTicket(dir, live.ticket, TICKET_MS - 1);
  expect('ticket' in await checkTicket(dir, made.ticket, TICKET_MS + 60_000)).toBe(true);
  const late = await checkTicket(dir, made.ticket, TICKET_MS + 60_000);
  if (!('ticket' in late)) throw new Error('should be live');
  await extendTicket(dir, late.ticket, TICKET_MAX_MS + 5_000);
  expect(await checkTicket(dir, made.ticket, TICKET_MAX_MS + 5_000)).toEqual({ refused: 'expired' });
});

it('ends the tickets of one tab and forgets the ones that ran out', async () => {
  const a = await mintTicket(dir, { kind: 'tab', targetId: 'AAAA0001' }, 'x', 0);
  const b = await mintTicket(dir, { kind: 'tab', targetId: 'BBBB0002' }, 'x', 0);
  expect(await revokeTicketsFor(dir, 'AAAA0001')).toBe(1);
  expect(await checkTicket(dir, a.ticket, 1)).toEqual({ refused: 'unknown' });
  expect('ticket' in await checkTicket(dir, b.ticket, 1)).toBe(true);
  expect(await sweepTickets(dir, TICKET_MS + 1)).toBe(1);
  expect(await listTickets(dir)).toEqual([]);
});

it('binds a ticket once: the first browser gets a secret, only its hash is kept, a race has one winner, and revoking forgets it', async () => {
  const made = await mintTicket(dir, { kind: 'tab', targetId: 'AAAA0001' }, 'x', 0);
  const checked = await checkTicket(dir, made.ticket, 1);
  if (!('ticket' in checked)) throw new Error('should be live');
  expect(await ticketBinding(dir, checked.ticket, undefined)).toBe('unbound');
  const won = await Promise.all([bindTicket(dir, checked.ticket), bindTicket(dir, checked.ticket)]);
  const secret = won.find(Boolean)!;
  expect(won.filter(Boolean)).toHaveLength(1);
  const folder = path.join(dir, 'computer', 'desk', 'tickets');
  for (const name of readdirSync(folder)) expect(readFileSync(path.join(folder, name), 'utf8')).not.toContain(secret);
  expect(await ticketBinding(dir, checked.ticket, secret)).toBe('mine');
  expect(await ticketBinding(dir, checked.ticket, undefined)).toBe('elsewhere');
  expect(await ticketBinding(dir, checked.ticket, `${secret.slice(0, -1)}${secret.endsWith('A') ? 'B' : 'A'}`)).toBe('elsewhere');
  await revokeTicketsFor(dir, 'AAAA0001');
  expect(readdirSync(folder)).toEqual([]);
});

it('a ticket watches unless it was minted to take the tab; a record from before grants watches', async () => {
  const watch = await mintTicket(dir, { kind: 'tab', targetId: 'AAAA0001' }, 'the agent', 0);
  const control = await mintTicket(dir, { kind: 'tab', targetId: 'AAAA0001' }, 'the user\'s terminal', 0, undefined, 'control');
  const read = async (t: string) => { const c = await checkTicket(dir, t, 1); if (!('ticket' in c)) throw new Error('should be live'); return c.ticket; };
  expect(mayTake(await read(watch.ticket))).toBe(false);
  expect(mayTake(await read(control.ticket))).toBe(true);
  expect(mayTake({})).toBe(false);
});
