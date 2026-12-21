// A bare, lower-case DNS name with at least one dot and an alphabetic top level: no wildcard, port, path, user info or address literal.
// Shared by the gateway (what an account may declare) and the runner (what it will put in a proxy's scope), so the two cannot disagree.
const DOMAIN = /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}$/;

/** The name as it would be stored (trimmed, lower-case, no trailing dot), or null when it is not a plain host name. */
export function cleanHostname(input) {
  if (typeof input !== 'string' || input.length > 300) return null;
  const d = input.trim().toLowerCase().replace(/\.$/, '');
  return d.length <= 253 && DOMAIN.test(d) ? d : null;
}

/** True only for a name that is already exactly as cleanHostname would store it (the runner takes no other form). */
export const isCleanHostname = (input) => cleanHostname(input) === input;
