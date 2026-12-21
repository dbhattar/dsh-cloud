import { promises as dns } from 'node:dns';

/** Most domains one account may hold (declared, pending or verified): a verification check costs a DNS lookup. */
export const MAX_DOMAINS_PER_USER = 10;
/** The label in front of a domain where the TXT record goes, and the value's prefix. */
export const TXT_LABEL = '_dsh-verify';
export const TXT_PREFIX = 'dsh-verify=';

/** Why a domain change was refused: `code` is one of invalid_domain, duplicate, limit, not_found. */
export class DomainError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

// A bare, lower-case DNS name with at least one dot and an alphabetic top level: no wildcard, port, path, user info or address literal.
const DOMAIN = /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}$/;

/** The domain as it will be stored (trimmed, lower-case, no trailing dot), or null when it is not a plain host name. */
export function cleanDomain(input) {
  if (typeof input !== 'string' || input.length > 300) return null;
  const d = input.trim().toLowerCase().replace(/\.$/, '');
  return d.length <= 253 && DOMAIN.test(d) ? d : null;
}

export const txtName = (domain) => `${TXT_LABEL}.${domain}`;
export const txtValue = (token) => `${TXT_PREFIX}${token}`;

/**
 * Whether the domain's TXT record at `_dsh-verify.DOMAIN` holds exactly `dsh-verify=TOKEN`: 'match', 'nomatch', or 'error' when the lookup
 * itself failed for a reason other than the name not existing (a timeout, a server failure), so a retry is worth it. `resolve` is a
 * parameter so tests need no network. The gateway only ever looks up a name it built from a validated domain; it fetches no URL.
 */
export async function checkTxt(domain, token, resolve = (name) => dns.resolveTxt(name)) {
  try {
    const records = await resolve(txtName(domain));
    const want = txtValue(token);
    return records.some((chunks) => (Array.isArray(chunks) ? chunks.join('') : String(chunks)) === want) ? 'match' : 'nomatch';
  } catch (e) {
    return e?.code === 'ENOTFOUND' || e?.code === 'ENODATA' ? 'nomatch' : 'error';
  }
}
