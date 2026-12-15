/** Sends a saved site login (the username and password an agent's sign-up made, or one the user saved) to the same destinations
 * `capture_secret` and `send_secret` send keys to. The worker reads the login and runs the destination's command: the password is the
 * destination's {{secret}} and the username fills its `username` slot, so neither passes through anything the model writes or reads. */
import { identitySecretName, savedLoginFields, savedLoginsForSite, saveNamedSecret, UNKNOWN_ACCOUNT } from '../computer/credential-vault.js';
import { declaredAuthKind, declaredConnectionValues, destinationProblem, loadDestinations, normalizeSendTo, SAFE_VALUE, sendToDestinations, slotsOf, type Destination } from '../computer/secret-destinations.js';
import { registerSecret, scrubSecrets } from '../computer/secret-scrubber.js';
import type { ToolContext, ToolRunResult } from '../tool-contract.js';

export type SendLoginArgs = {
  /** The site: a host ("acme.com") or an address. */
  site?: string;
  /** Which account, when the site has more than one saved: its email or username. */
  label?: string;
  /** Also keep the login's password under this secret name (e.g. "acme-42/password"), for whatever reads the vault by name. */
  secret_name?: string;
  /** Called with secret_name when a sign-up on the caller's page is still in progress, so the named copy follows its final password. */
  follow?: (name: string) => Promise<void>;
  to?: string; with?: Record<string, string> | string; values?: Record<string, string> | string;
  send_to?: Destination[] | Destination | string;
};

const PLACEHOLDER = 'saved-login';

export async function sendLogin(args: SendLoginArgs, ctx: Pick<ToolContext, 'stateDir' | 'signal'>): Promise<ToolRunResult> {
  let cause: string | undefined;
  try {
    const site = args.site?.trim();
    if (!site) throw new Error('Name the site whose saved login to send: host "acme.com" (or url).');
    const url = /^https?:\/\//i.test(site) ? site : `https://${site}`;
    const withSlots = typeof args.with === 'string' ? (() => { try { return JSON.parse(args.with as string) as Record<string, string>; } catch { return undefined; } })() : args.with;
    const plan = normalizeSendTo(args.send_to ?? (args.to ? { to: args.to, ...(withSlots ? { with: withSlots } : {}), ...(args.values ? { values: args.values } : {}) } : undefined)) ?? [];
    if (!plan.length && !args.secret_name) throw new Error('Say where it goes: to and with, e.g. {"to":"clikdeploy-connection-basic","with":{"integration":"acme"}}. The login\'s username fills the destination\'s username slot.');

    // The one login meant: the only usable one for the site, or the one whose email or username is `label`.
    const wanted = args.label?.trim().toLowerCase();
    const all = await savedLoginsForSite(ctx.stateDir, url);
    const matching = all.filter(login => !wanted || login.label.toLowerCase().split(' · ').includes(wanted) || login.label.toLowerCase() === wanted);
    const accepted = matching.filter(login => !login.rejected);
    const usable = accepted.filter(login => login.usable);
    if (!accepted.length) {
      cause = matching.length ? 'login-rejected' : all.length ? 'login-account-missing' : 'login-missing';
      throw new Error(matching.length ? `The saved login for ${site}${wanted ? ` (${args.label})` : ''} was refused by the site earlier; sign in again with the login action to fix it first.` : all.length ? `No saved login for ${site} matches "${args.label}". Saved: ${all.map(login => login.label).join('; ')}.` : `No login is saved for ${site}. A sign-up (fill on its form) or add_login saves one.`);
    }
    if (!usable.length) { cause = 'login-password-missing'; throw new Error(`The saved login for ${site} has no password (it signs in another way).`); }
    if (usable.length > 1) { cause = 'login-ambiguous'; throw new Error(`${site} has ${usable.length} saved logins; say which with label: ${usable.map(login => login.label).join('; ')}.`); }
    const login = usable[0]!;
    const fields = await savedLoginFields(ctx.stateDir, url, login.id);
    const username = [fields.username, fields.email].find(value => value && value !== UNKNOWN_ACCOUNT)?.trim();
    const password = fields.password;
    if (!password) throw new Error(`The saved login for ${site} has no password (it signs in another way).`);
    registerSecret(password);
    const kept: string[] = [];
    if (args.secret_name) {
      const savedAs = args.secret_name;
      await saveNamedSecret(ctx.stateDir, savedAs, password, { url: new URL(url).origin, ...(username ? { owner: username, aliases: [identitySecretName(username, 'password')] } : {}) });
      await args.follow?.(savedAs);
      kept.push(`The password is saved as the secret "${savedAs}"${args.follow ? ' and follows the sign-up on this page until it is done' : ''}.`);
    }
    if (!plan.length) return { output: `${kept[0]} It was not shown to you.` };

    // Destinations with a username slot the caller left out get the login's username, checked here as a slot value would be.
    const destinations = await loadDestinations(ctx.stateDir);
    const fills = plan.filter(item => destinations[item.to] && slotsOf(destinations[item.to]!).includes('username') && item.with?.username === undefined);
    if (fills.length && !username) { cause = 'username-missing'; throw new Error(`The saved login for ${site} has no username or email yet (the sign-up never showed it), so ${fills[0]!.to} cannot be filled. Give with.username yourself, or finish the sign-up first.`); }
    if (fills.length && !SAFE_VALUE.test(username!)) throw new Error(`The saved username for ${site} has characters a destination slot does not take (only letters, digits and . @ : / - _ and spaces).`);
    const checked = plan.map(item => fills.includes(item) ? { ...item, with: { ...item.with, username: PLACEHOLDER } } : item);
    const problem = await destinationProblem(ctx.stateDir, checked, (id) => declaredConnectionValues(id, ctx.signal), (id) => declaredAuthKind(id, ctx.signal));
    if (problem) throw new Error(problem);

    const sent = await sendToDestinations(ctx.stateDir, plan, password, ctx.signal, username ? { hidden: { username } } : {});
    const unused = plan.filter(item => !fills.includes(item) && item.with?.username === undefined).map(item => item.to);
    const output = [
      ...kept,
      ...sent.map(delivery => `${delivery.ok ? 'SENT' : 'NOT SENT'} - ${delivery.label}: ${delivery.message}`),
      `The saved login for ${site} ${sent.every(delivery => delivery.ok) ? 'was sent' : 'was not delivered to every destination'} (${fills.length ? 'username and ' : ''}password); neither was shown to you.${unused.length ? ` ${unused.join(', ')} take${unused.length === 1 ? 's' : ''} no username, so only the password went there.` : ''}`,
    ].join('\n');
    return { structuredContent: { kind: 'delivery', deliveries: sent }, output: scrubSecrets(output), ...(sent.every(delivery => delivery.ok) ? {} : { isError: true }) };
  } catch (error) { return { structuredContent: { kind: 'delivery', deliveries: [], ...(cause ? { cause } : {}) }, output: scrubSecrets(error instanceof Error ? error.message : String(error)), isError: true }; }
}
