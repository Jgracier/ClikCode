/** The registrable domain of a host (eTLD+1), from the public suffix list: authn-test.adyen.com and ca-test.adyen.com are both adyen.com,
 * shop.acme.co.uk is acme.co.uk, and each customer of a hosting suffix is its own site (acme.vercel.app, not vercel.app). */
import { getDomain, getDomainWithoutSuffix } from 'tldts';

/** Hosting suffixes not on the public suffix list whose subdomains are different customers' sites. */
const UNLISTED_HOSTING = ['clikdeploy.app'];
const OPTIONS = { allowPrivateDomains: true } as const;

const clean = (host: string): string => host.toLowerCase().replace(/\.$/, '').replace(/^\[|\]$/g, '');
const unlisted = (name: string): string | undefined => {
  const suffix = UNLISTED_HOSTING.find(s => name.endsWith(`.${s}`));
  return suffix ? `${name.slice(0, -suffix.length - 1).split('.').at(-1)}.${suffix}` : undefined;
};

/** The registrable part of a host name. An IP address or a name with no public suffix (localhost) is itself. */
export function registrableDomain(host: string): string {
  const name = clean(host);
  return unlisted(name) ?? getDomain(name, OPTIONS) ?? name;
}

/** The registrable name without its suffix (`oauth.pipedrive.com` is pipedrive, `www.example.co.uk` is example); a host with none is itself. */
export function registrableName(host: string): string {
  const name = clean(host);
  const own = unlisted(name);
  return own ? own.split('.')[0]! : getDomainWithoutSuffix(name, OPTIONS) ?? name;
}
