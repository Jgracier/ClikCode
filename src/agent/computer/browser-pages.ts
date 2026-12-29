/** The pages ClikCode's browser has open, as a chat shows them, and a control link for one.
 *
 * The browser runs on a hidden display. A chat does not open that window. It lists the pages, and opening one mints a
 * control ticket (view-tickets.ts): the person can click and type, and the agent waits while they hold the tab.
 * `local` is this computer's own address (a phone forwards it). `shared` is the tailnet or public address, when that
 * is a different place. A login is saved in Secrets Manager (credential-vault.ts) and is never returned. */
import type { DeskInfo } from './handoff-desk-store.js';
import { deskLocalBase, deskSharedBase, ticketLink } from './handoff-desk-store.js';

export interface ChatBrowserPage {
  n: number;
  id: string;
  title: string;
  url: string;
  host: string;
}

/** One tab as the chat lists it. The title is the page's, else the name the agent gave it, else the host. */
export function pageCard(tab: { n: number; id: string; title?: string; name?: string; url: string }): ChatBrowserPage {
  let host = tab.url.slice(0, 80);
  try { host = new URL(tab.url).host || host; } catch { /* fail-open-ok: a non-URL address is shown as it is */ }
  return { n: tab.n, id: tab.id, title: (tab.title || tab.name || host).slice(0, 80), url: tab.url, host };
}

/** The two links a control ticket becomes. `shared` is left out when it is the same address as `local`. */
export function controlUrls(info: DeskInfo, localTicket: string, sharedTicket: string, env: NodeJS.ProcessEnv = process.env): { local: string; shared?: string } {
  const localBase = deskLocalBase(info);
  const sharedBase = deskSharedBase(info, env);
  const local = ticketLink(localBase, localTicket);
  if (sharedBase === localBase) return { local };
  return { local, shared: ticketLink(sharedBase, sharedTicket) };
}

export async function listChatBrowserPages(stateDir: string): Promise<ChatBrowserPage[]> {
  const { browsersOverview } = await import('./browsers-overview.js');
  const overview = await browsersOverview(stateDir);
  return overview.tabs.map((tab) => pageCard(tab));
}

/** A control link for one tab (its number, name or id). Does not open a window here: the chat opens the link. */
export async function openChatBrowserPage(stateDir: string, which: string): Promise<{ local: string; shared?: string; title: string; host: string }> {
  const { browsersOverview, pickTab } = await import('./browsers-overview.js');
  const { readDeskInfo } = await import('./handoff-desk-store.js');
  const { mintTicket } = await import('./view-tickets.js');
  const tab = pickTab(await browsersOverview(stateDir), which);
  const info = await readDeskInfo(stateDir, undefined, tab.lane);
  if (!info) throw new Error('The live view is not being served. Use the browser once, then open the page again.');
  const scope = { kind: 'tab' as const, targetId: tab.id };
  const by = 'the person in the chat';
  const localTicket = await mintTicket(stateDir, scope, by, undefined, tab.lane, 'control');
  const sharedTicket = await mintTicket(stateDir, scope, by, undefined, tab.lane, 'control');
  const card = pageCard(tab);
  return { ...controlUrls(info, localTicket.ticket, sharedTicket.ticket), title: card.title, host: card.host };
}

/** Save a login for this page in Secrets Manager. The password is not returned and is not written to the chat. */
export async function saveChatBrowserLogin(stateDir: string, url: string, username: string, password: string): Promise<{ host: string }> {
  const { saveLoginFields } = await import('./credential-vault.js');
  const who = username.trim();
  const secret = password;
  if (!who || !secret.trim()) throw new Error('Enter the account and the password.');
  const fields: Record<string, string> = who.includes('@') ? { email: who, password: secret } : { username: who, password: secret };
  await saveLoginFields(stateDir, url, fields, undefined, { method: 'password' });
  return { host: new URL(url).host };
}
