// What a person may choose for a scan beyond the domain (docs/design-scan-ui.md, slice P2): a depth preset, the areas to look at, paths to start from and
// to leave alone, and whether to be told by email. Everything is a fixed menu or a validated plain path; the only text of the person's that can reach
// ARTEX is a path that passed `cleanPath`, and it goes into the task goal inside a fixed sentence as quoted data.
import { ScanError } from './db.js';

/** Depth presets: the time and the coverage profile. The time can still be set by hand (`timeoutSeconds`), within the deployment's limits. */
export const SCAN_PRESETS = Object.freeze({
  quick: Object.freeze({ label: 'Quick', description: 'A surface check: what is exposed from the outside.', seconds: 600, profile: 'recon_surface', work: 'Light' }),
  standard: Object.freeze({ label: 'Standard', description: 'Pages, forms and API endpoints, tested in reasonable depth.', seconds: 1800, profile: 'web_api', work: 'Standard' }),
  deep: Object.freeze({ label: 'Deep', description: 'The same, with the most time to follow what it finds.', seconds: 3600, profile: 'web_api', work: 'Extended' }),
});
export const DEFAULT_PRESET = 'standard';

/** Which per-scan token budget a scan gets (the proxy has one per depth): its preset, or 'standard' for a scan made with the older request shape. */
export const depthOf = (options) => (options && typeof options.preset === 'string' && Object.hasOwn(SCAN_PRESETS, options.preset) ? options.preset : 'standard');

/** The areas to look at. The sentence is the gateway's own; `available: false` ones need something that does not exist yet (a test account). */
export const FOCUS_AREAS = Object.freeze({
  injection: Object.freeze({ label: 'Injection and input handling', description: 'SQL, command and template injection, cross-site scripting.', sentence: 'input handling and injection (SQL, command and template injection, cross-site scripting)', available: true }),
  access_control: Object.freeze({ label: 'Access control', description: 'Whether one user can reach another user\'s data or an admin function.', sentence: 'access control (whether data or functions meant for other users or administrators can be reached)', available: true }),
  exposed_files: Object.freeze({ label: 'Exposed files and configuration', description: 'Backups, source-control folders, environment and debug files.', sentence: 'exposed files and configuration (backups, source-control folders, environment and debug files)', available: true }),
  headers_tls: Object.freeze({ label: 'Security headers and TLS', description: 'Missing headers, cookie flags, certificate and protocol settings.', sentence: 'security headers, cookie flags and TLS configuration', available: true }),
  authentication: Object.freeze({ label: 'Authentication and sessions', description: 'Sign-in, sessions and password handling. Needs a test account.', sentence: 'authentication and session handling', available: false }),
});

export const MAX_START_PATHS = 10;
export const MAX_SKIP_PATHS = 20;
const MAX_PATH = 100;
// A plain URL path: letters, digits and the unreserved and sub-delimiter characters, no quotes, no query or fragment, no spaces, no control characters.
const PATH = /^\/[A-Za-z0-9._~!$&()*+,;=:@%/-]{0,99}$/;

/** A path as stored, or null when it is not an acceptable plain path on the chosen host (no scheme, host, query, dot segments, bad escapes). */
export function cleanPath(p) {
  if (typeof p !== 'string') return null;
  const s = p.trim();
  if (s.length === 0 || s.length > MAX_PATH || !PATH.test(s)) return null;
  if (s.startsWith('//')) return null; // looks like a host to a URL parser
  let decoded;
  try { decoded = decodeURIComponent(s); } catch { return null; } // a stray or malformed % escape throws
  if (/[\u0000-\u001f\u007f\\?#]/.test(decoded)) return null; // an escaped control character, backslash, query or fragment
  if (decoded.split('/').some((seg) => seg === '.' || seg === '..')) return null;
  return s;
}

function pathList(value, field, max) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new ScanError('bad_request', `${field} must be a list of paths.`);
  if (value.length > max) throw new ScanError('bad_request', `Give at most ${max} paths in that list.`);
  const out = [];
  for (const v of value) {
    const c = cleanPath(v);
    if (c === null) throw new ScanError('bad_request', 'Each path must start with / and use only letters, digits and - . _ ~ / % (no host, query or spaces), up to 100 characters.');
    if (!out.includes(c)) out.push(c);
  }
  return out;
}

/**
 * The choices in a request body, checked: `{ profile, timeoutSeconds, options, notify }` for the scan row. A body with a `profile` and no `preset` is the
 * older shape and yields no options. `limits.maxSeconds` bounds the time.
 */
export function parseChoices(body, limits, defaultSeconds) {
  const hasPreset = body.preset !== undefined;
  if (hasPreset && body.profile !== undefined) throw new ScanError('bad_request', 'Choose a depth or a scan type, not both.');
  if (hasPreset && (typeof body.preset !== 'string' || !Object.hasOwn(SCAN_PRESETS, body.preset))) throw new ScanError('bad_request', 'Choose a depth from the list.');
  const preset = hasPreset ? SCAN_PRESETS[body.preset] : null;
  const profile = preset ? preset.profile : body.profile;
  const seconds = body.timeoutSeconds === undefined ? (preset ? Math.min(preset.seconds, limits.maxSeconds) : defaultSeconds) : body.timeoutSeconds;

  let focus;
  if (body.focus !== undefined) {
    if (!Array.isArray(body.focus) || body.focus.length === 0 || body.focus.length > Object.keys(FOCUS_AREAS).length) throw new ScanError('bad_request', 'Choose at least one area to look at.');
    focus = [];
    for (const f of body.focus) {
      if (typeof f !== 'string' || !Object.hasOwn(FOCUS_AREAS, f)) throw new ScanError('bad_request', 'Choose the areas from the list.');
      if (!FOCUS_AREAS[f].available) throw new ScanError('bad_request', `${FOCUS_AREAS[f].label} is not available yet.`);
      if (!focus.includes(f)) focus.push(f);
    }
  }
  const startPaths = pathList(body.startPaths, 'startPaths', MAX_START_PATHS);
  const skipPaths = pathList(body.skipPaths, 'skipPaths', MAX_SKIP_PATHS);
  if (startPaths.some((p) => skipPaths.includes(p))) throw new ScanError('bad_request', 'A path cannot be both a place to start and a place to avoid.');
  if (body.notify !== undefined && typeof body.notify !== 'boolean') throw new ScanError('bad_request', 'notify must be true or false.');

  const chosen = preset !== null || focus !== undefined || startPaths.length > 0 || skipPaths.length > 0;
  const options = chosen ? { ...(hasPreset ? { preset: body.preset } : {}), ...(focus ? { focus } : {}), ...(startPaths.length ? { startPaths } : {}), ...(skipPaths.length ? { skipPaths } : {}) } : null;
  return { profile, timeoutSeconds: seconds, options, notify: body.notify === true };
}

/** The sentences a scan's options add to its goal. Paths are quoted data in a fixed sentence; they cannot name another host (the egress proxy allows one). */
export function optionSentences(options) {
  const out = [];
  if (options?.startPaths?.length) out.push(`Start from these paths: ${options.startPaths.map((p) => JSON.stringify(p)).join(', ')}.`);
  if (options?.skipPaths?.length) out.push(`Do not test these paths: ${options.skipPaths.map((p) => JSON.stringify(p)).join(', ')}.`);
  return out;
}
export function focusSentence(options) {
  return options?.focus?.length ? options.focus.map((f) => FOCUS_AREAS[f]?.sentence).filter(Boolean).join('; ') : null;
}
