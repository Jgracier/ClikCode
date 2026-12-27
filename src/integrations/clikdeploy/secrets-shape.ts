/** The part of ClikDeploy's secret routes that is data and small pure functions: its destinations, how a plan item is shaped, which
 * destinations it delivers, which authenticator account fits a site. Kept apart from the part that runs its CLI so the platform can be
 * listed at startup without loading it (secrets.ts). */
import type { Destination, Template } from '../../agent/computer/secret-destinations.js';

/** The destination that hands an authenticator seed to ClikDeploy, which then is its only home. */
export const VENDOR_MFA_DESTINATION = 'clikdeploy-vendor-mfa';
/** The destination that adds an AI provider key to ClikDeploy's AI Gateway. */
export const AI_KEY_DESTINATION = 'clikdeploy-ai-account';
/** `{{secret|json}}` is the key as it must sit inside a JSON string. */
const JSON_ARGS = (fields: string): string => `{${fields}}`;

export const DESTINATIONS: Readonly<Record<string, Template>> = {
  'clikdeploy-secret': { about: 'a ClikDeploy platform secret (key)',
    run: ['clikdeploy', 'tools', 'run', 'admin_platform_set_secret', '--args-json', '-', '--confirm'], stdin: JSON_ARGS('"key":"{{key}}","value":"{{secret|json}}"') },
  'clikdeploy-app-secret': { about: 'a ClikDeploy app secret (app, key)',
    run: ['clikdeploy', 'tools', 'run', 'set_secret', '--args-json', '-', '--confirm'], stdin: JSON_ARGS('"appId":"{{app}}","key":"{{key}}","value":"{{secret|json}}"') },
  'clikdeploy-compute': { about: 'one field of a ClikDeploy compute provider card (provider, field)',
    run: ['clikdeploy', 'tools', 'run', 'admin_compute_save_credentials', '--args-json', '-', '--confirm'], stdin: JSON_ARGS('"provider":"{{provider}}","credentials":{"{{field}}":"{{secret|json}}"}') },
  // The secret is the OAuth client secret; the client id is not one and is a slot. Adding needs only the admin's
  // API key (the CLI's own sign-in): no code and no password, as long as the connector has no client stored.
  'clikdeploy-connector': { about: "a ClikDeploy connector's OAuth app (integration, client_id); the key is its client secret; client_id may be secret:<saved name>", vaultSlots: ['client_id'],
    run: ['clikdeploy', 'tools', 'run', 'admin_platform_save_connector_credentials', '--args-json', '-', '--confirm'], stdin: JSON_ARGS('"integrationId":"{{integration}}","clientId":"{{client_id}}","clientSecret":"{{secret|json}}"') },
  // A provider organization's usage key (an Anthropic Admin key). It never serves a call; ClikDeploy tests it with the vendor
  // before saving and refuses it with the vendor's reason. The admin's own API key is enough: no password.
  'clikdeploy-usage-reader': { about: 'file the usage key of an AI provider organization in ClikDeploy (provider, e.g. anthropic; label optional); ClikDeploy tests it with the vendor and saves nothing if the vendor refuses it', optionalSlots: ['label'],
    run: ['clikdeploy', 'tools', 'run', 'admin_ai_manage', '--args-json', '-', '--confirm'], stdin: JSON_ARGS('"action":"add_usage_reader","provider":"{{provider}}","secret":"{{secret|json}}","label":"{{label}}"') },
  // Add a serving credential to the AI Gateway account vault (unlike clikdeploy-secret, which only
  // writes a process secret). The server performs the provider's first credential check and creates
  // the account's default resale allocation. API key and TOTP proof travel through the CLI's stdin/
  // authenticated step-up path; neither is placed in argv or returned to the agent.
  // `owner` is the vendor login the key belongs to: left out, it is the owner saved with the key (capture_secret's owner).
  // ClikDeploy updates that owner's account of the provider, or adds one named by it; it never adds a numbered duplicate.
  [AI_KEY_DESTINATION]: { about: 'add an AI provider API key as a ClikDeploy AI Gateway account (provider, e.g. cartesia; owner optional: the vendor login email, default the one saved with the key; label optional); tested by the provider and saved to the account vault. The owner\'s existing account for that provider is updated, never duplicated', optionalSlots: ['owner', 'label'],
    run: ['clikdeploy', 'tools', 'run', 'admin_ai_add_api_key', '--args-json', '-', '--confirm'], stdin: JSON_ARGS('"provider":"{{provider}}","apiKey":"{{secret|json}}","owner":"{{owner}}","label":"{{label}}"') },
  'clikdeploy-connection': { about: 'connect an API key to a ClikDeploy connector (integration) for the signed-in account; the result is `connected` or `NOT connected: <reason>`, read back from ClikDeploy', verify: 'connection',
    run: ['clikdeploy', 'tools', 'run', 'connect_connector', '--args-json', '-', '--confirm'], stdin: JSON_ARGS('"integrationId":"{{integration}}","apiKey":"{{secret|json}}"') },
  // Some vendors expose a token id as the basic-auth username. It can be read from the vault at send time.
  'clikdeploy-connection-basic': { about: 'connect a username and password to a ClikDeploy connector (integration, username; username may be secret:<saved name>); the result is `connected` or `NOT connected: <reason>`', vaultSlots: ['username'], verify: 'connection',
    run: ['clikdeploy', 'tools', 'run', 'connect_connector', '--args-json', '-', '--confirm'], stdin: JSON_ARGS('"integrationId":"{{integration}}","username":"{{username}}","password":"{{secret|json}}"') },
  // The vendor gives one key and it is the basic-auth username (BugHerd, HTML/CSS to Image): the password is blank unless one is given.
  'clikdeploy-connection-basic-key': { about: 'connect a key that is the basic-auth USERNAME to a ClikDeploy connector (integration; password optional, blank by default); the result is `connected` or `NOT connected: <reason>`', optionalSlots: ['password'], verify: 'connection',
    run: ['clikdeploy', 'tools', 'run', 'connect_connector', '--args-json', '-', '--confirm'], stdin: JSON_ARGS('"integrationId":"{{integration}}","username":"{{secret|json}}","password":"{{password}}"') },
  // The captured value is a TOTP authenticator seed (a base32 key or an otpauth:// URI) for one of the
  // owner's vendor accounts (account, e.g. "aws/root"). ClikDeploy stores it encrypted and hands out
  // only the rolling code (auth_code / admin_vendor_mfa_code), never the seed. The admin's own API key
  // is enough to store it during an account setup.
  'clikdeploy-vendor-mfa': { about: 'store a vendor authenticator seed in ClikDeploy (account, e.g. "aws/root"; label optional, no spaces); only the rolling code is ever handed out, never the seed', optionalSlots: ['label'],
    run: ['clikdeploy', 'tools', 'run', 'admin_vendor_mfa_store', '--args-json', '-', '--confirm'], stdin: JSON_ARGS('"account":"{{account}}","seed":"{{secret|json}}","label":"{{label}}"') },
};

export const CONNECTION_TO = new Set(['clikdeploy-connection', 'clikdeploy-connection-basic', 'clikdeploy-connection-basic-key']);
export const CONNECTION_SLOTS = new Set(['integration', 'username', 'password']);


/** A connection destination holds only integration, username and password in `with`; any other name there is a connection value
 * (`--with org_api_key=...` on the command line has no other place to go). */
export function reshape(item: Destination): Destination {
  let rest = item;
  let connectionValues = rest.connectionValues;
  if (CONNECTION_TO.has(rest.to) && rest.with && typeof rest.with === 'object') {
    const slots: Record<string, string> = {}; const extra: Record<string, string> = {};
    for (const [name, v] of Object.entries(rest.with)) (CONNECTION_SLOTS.has(name) ? slots : extra)[name] = v;
    if (Object.keys(extra).length) {
      const given = typeof connectionValues === 'string' ? (() => { try { return JSON.parse(connectionValues as string) as Record<string, string>; } catch { return undefined; } })() : connectionValues;
      if (given && typeof given === 'object') { connectionValues = { ...extra, ...given }; rest = { ...rest, with: slots }; }
      else if (connectionValues === undefined) { connectionValues = extra; rest = { ...rest, with: slots }; }
    }
  }
  return connectionValues === undefined ? rest : { ...rest, connectionValues };
}

/** A saved destination that connects a key through connect_connector is read back like the built-in ones: an older saved copy of a
 * built-in (written before `verify` existed) or a hand-made one must not fall through to a bare "delivered". */
export function adopt(template: Template, slots: readonly string[]): Template {
  if (template.verify || !template.run.includes('connect_connector') || !slots.includes('integration')) return template;
  return { ...template, verify: 'connection' };
}

/**
 * The stored authenticator account that belongs to a site: the one whose first part ("bamboohr" of "bamboohr/developer-portal")
 * is a label of the site's host (developers.bamboohr.com). Undefined when none or several match: guessing between two accounts
 * would type a wrong code, and a site locks an account after a few of those.
 */
export function vendorMfaAccountFor(siteUrl: string, accounts: readonly string[]): string | undefined {
  let labels: string[];
  try { labels = new URL(siteUrl).hostname.toLowerCase().split('.'); } catch { /* fallback-ok: not a URL matches no account */ return undefined; }
  const matches = accounts.filter(account => { const vendor = account.split('/')[0]!.toLowerCase(); return vendor.length >= 3 && labels.includes(vendor); });
  return matches.length === 1 ? matches[0] : undefined;
}

/** Whether ClikDeploy delivers this destination: its CLI, or a connection it reads back. */
export const owns = (template: Template): boolean => template.verify === 'connection' || template.run[0] === 'clikdeploy';

