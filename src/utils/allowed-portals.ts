/**
 * Which portals this server answers for (#64): the hostnames in `ALLOWED_PORTALS`, separated by commas.
 *
 * Unset or blank, any portal a call names is answered, as before this existed. Set, a call that would
 * reach another portal is refused before anything is sent, and a redirect to one is not followed. The
 * default portal (`DATA_PORTAL_URL`) is held to the list like any other: the two settings are
 * independent.
 *
 * A host is matched whole, in lower case, with its port when that is not the default one. There are no
 * suffixes and no wildcards, as in `SOCRATA_APP_TOKEN_PORTALS`. The setting is read per call, since
 * src/index.ts loads .env after every module has been imported.
 */
import type { AxiosRequestConfig } from 'axios';
import { McpError, ErrorCode } from './mcp-errors.js';

function allowedPortals(): string[] {
  return (process.env.ALLOWED_PORTALS ?? '').split(',').map((entry) => entry.trim().toLowerCase()).filter(Boolean);
}

/** Refuses a request to `url` when a list is set and does not hold its host. */
function refuseUnlisted(url: string, what: string): void {
  const allowed = allowedPortals();
  if (allowed.length === 0) return;
  if (URL.canParse(url) && allowed.includes(new URL(url).host)) return;
  throw new McpError(
    ErrorCode.InvalidParams,
    `${what} a portal outside the list this server is limited to, so it was not asked. The portals it answers for: ${allowed.join(', ')}. (An operator sets the list with ALLOWED_PORTALS.)`
  );
}

/** `domain`, or a refusal when it is not a portal this server is limited to. */
export function allowedPortal(domain: string): string {
  refuseUnlisted(`https://${domain}`, 'This call is for');
  return domain;
}

/** Refuses a redirect to `url` when that is a portal outside the list. */
export function allowedRedirect(url: string): void {
  refuseUnlisted(url, 'The portal answered with a redirect to');
}

/** Stops a redirect to a portal outside the list. Axios calls it before each redirected request. */
export const allowedOnRedirect: NonNullable<AxiosRequestConfig['beforeRedirect']> = (options) => allowedRedirect(options.href);
