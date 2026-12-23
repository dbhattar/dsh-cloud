// Test accounts for authenticated scans (docs/design-scan-ui.md, P3). A person stores a login for one of their verified domains; the
// password is sealed with AES-256-GCM and never leaves the gateway: no route returns it, and nothing in this slice reads it back
// (a later step that hands it to the scanner will call `open`). The key is derived from the runner secret with its own label, so it is
// not the secret itself and not shared with the instance passwords. The row's owner and domain are bound in as additional data, so a
// sealed value copied to another row does not open.
import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';

/** Most test accounts one verified domain may hold, and one account in all. */
export const MAX_PER_DOMAIN = 3;
export const MAX_PER_ACCOUNT = 15;
export const MAX_LABEL = 40;
export const MAX_USERNAME = 120;
export const MAX_SECRET = 200;

/** Why a change was refused: `code` is one of invalid, limit, not_found, rate_limited, bad_request. */
export class CredentialError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

// Printable text only: no control characters (including line breaks and NUL), nothing else invisible that could hide in a label.
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/u;

function text(value, name, max, { trim }) {
  if (typeof value !== 'string') throw new CredentialError('invalid', `${name} must be text.`);
  const v = trim ? value.trim() : value;
  if (v.length === 0) throw new CredentialError('invalid', `${name} is required.`);
  if (v.length > max) throw new CredentialError('invalid', `${name} can be at most ${max} characters.`);
  if (CONTROL.test(v)) throw new CredentialError('invalid', `${name} cannot hold control characters.`);
  return v;
}

/** The fields of a new test account, checked: label and username are trimmed; the password is kept exactly as typed. */
export function cleanCredential(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new CredentialError('bad_request', 'The request body must be a JSON object.');
  const unknown = Object.keys(body).filter((k) => !['label', 'username', 'password'].includes(k));
  if (unknown.length > 0) throw new CredentialError('bad_request', 'Only label, username and password are accepted.');
  return {
    label: text(body.label, 'The name', MAX_LABEL, { trim: true }),
    username: text(body.username, 'The username', MAX_USERNAME, { trim: true }),
    password: text(body.password, 'The password', MAX_SECRET, { trim: false }),
  };
}

/** Seals and opens secrets with a key derived from `secret` (the runner secret). */
export function createVault(secret) {
  if (typeof secret !== 'string' || secret.length < 16) throw new Error('a vault needs a secret of at least 16 characters');
  const key = createHmac('sha256', secret).update('scan-credential-key|v1').digest();
  const aad = (userId, domainId) => Buffer.from(`scan-credential|${userId}|${domainId}`);
  return {
    seal(plain, userId, domainId) {
      const iv = randomBytes(12);
      const c = createCipheriv('aes-256-gcm', key, iv);
      c.setAAD(aad(userId, domainId));
      const body = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
      return `v1.${iv.toString('base64url')}.${c.getAuthTag().toString('base64url')}.${body.toString('base64url')}`;
    },
    /** The plain text, or null when the value was altered, belongs to another row, or was sealed with another key. */
    open(sealed, userId, domainId) {
      const [v, iv, tag, body] = String(sealed).split('.');
      if (v !== 'v1' || !iv || !tag || body === undefined) return null;
      try {
        const d = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64url'));
        d.setAAD(aad(userId, domainId));
        d.setAuthTag(Buffer.from(tag, 'base64url'));
        return Buffer.concat([d.update(Buffer.from(body, 'base64url')), d.final()]).toString('utf8');
      } catch { return null; }
    },
  };
}
