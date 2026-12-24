/**
 * Which portals receive the operator's app token (`SOCRATA_APP_TOKEN`, sent as `X-App-Token`).
 *
 * The operator chooses them: the default portal (`DATA_PORTAL_URL`), and the hostnames in
 * `SOCRATA_APP_TOKEN_PORTALS`, separated by commas. Any other portal is called without the token, at
 * the lower rate portals give anonymous requests.
 *
 * The rule reads the parsed URL of the request itself: `https:`, the default port, and a hostname
 * equal to one of those, in lower case. There are no suffixes and no wildcards. Both settings are
 * read per request, since src/index.ts loads .env after every module has been imported.
 */
import type { AxiosRequestConfig } from 'axios';
import { getDefaultDomain } from './portal-config.js';

const HEADER = 'X-App-Token';

/** The hostname a request to `url` reaches over https on the default port, or undefined for any other request. */
function httpsHostname(url: string): string | undefined {
  if (!URL.canParse(url)) return undefined;
  const { protocol, port, hostname } = new URL(url);
  return protocol === 'https:' && port === '' ? hostname : undefined;
}

function receivesToken(url: string): boolean {
  const hostname = httpsHostname(url);
  if (!hostname) return false;
  const listed = (process.env.SOCRATA_APP_TOKEN_PORTALS ?? '').split(',').map((entry) => entry.trim().toLowerCase());
  return listed.includes(hostname) || hostname === httpsHostname(`https://${getDefaultDomain() ?? ''}`);
}

/** The app token header of a request to `url`: empty when that portal does not receive it, or no token is set. */
export function appTokenHeader(url: string): Record<string, string> {
  const token = process.env.SOCRATA_APP_TOKEN;
  return token && receivesToken(url) ? { [HEADER]: token } : {};
}

/** Decides the header again for the URL a redirect goes to. Axios calls it before each redirected request. */
export const appTokenOnRedirect: NonNullable<AxiosRequestConfig['beforeRedirect']> = (options) => {
  for (const name of Object.keys(options.headers)) {
    if (name.toLowerCase() === HEADER.toLowerCase()) delete options.headers[name];
  }
  Object.assign(options.headers, appTokenHeader(options.href));
};
