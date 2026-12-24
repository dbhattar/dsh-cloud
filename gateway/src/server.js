import { readFile } from 'node:fs/promises';
import http from 'node:http';
import { ADMIN_PREFIX, createAdminHandler } from './admin.js';
import { createPolicies } from './policy.js';
import { Audit } from './audit.js';
import { createMailer } from './mail.js';
import { createMailFlows } from './mail-flows.js';
import { BusyError, MIN_PASSWORD, RateLimiter, hashPasswordAsync, normalizeEmail, parseCookies, safeNext, verifyPasswordAsync } from './auth.js';
import { FEEDBACK_KINDS, WEB_DIST, appShellPage, sandboxesPage, domainsPage, scansPage, overviewPage, scanPage, newScanPage, setAnalytics, feedbackPage, forgotPage, launchingPage, loginPage, noticePage, resetPage, waitlistPage } from './pages.js';
import { proxyHttp, proxyUpgrade } from './proxy.js';
import { ChannelClient } from './channel.js';
import { usageProblem } from './states.js';
import { SandboxError, ScanError } from './db.js';
import { SCAN_PROFILES } from './scans.js';
import { DEFAULT_PRESET, FOCUS_AREAS, MAX_SKIP_PATHS, MAX_START_PATHS, SCAN_PRESETS } from './scan-options.js';
import { compareFindings, exportJson, exportMarkdown, tally, tallyClasses } from './scan-findings.js';
import { CredentialError, cleanCredential, createVault } from './scan-credentials.js';
import { DomainError, TXT_LABEL, checkTxt, txtName, txtValue } from './domains.js';
import { DEFAULT_KIND, KINDS, isKind } from '../../common/kinds.js';

const COOKIE = 'gw_session';
/** Where signing in lands when no page was asked for: the all-sandboxes page, not straight into the active sandbox. */
const SANDBOXES_PAGE = '/gw/sandboxes';
const SCANS_HOME = '/gw/overview'; // where people land when the sandbox pages are hidden (SANDBOX_UI off)
/** What a sign-up says for each state of an invite code. */
const INVITE_MESSAGES = {
  missing: 'Enter your invite code.',
  unknown: 'That invite code is not valid. Check it for typos, or ask for a new one.',
  used: 'That invite code has already been used. Ask for a new one.',
  expired: 'That invite code has expired. Ask for a new one.',
  revoked: 'That invite is no longer valid. Ask for a new one.',
};
const ASSET_TYPES = { '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.woff2': 'font/woff2', '.svg': 'image/svg+xml', '.png': 'image/png' };

export function createGateway({ cfg, store, manager, scans, domainResolver, kinds = KINDS, log = console.log, audit = new Audit({ store, log }), mailer = createMailer({ cfg, audit, log }) }) {
  setAnalytics(cfg.gaMeasurementId);
  const mail = createMailFlows({ cfg, store, mailer, audit });
  // Admin-editable settings: the stored overrides are applied to cfg now, and again on every change (policy.js).
  const policies = createPolicies({ cfg, store, log });
  policies.load();
  const loginLimiter = new RateLimiter(10, 15 * 60 * 1000); // failures per address AND email: one person mistyping
  // The two below do not depend on the other half of that key, so changing the email (to dodge the first) or the address does not help
  // an attacker: failures from one address across all emails, and failures against one email from all addresses (SEC-06).
  const loginIpLimiter = new RateLimiter(cfg.loginMaxPerIp ?? 60, 15 * 60 * 1000);
  const loginEmailLimiter = new RateLimiter(cfg.loginMaxPerEmail ?? 30, 60 * 60 * 1000);
  const feedbackLimiter = new RateLimiter(10, 60 * 60 * 1000);
  const sandboxWriteLimiter = new RateLimiter(Math.max(1, cfg.sandboxWritesPerMinute ?? 30), 60 * 1000); // per account: each create, delete and switch makes the runner do real work
  const HOME = cfg.sandboxUi ? SANDBOXES_PAGE : SCANS_HOME; // where sign-in and a hidden page lead
  const scanWriteLimiter = new RateLimiter(10, 60 * 1000); // per account: each scan start and cancel makes the backend do real work
  const credentialWriteLimiter = new RateLimiter(10, 60 * 1000); // per account: every add, replace and removal of a test account
  const vault = createVault(cfg.runnerSecret);
  const domainWriteLimiter = new RateLimiter(20, 60 * 1000); // per account: every declare, check and removal
  const domainCheckLimiter = new RateLimiter(10, 10 * 60 * 1000); // per account and domain: each check is a DNS lookup made on the caller's behalf
  const domainCheckAccountLimiter = new RateLimiter(60, 60 * 60 * 1000); // per account across all its domains
  const signupLimiter = new RateLimiter(10, 60 * 60 * 1000);
  const inviteLookupLimiter = new RateLimiter(30, 60 * 60 * 1000); // checks of an invite link, per address
  const forgotLimiter = new RateLimiter(5, 60 * 60 * 1000); // reset requests, per address of the caller (every request counts)
  const waitlistLimiter = new RateLimiter(5, 60 * 60 * 1000); // waitlist sign-ups, per address of the caller (every request counts)
  const resetLimiter = new RateLimiter(20, 60 * 60 * 1000); // looks at and uses of a reset link, per address of the caller
  // Each limiter only ever forgot a key when that same key was asked about again, so keys minted by a caller (an email per request)
  // stayed for ever. A timer sweeps them (and each limiter caps its own size).
  const limiters = [credentialWriteLimiter, domainWriteLimiter, domainCheckLimiter, domainCheckAccountLimiter, sandboxWriteLimiter, loginLimiter, loginIpLimiter, loginEmailLimiter, feedbackLimiter, signupLimiter, inviteLookupLimiter, forgotLimiter, waitlistLimiter, resetLimiter];
  const sweeper = setInterval(() => limiters.forEach((l) => l.sweep()), 5 * 60 * 1000);
  sweeper.unref();

  // Behind Caddy, the only peer that can connect (SEC-04: the gateway listens on a unix socket shared with Caddy, never on a port a
  // sandbox can reach), the first entry is the address Caddy saw. Without the socket (development, tests) the socket's own address
  // is the fallback, or "local" for a unix socket, which has none.
  const clientIp = (req) => (req.headers['x-forwarded-for'] ?? '').split(',')[0].trim() || req.socket.remoteAddress || 'local';
  const userOf = (req) => store.userBySession(parseCookies(req.headers.cookie)[COOKIE]);
  const sameOrigin = (req) => {
    const o = req.headers.origin;
    if (!o) return true;
    try {
      return new URL(o).host === cfg.publicHost;
    } catch {
      return false;
    }
  };

  function sessionCookie(token, maxAge) {
    return `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${cfg.secureCookies ? '; Secure' : ''}`;
  }
  function send(res, status, body, headers = {}) {
    res.writeHead(status, {
      'cache-control': 'no-store',
      'content-type': 'text/html; charset=utf-8',
      'content-security-policy': "frame-ancestors 'self'",
      'x-frame-options': 'SAMEORIGIN',
      ...headers,
    });
    res.end(body);
  }
  const json = (res, status, obj) => send(res, status, JSON.stringify(obj), { 'content-type': 'application/json' });
  /** The sandbox this account's browser is routed to (its only one, until it makes more). Everything the browser does goes to it. */
  const activeOf = (user) => store.activeSandboxId(user.id) ?? user.id;
  const SANDBOX_STATUS = { not_found: 404, name_taken: 409, last_sandbox: 409, invalid_name: 400, limit: 409, rate_limited: 429, bad_request: 400, not_running: 409 };
  /** The kinds this account may create: the harness's own, and each other kind only if the operator enabled it AND granted it to the account. */
  const kindsFor = (user) => {
    const allowed = store.allowedKinds(user.id);
    return cfg.enabledKinds.filter((k) => isKind(k, kinds) && (k === DEFAULT_KIND || allowed.includes(k)));
  };
  /** The account's sandboxes for the switcher: name, kind, state, how much it stores, and which one is active. */
  async function sandboxView(user) {
    const active = activeOf(user);
    const activeKind = store.kindOfSandbox(active) ?? DEFAULT_KIND;
    let bytes = new Map();
    try {
      bytes = await manager.storageBySandbox();
    } catch {} // storage is shown when known, never guessed
    return {
      active,
      maxSandboxes: cfg.maxSandboxesPerUser || null,
      maxRunning: cfg.maxRunningPerUser || null,
      scans: Boolean(scans), // whether this deployment has managed scans: the dashboard links to the Scans page only then (and only for ARTEX accounts)
      // What the shell must put in the browser's localStorage for the active sandbox's kind (common/kinds.js, browserState); null for most kinds.
      browserState: (Object.hasOwn(kinds, activeKind) ? kinds[activeKind].browserState : null) ?? null,
      // The kinds this person can create: enabled by the operator and granted to the account.
      kinds: kindsFor(user).map((k) => ({ id: k, label: kinds[k].label, description: kinds[k].description })),
      sandboxes: store.sandboxesOf(user.id).map((sb) => ({ id: sb.id, name: sb.name, kind: sb.kind, kindLabel: Object.hasOwn(kinds, sb.kind) ? kinds[sb.kind].label : sb.kind, original: sb.original, active: sb.id === active, state: manager.displayState(sb.id), storageBytes: bytes.get(sb.id) ?? null, createdAt: sb.createdAt })),
    };
  }

  const SCAN_STATUS = { not_found: 404, bad_request: 400, invalid: 400, not_verified: 409, busy: 409, daily_limit: 429, queue_full: 503, rate_limited: 429 };
  /** What the browser is shown of a scan: no ids of other accounts' rows, no backend detail. */
  const scanItem = (x) => ({ id: x.id, domain: x.domain, profile: x.profile, profileLabel: SCAN_PROFILES[x.profile]?.label ?? x.profile, status: x.status, reason: x.reason, timeoutSeconds: x.timeoutSeconds, counts: x.counts, createdAt: x.createdAt, startedAt: x.startedAt, finishedAt: x.finishedAt, options: x.options, notify: x.notify, budgetUsed: scans.budgetUsed(x.id) ?? x.workUsed });
  const scanView = (user) => ({
    profiles: Object.entries(SCAN_PROFILES).map(([id, p]) => ({ id, label: p.label, description: p.description })),
    minSeconds: 300,
    maxSeconds: scans.limits.maxSeconds,
    defaultSeconds: scans.defaultSeconds,
    perDay: scans.limits.perDay,
    left: Math.max(0, scans.limits.perDay - store.scansCreatedSince(user.id, Date.now() - 86_400_000)),
    presets: Object.entries(SCAN_PRESETS).map(([id, p]) => ({ id, label: p.label, description: p.description, seconds: Math.min(p.seconds, scans.limits.maxSeconds), work: p.work, default: id === DEFAULT_PRESET })),
    focusAreas: Object.entries(FOCUS_AREAS).map(([id, f]) => ({ id, label: f.label, description: f.description, available: f.available })),
    canNotify: mailer.enabled, // whether an email when a scan ends can really be sent on this deployment
    maxStartPaths: MAX_START_PATHS,
    maxSkipPaths: MAX_SKIP_PATHS,
    domains: store.domainsOf(user.id).filter((d) => d.status === 'verified').map((d) => ({ id: d.id, domain: d.domain })),
    scans: store.scansOf(user.id).map(scanItem),
  });

  const DOMAIN_STATUS = { not_found: 404, duplicate: 409, limit: 409, invalid_domain: 400, rate_limited: 429, bad_request: 400, forbidden: 403 };
  /** What the browser is shown of a domain: the record to publish while it is pending or failed. The token is the account's own and not secret from it. */
  const domainItem = (d) => ({ id: d.id, domain: d.domain, status: d.status, createdAt: d.createdAt, verifiedAt: d.verifiedAt, lastCheckedAt: d.lastCheckedAt, txtName: txtName(d.domain), txtValue: d.status === 'verified' ? null : txtValue(d.token) });
  /**
   * The account's verified domains changed: tell its ARTEX sandbox's own proxy now (no restart, no .env; see SandboxManager.syncEgress). The answer to
   * the person does not depend on it: a failure is audited once and the list is applied again the next time the sandbox starts.
   */
  const syncEgress = async (user, domainId, domain, opts) => {
    try {
      const r = await manager.syncEgress(user.id, opts);
      if (r.restarted.length || r.deferred.length) audit.record('domain.egress_sync', { userId: user.id, domainId, domain, restarted: r.restarted.length, deferred: r.deferred.length });
    } catch (e) {
      log(`domain egress sync for user ${user.id} failed: ${e.message}`);
      audit.record('domain.egress_sync_failed', { userId: user.id, domainId, domain, error: String(e.message).slice(0, 200) });
    }
  };
  const domainView = (user) => ({ label: TXT_LABEL, domains: store.domainsOf(user.id).map(domainItem) });

  const channel = new ChannelClient({ manager, cfg, log });
  const channelBusy = new Set(); // user ids with a spike message in flight
  const handleAdmin = createAdminHandler({ store, cfg, manager, audit, policies, mail, userOf, clientIp, send, json, sessionToken: (req) => parseCookies(req.headers.cookie)[COOKIE], readJson, log });

  /** A small JSON request body (the admin actions); rejects with status 400 when it is not JSON. */
  function readJson(req) {
    return new Promise((resolve, reject) => {
      let size = 0;
      const chunks = [];
      const bad = () => reject(Object.assign(new Error('bad body'), { status: 400 }));
      req.on('data', (c) => {
        size += c.length;
        if (size > 4096) {
          bad();
          req.destroy();
        } else chunks.push(c);
      });
      req.on('end', () => {
        try {
          const text = Buffer.concat(chunks).toString();
          resolve(text ? JSON.parse(text) : {});
        } catch {
          bad();
        }
      });
      req.on('error', bad);
    });
  }

  function readForm(req) {
    return new Promise((resolve, reject) => {
      let size = 0;
      const chunks = [];
      req.on('data', (c) => {
        size += c.length;
        if (size > 16384) {
          reject(new Error('body too large'));
          req.destroy();
        } else chunks.push(c);
      });
      req.on('end', () => resolve(Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString()))));
      req.on('error', reject);
    });
  }

  async function handleGw(req, res, path) {
    if (path.startsWith('/gw/assets/') && (req.method === 'GET' || req.method === 'HEAD')) {
      // Public on purpose: the login page needs them. Flat directory, no traversal. Build output has hashed names (cached for good); the icons do not (an hour).
      const name = path.slice('/gw/assets/'.length);
      const type = ASSET_TYPES[name.slice(name.lastIndexOf('.'))];
      if (!/^[\w.-]+$/.test(name) || name.includes('..') || !type) return send(res, 404, 'Not found', { 'content-type': 'text/plain' });
      try {
        const body = await readFile(new URL(name, WEB_DIST));
        return send(res, 200, req.method === 'HEAD' ? '' : body, { 'content-type': type, 'cache-control': /-[\w-]{8}\.\w+$/.test(name) ? 'public, max-age=31536000, immutable' : 'public, max-age=3600' });
      } catch {
        return send(res, 404, 'Not found', { 'content-type': 'text/plain' });
      }
    }
    if (path === '/gw/healthz') return send(res, 200, 'ok', { 'content-type': 'text/plain' });
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) && !sameOrigin(req)) return send(res, 403, 'Forbidden', { 'content-type': 'text/plain' });

    const query = new URL(req.url, 'http://x').searchParams;
    const loginOptions = { product: cfg.sandboxUi ? 'workspace' : 'scans', allowSignup: true, inviteRequired: !cfg.allowSignup, canReset: mailer.enabled, canJoinWaitlist: !cfg.allowSignup };
    // Pages whose address holds a secret. Not `no-referrer`: with it a browser sends `Origin: null` on the form post, which the
    // same-origin check rightly refuses. `strict-origin` sends only the origin, never the path and token, and a true Origin.
    const noReferrer = { 'referrer-policy': 'strict-origin' };

    // Sign-in and sign-up page. /gw/signup?invite=CODE is the link an invite is sent as; ?next=/path is where to go afterwards.
    if ((path === '/gw/login' || path === '/gw/signup') && req.method === 'GET') {
      const next = safeNext(query.get('next'));
      if (userOf(req)) return send(res, 303, '', { location: next ?? HOME });
      const code = (query.get('invite') ?? '').trim().slice(0, 100);
      let invite = null;
      if (code) {
        const ip = clientIp(req);
        // Looking up codes is rate limited per address; past the limit nothing is revealed about a code.
        if (inviteLookupLimiter.blocked(ip)) invite = { code, status: 'unknown' };
        else {
          inviteLookupLimiter.fail(ip);
          invite = { code, status: store.inviteStatus(code) };
        }
      }
      // An invite link that cannot be used says why, above the form; the code stays in the field so it can be corrected.
      const error = invite && invite.status !== 'valid' ? INVITE_MESSAGES[invite.status] : undefined;
      const notice = query.get('reset') === '1' ? 'Your password was changed. Sign in with the new one.' : undefined;
      return send(res, 200, loginPage({ ...loginOptions, error, notice, invite, next, mode: path === '/gw/signup' || invite ? 'signup' : 'login' }));
    }
    if (path === '/gw/login' && req.method === 'POST') {
      const form = await readForm(req);
      const email = normalizeEmail(form.email);
      const next = safeNext(form.next);
      const ip = clientIp(req);
      const key = `${ip}|${email}`;
      const again = (error) => loginPage({ ...loginOptions, error, next, email: String(form.email ?? '').slice(0, 254) });
      // Refused before any hashing. Which limit applied is recorded, once per window and key: a flood of refusals used to write one
      // audit row (and one log line) each.
      const limit = loginLimiter.blocked(key) ? [loginLimiter, key, 'address_and_email']
        : loginIpLimiter.blocked(ip) ? [loginIpLimiter, ip, 'address']
          : email && loginEmailLimiter.blocked(email) ? [loginEmailLimiter, email, 'email'] : null;
      if (limit) {
        if (limit[0].firstBlock(limit[1])) audit.record('login.fail', { ip, reason: 'rate_limited', limit: limit[2] });
        return send(res, 429, again('Too many attempts. Try again later.'));
      }
      const user = email ? store.userByEmail(email) : null;
      let ok;
      try {
        ok = await verifyPasswordAsync(String(form.password ?? '').slice(0, 1000), user?.pw_hash);
      } catch (e) {
        if (!(e instanceof BusyError)) throw e;
        return send(res, 503, again('The service is busy right now. Try again in a moment.'), { 'retry-after': '2' });
      }
      if (!user || !ok) {
        loginLimiter.fail(key);
        loginIpLimiter.fail(ip);
        if (email) loginEmailLimiter.fail(email);
        audit.record('login.fail', { userId: user?.id ?? null, ip, reason: 'bad_credentials', email });
        return send(res, 401, again('Invalid email or password.'));
      }
      // Said only after the right password, so it does not confirm that an address has an account.
      if (user.suspended_at) {
        audit.record('login.fail', { userId: user.id, ip: clientIp(req), reason: 'suspended' });
        return send(res, 403, again('This account has been suspended. If you think that is a mistake, contact whoever invited you.'));
      }
      loginLimiter.reset(key);
      audit.record('login.ok', { userId: user.id, ip: clientIp(req) });
      const token = store.createSession(user.id, cfg.sessionTtlSeconds);
      return send(res, 303, '', { location: next ?? HOME, 'set-cookie': sessionCookie(token, cfg.sessionTtlSeconds) });
    }
    if (path === '/gw/signup' && req.method === 'POST') {
      const ip = clientIp(req);
      const form = await readForm(req);
      const email = normalizeEmail(form.email);
      const password = String(form.password ?? '');
      const invite = String(form.invite ?? '').trim();
      const next = safeNext(form.next);
      // The page shown after a failure keeps what was typed (not the password), and the invite as it was entered. Its invite status is a
      // lookup of the code, so it is only asked for after the attempt has been counted (below): an answer given before the limiter saw
      // the request let anyone probe invite codes through the error pages without limit.
      const page = (error, { probe = true } = {}) =>
        loginPage({ ...loginOptions, error, next, email: String(form.email ?? '').slice(0, 254), mode: 'signup', invite: invite ? { code: invite.slice(0, 100), status: probe ? store.inviteStatus(invite) : 'unknown' } : null });
      if (signupLimiter.blocked(ip)) {
        if (signupLimiter.firstBlock(ip)) audit.record('signup.fail', { ip, reason: 'rate_limited' });
        return send(res, 429, page('Too many sign-ups.', { probe: false }));
      }
      signupLimiter.fail(ip); // every attempt counts, whatever it is about
      const fail = (msg, reason) => {
        audit.record('signup.fail', { ip, reason, email });
        return send(res, 400, page(msg));
      };
      if (!email) return fail('Enter a valid email address.', 'invalid_email');
      if (password.length < MIN_PASSWORD || password.length > 200) {
        return fail(`Password must be ${MIN_PASSWORD}-200 characters.`, 'weak_password');
      }
      if (!cfg.allowSignup) {
        const status = invite ? store.inviteStatus(invite) : 'missing';
        if (status !== 'valid') return fail(INVITE_MESSAGES[status], status === 'unknown' ? 'invite_invalid' : `invite_${status}`);
      }
      if (store.userByEmail(email)) return fail('Could not create that account.', 'email_taken');
      let pwHash;
      try {
        pwHash = await hashPasswordAsync(password);
      } catch (e) {
        if (!(e instanceof BusyError)) throw e;
        return send(res, 503, page('The service is busy right now. Try again in a moment.'), { 'retry-after': '2' });
      }
      const id = cfg.allowSignup ? store.createUser(email, pwHash) : store.createUserWithInvite(email, pwHash, invite);
      if (id === null) return fail(INVITE_MESSAGES.used, 'invite_used'); // spent by someone else between the check and now
      store.removeFromWaitlist(email);
      audit.record('signup.ok', { userId: id, ip, viaInvite: !cfg.allowSignup });
      const token = store.createSession(id, cfg.sessionTtlSeconds);
      return send(res, 303, '', { location: next ?? HOME, 'set-cookie': sessionCookie(token, cfg.sessionTtlSeconds) });
    }
    if (path === '/gw/logout' && req.method === 'POST') {
      const t = parseCookies(req.headers.cookie)[COOKIE];
      audit.record('logout', { userId: userOf(req)?.id ?? null, ip: clientIp(req) });
      if (t) store.deleteSession(t);
      return send(res, 303, '', { location: '/gw/login', 'set-cookie': sessionCookie('', 0) });
    }

    // ---- the waitlist: people with no invite ask for a place; an admin invites them from the panel ----
    if (path === '/gw/waitlist' && !cfg.allowSignup && (req.method === 'GET' || req.method === 'POST')) {
      if (req.method === 'GET') return send(res, 200, waitlistPage({}));
      const ip = clientIp(req);
      const form = await readForm(req);
      if (waitlistLimiter.blocked(ip)) {
        if (waitlistLimiter.firstBlock(ip)) audit.record('waitlist.join', { ip, reason: 'rate_limited' });
        return send(res, 429, waitlistPage({ error: 'Too many requests. Try again later.' }));
      }
      waitlistLimiter.fail(ip);
      const email = normalizeEmail(form.email);
      if (!email) return send(res, 400, waitlistPage({ error: 'Enter a valid email address.', email: String(form.email ?? '').slice(0, 254) }));
      // Someone who already has an account is not added, and is not told so: the answer is the same for everyone.
      const result = store.userByEmail(email) ? 'account' : store.joinWaitlist(email);
      if (result === 'full') return send(res, 503, waitlistPage({ error: 'The waitlist is full right now. Please try again later.', email }));
      // A new address is asked to confirm; so is a repeat that never did (the first message may not have gone, or was lost), within the
      // per-address mail limit. A confirmed address is not mailed again.
      if (mailer.enabled && (result === 'new' || (result === 'exists' && !store.waitlistEntry(email)?.confirmedAt))) mail.waitlistConfirm(email);
      audit.record('waitlist.join', { ip, result: result === 'account' ? 'exists' : result });
      return send(res, 200, waitlistPage({ done: true, confirmMail: mailer.enabled }));
    }
    if (path === '/gw/waitlist/confirm' && !cfg.allowSignup && (req.method === 'GET' || req.method === 'POST')) {
      const form = req.method === 'POST' ? await readForm(req) : Object.fromEntries(query);
      const email = normalizeEmail(form.e);
      if (!email || !mail.waitlistSigOk(email, form.t)) return send(res, 400, noticePage({ title: 'This link does not work', message: 'The link is incomplete or was changed. Use the link in the message, or join the waitlist again.' }));
      if (req.method === 'GET') return send(res, 200, noticePage({ title: 'Confirm your place', message: 'Confirm that this address is yours, and stay on the waitlist.', action: { label: 'Confirm', href: '/gw/waitlist/confirm', fields: { e: email, t: String(form.t) } } }));
      if (store.confirmWaitlist(email)) audit.record('waitlist.confirm', { ip: clientIp(req) });
      return send(res, 200, noticePage({ title: 'Thank you', message: 'Your place on the waitlist is confirmed. We will email you an invitation when a place opens.' }));
    }
    // ---- password reset by email (docs/email.md) ----
    if (path === '/gw/forgot' && req.method === 'GET') return send(res, 200, forgotPage({ available: mailer.enabled }));
    if (path === '/gw/forgot' && req.method === 'POST') {
      const ip = clientIp(req);
      const form = await readForm(req);
      if (!mailer.enabled) return send(res, 200, forgotPage({ available: false }));
      if (forgotLimiter.blocked(ip)) {
        if (forgotLimiter.firstBlock(ip)) audit.record('password.reset_request', { ip, reason: 'rate_limited' });
        return send(res, 429, forgotPage({ error: 'Too many requests. Try again later.' }));
      }
      forgotLimiter.fail(ip);
      const email = normalizeEmail(form.email);
      if (!email) return send(res, 400, forgotPage({ error: 'Enter a valid email address.', email: String(form.email ?? '').slice(0, 254) }));
      const r = mail.requestReset(email);
      audit.record('password.reset_request', { ip, userId: r.userId, known: r.known, queued: r.queued });
      // The same page whether or not the address has an account, so this cannot be used to find out who has one.
      return send(res, 200, forgotPage({ sent: true }));
    }
    if (path === '/gw/reset' && req.method === 'GET') {
      const ip = clientIp(req);
      const token = (query.get('token') ?? '').slice(0, 100);
      if (resetLimiter.blocked(ip)) return send(res, 429, resetPage({ token, status: 'unknown', error: 'Too many attempts. Try again later.' }), noReferrer);
      resetLimiter.fail(ip);
      return send(res, 200, resetPage({ token, status: store.resetTokenStatus(token) }), noReferrer);
    }
    if (path === '/gw/reset' && req.method === 'POST') {
      const ip = clientIp(req);
      const form = await readForm(req);
      const token = String(form.token ?? '').slice(0, 100);
      if (resetLimiter.blocked(ip)) return send(res, 429, resetPage({ token, status: 'unknown', error: 'Too many attempts. Try again later.' }), noReferrer);
      resetLimiter.fail(ip);
      const status = store.resetTokenStatus(token);
      if (status !== 'valid') return send(res, 400, resetPage({ token, status }), noReferrer);
      const password = String(form.password ?? '');
      // Checked before the token is used up, so a typo does not cost the link.
      if (password.length < MIN_PASSWORD || password.length > 200) return send(res, 400, resetPage({ token, status, error: `Password must be ${MIN_PASSWORD}-200 characters.` }), noReferrer);
      if (password !== String(form.confirm ?? '')) return send(res, 400, resetPage({ token, status, error: 'The two passwords are not the same.' }), noReferrer);
      // Hashed before the link is used up: a refusal because the service is busy must not cost the person their link.
      let pwHash;
      try {
        pwHash = await hashPasswordAsync(password);
      } catch (e) {
        if (!(e instanceof BusyError)) throw e;
        return send(res, 503, resetPage({ token, status, error: 'The service is busy right now. Try again in a moment.' }), { ...noReferrer, 'retry-after': '2' });
      }
      const userId = store.consumeResetToken(token);
      if (userId === null) return send(res, 400, resetPage({ token, status: 'used' }), noReferrer); // used by another request just now
      store.setPassword(userId, pwHash); // also ends every session of the account
      audit.record('password.reset', { userId, ip });
      mail.passwordChanged(userId);
      return send(res, 303, '', { location: '/gw/login?reset=1', ...noReferrer });
    }
    // ---- opting out of the "your workspace finished" message; the link in the message carries a signature ----
    if (path === '/gw/mail/stop' && (req.method === 'GET' || req.method === 'POST')) {
      const form = req.method === 'POST' ? await readForm(req) : Object.fromEntries(query);
      const userId = /^\d{1,9}$/.test(String(form.u ?? '')) ? Number(form.u) : null;
      if (userId === null || !mail.stopSigOk(userId, form.t) || !store.userById(userId)) return send(res, 400, noticePage({ title: 'This link does not work', message: 'The link is incomplete or was changed. Use the link in the message, or ask whoever runs this service.' }));
      const fields = { u: String(userId), t: String(form.t) };
      if (req.method === 'GET') return send(res, 200, noticePage({ title: 'Stop these emails?', message: 'You will no longer get a message when your workspace finishes working while you are away. Other messages, such as password resets, still arrive.', action: { label: 'Stop these emails', href: '/gw/mail/stop', fields } }));
      const on = form.on === '1';
      store.setMailNotices(userId, on);
      audit.record(on ? 'mail.opt_in' : 'mail.opt_out', { userId, ip: clientIp(req) });
      return send(res, 200, noticePage(on
        ? { title: 'Turned back on', message: 'You will get a message when your workspace finishes working while you are away.' }
        : { title: 'Done', message: 'You will not get these messages any more.', action: { label: 'Turn them back on', href: '/gw/mail/stop', fields: { ...fields, on: '1' } } }));
    }
    // All of the account's sandboxes as cards; the page loads them from /gw/api/sandboxes. A page, not an API: it needs the sign-in redirect back here.
    if (path === '/gw/sandboxes' && req.method === 'GET') {
      const gridUser = userOf(req);
      if (!gridUser) return send(res, 303, '', { location: `/gw/login?next=${encodeURIComponent('/gw/sandboxes')}` });
      if (!cfg.sandboxUi) return send(res, 303, '', { location: HOME });
      return send(res, 200, sandboxesPage({ email: gridUser.email, workspaceName: cfg.workspaceName }), { 'cache-control': 'no-store' });
    }
    // The scan-product pages. Where scanning is not available to the account (no grant, or no scans on this deployment) the page itself says so; with the
    // sandbox pages on they redirect to the dashboard as before. One scan's page is /gw/scans/ID: an id that is not this account's is answered by the page's own "not found".
    const scanPageRoute = req.method === 'GET' ? /^\/gw\/(domains|scans|overview|scans\/new|scans\/([1-9][0-9]{0,15}))$/.exec(path) : null;
    if (scanPageRoute) {
      const pageUser = userOf(req);
      if (!pageUser) return send(res, 303, '', { location: `/gw/login?next=${encodeURIComponent(path)}` });
      const needsScans = scanPageRoute[1] !== 'domains';
      const enabled = kindsFor(pageUser).includes('artex') && (!needsScans || Boolean(scans));
      if (!enabled && cfg.sandboxUi) return send(res, 303, '', { location: SANDBOXES_PAGE });
      const common = { email: pageUser.email, isAdmin: pageUser.isAdmin, enabled, sandboxUi: cfg.sandboxUi };
      const html = scanPageRoute[1] === 'domains' ? domainsPage(common)
        : scanPageRoute[1] === 'scans' ? scansPage(common)
        : scanPageRoute[1] === 'overview' ? overviewPage(common)
        : scanPageRoute[1] === 'scans/new' ? newScanPage(common)
        : scanPage({ ...common, id: Number(scanPageRoute[2]) });
      return send(res, 200, html, { 'cache-control': 'no-store' });
    }
    if (path === '/gw/feedback') {
      const fbUser = userOf(req);
      if (!fbUser) return send(res, 303, '', { location: '/gw/login' });
      if (req.method === 'GET') {
        const q = new URL(req.url, 'http://x').searchParams;
        const context = {};
        for (const k of ['source', 'harness_version', 'device_info']) {
          const v = q.get(`prefill_${k}`);
          if (v) context[k] = v.slice(0, 500);
        }
        return send(res, 200, feedbackPage({ email: fbUser.email, context }));
      }
      if (req.method === 'POST') {
        const form = await readForm(req);
        const message = String(form.message ?? '').trim();
        const context = {};
        for (const k of ['source', 'harness_version', 'device_info']) if (form[k]) context[k] = String(form[k]).slice(0, 500);
        if (!message || message.length > 4000) {
          return send(res, 400, feedbackPage({ email: fbUser.email, context, error: 'Enter a message up to 4000 characters.' }));
        }
        if (feedbackLimiter.blocked(String(fbUser.id))) {
          return send(res, 429, feedbackPage({ email: fbUser.email, context, error: 'Too much feedback sent. Try again later.' }));
        }
        feedbackLimiter.fail(String(fbUser.id));
        const kind = FEEDBACK_KINDS.includes(form.kind) ? form.kind : 'other';
        store.addFeedback(fbUser.id, kind, message, context);
        return send(res, 200, feedbackPage({ email: fbUser.email, sent: true }));
      }
    }

    // The admin panel: its own guard and route table (admin.js), before anything else that needs a session.
    if (path === ADMIN_PREFIX || path.startsWith(`${ADMIN_PREFIX}/`)) return handleAdmin(req, res, path);

    const user = userOf(req);
    if (!user) return json(res, 401, { error: 'unauthenticated' });
    if (path === '/gw/api/me' && req.method === 'GET') return json(res, 200, { id: user.id, email: user.email, welcomed: store.welcomedAt(user.id) !== null, admin: user.isAdmin });
    if (path === '/gw/api/welcome' && req.method === 'POST') {
      store.markWelcomed(user.id);
      return json(res, 200, { welcomed: true });
    }
    if (path === '/gw/api/status' && req.method === 'GET') {
      return json(res, 200, manager.status(activeOf(user)));
    }
    if (path === '/gw/api/limits' && req.method === 'GET') {
      return json(res, 200, await manager.limits(user.id, activeOf(user)));
    }
    if (path === '/gw/api/usage' && req.method === 'GET') {
      if (!manager.llm) return json(res, 404, { error: 'metering is not enabled' });
      try {
        const usage = await manager.llm.usage(user.id);
        // The shared budget's totals are not the user's business; they only need to know whether it is used up and when it resets.
        const global = usage.global ? { exhausted: usage.global.exhausted, resetsAt: usage.global.resetsAt } : null;
        return json(res, 200, { ...usage, global, problem: usageProblem({ ...usage, global }) });
      } catch (e) {
        log(`usage lookup failed user=${user.id}: ${e.message}`);
        return json(res, 502, { error: 'usage unavailable' });
      }
    }
    if (path === '/gw/api/start' && req.method === 'POST') {
      const sid = activeOf(user);
      manager.touch(sid);
      manager.ensure(sid, { explicit: true }).catch(() => {}); // outcome is reported through /gw/api/status
      return json(res, 202, manager.status(sid));
    }
    // Spike, off unless CHANNEL_SPIKE=1: what an inbound chat message would do after the sender was matched to this account.
    if (path === '/gw/api/channel-spike' && req.method === 'POST' && cfg.channelSpike) {
      if (channelBusy.has(user.id)) return json(res, 429, { error: 'a channel message is already running for this account' });
      const body = await readJson(req);
      if (typeof body.text !== 'string' || !body.text.trim() || body.text.length > 2000) return json(res, 400, { error: 'text is required (at most 2000 characters)' });
      channelBusy.add(user.id);
      try {
        const out = await channel.send(activeOf(user), body.text, { sessionId: typeof body.sessionId === 'string' ? body.sessionId : undefined, approve: async () => (body.approve === 'allowed-once' ? 'allowed-once' : 'rejected'), timeoutMs: Math.min(Number(body.timeoutMs) || 60000, 300000) });
        return json(res, 200, out);
      } catch (e) {
        log(`channel spike failed user=${user.id}: ${e.message}`);
        return json(res, 502, { error: e.message });
      } finally {
        channelBusy.delete(user.id);
      }
    }
    if (path === '/gw/api/stop' && req.method === 'POST') {
      // ?hold=1 (the app's Stop button): stay stopped until the user starts it again, instead of waking on the next request.
      if (new URL(req.url, 'http://x').searchParams.get('hold') === '1') await manager.stopAndHold(activeOf(user));
      else {
        const info = await manager.runner.info(activeOf(user));
        if (info?.running) await manager.stop(activeOf(user), 'user');
      }
      return json(res, 200, { state: 'stopped' });
    }
    if (path === '/gw/api/restart' && req.method === 'POST') {
      await manager.restart(activeOf(user)); // returns once the old container is stopped and the new start is under way
      return json(res, 202, manager.status(activeOf(user)));
    }

    const credRoute = /^\/gw\/api\/domains\/([1-9][0-9]{0,15})\/accounts(?:\/([1-9][0-9]{0,15}))?$/.exec(path);
    if (credRoute) {
      const domainId = Number(credRoute[1]);
      const credId = credRoute[2] ? Number(credRoute[2]) : null;
      const CRED_STATUS = { not_found: 404, limit: 409, invalid: 400, bad_request: 400, rate_limited: 429 };
      const credView = () => ({ accounts: store.credentialsOf(user.id, domainId) });
      try {
        // Same gate as the domains themselves: ARTEX accounts only, and another account's domain is the answer for one that does not exist.
        if (!kindsFor(user).includes('artex') || !store.domainOf(user.id, domainId)) return json(res, 404, { error: 'not found' });
        const allowed = credId === null ? ['GET', 'POST'] : ['PUT', 'DELETE'];
        if (!allowed.includes(req.method)) return json(res, 404, { error: 'not found' });
        if (req.method !== 'GET') {
          const key = String(user.id);
          if (credentialWriteLimiter.blocked(key)) {
            if (credentialWriteLimiter.firstBlock(key)) audit.record('credential.rate_limited', { userId: user.id, ip: clientIp(req) });
            throw new CredentialError('rate_limited', 'Too many changes in a short time. Wait a minute and try again.');
          }
          credentialWriteLimiter.fail(key);
        }
        if (req.method === 'GET') return json(res, 200, credView());
        if (req.method === 'DELETE') {
          const row = store.sealedCredential(user.id, credId);
          if (!row || row.domain_id !== domainId) throw new CredentialError('not_found', 'No such test account.');
          store.removeCredential(user.id, credId);
          audit.record('credential.removed', { userId: user.id, domainId, credentialId: credId, ip: clientIp(req) });
          return json(res, 200, credView());
        }
        let body;
        try { body = await readJson(req); } catch { throw new CredentialError('bad_request', 'The request body must be a JSON object of up to 4 KB.'); }
        if (req.method === 'POST') {
          const c = cleanCredential(body);
          const id = store.addCredential(user.id, domainId, { label: c.label, username: c.username, sealed: vault.seal(c.password, user.id, domainId) });
          audit.record('credential.added', { userId: user.id, domainId, credentialId: id, ip: clientIp(req) });
          return json(res, 201, credView());
        }
        const row = store.sealedCredential(user.id, credId);
        if (!row || row.domain_id !== domainId) throw new CredentialError('not_found', 'No such test account.');
        const c = cleanCredential({ ...(body !== null && typeof body === 'object' && !Array.isArray(body) ? body : {}), label: 'x' });
        store.replaceCredential(user.id, credId, { username: c.username, sealed: vault.seal(c.password, user.id, domainId) });
        audit.record('credential.replaced', { userId: user.id, domainId, credentialId: credId, ip: clientIp(req) });
        return json(res, 200, credView());
      } catch (e) {
        if (e instanceof CredentialError) return json(res, CRED_STATUS[e.code] ?? 400, { error: e.message, code: e.code });
        throw e;
      }
    }
    const domainRoute = /^\/gw\/api\/domains(?:\/([1-9][0-9]{0,15})(\/verify)?)?$/.exec(path);
    if (domainRoute) {
      const id = domainRoute[1] ? Number(domainRoute[1]) : null;
      try {
        // Only accounts the operator granted ARTEX to hold domains; the answer for everyone else is the same as for a route that does not exist.
        if (!kindsFor(user).includes('artex')) return json(res, 404, { error: 'not found' });
        const key = String(user.id);
        if (req.method !== 'GET') {
          if (domainWriteLimiter.blocked(key)) {
            if (domainWriteLimiter.firstBlock(key)) audit.record('domain.rate_limited', { userId: user.id, ip: clientIp(req) });
            throw new DomainError('rate_limited', 'Too many changes in a short time. Wait a minute and try again.');
          }
          domainWriteLimiter.fail(key);
        }
        if (id === null && req.method === 'GET') return json(res, 200, domainView(user));
        if (id === null && req.method === 'POST') {
          let body;
          try { body = await readJson(req); } catch { throw new DomainError('bad_request', 'The request body must be a JSON object of up to 4 KB.'); }
          if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new DomainError('bad_request', 'The request body must be a JSON object.');
          const made = store.declareDomain(user.id, body.domain);
          audit.record('domain.declare', { userId: user.id, domainId: made.id, domain: made.domain, ip: clientIp(req) });
          return json(res, 201, { domain: made.id, ...domainView(user) });
        }
        if (id !== null && domainRoute[2] && req.method === 'POST') {
          const d = store.domainOf(user.id, id);
          if (!d) throw new DomainError('not_found', 'No such domain.');
          if (d.status !== 'verified') {
            const ckey = `${user.id}:${id}`;
            if (domainCheckLimiter.blocked(ckey) || domainCheckAccountLimiter.blocked(key)) {
              if (domainCheckLimiter.firstBlock(ckey)) audit.record('domain.rate_limited', { userId: user.id, domainId: id, ip: clientIp(req) });
              throw new DomainError('rate_limited', 'Too many checks for now. DNS changes can take a few minutes to appear; try again shortly.');
            }
            domainCheckLimiter.fail(ckey);
            domainCheckAccountLimiter.fail(key);
            const result = await checkTxt(d.domain, d.token, domainResolver);
            if (result === 'error') {
              audit.record('domain.verify_attempt', { userId: user.id, domainId: id, domain: d.domain, result, ip: clientIp(req) });
              throw new DomainError('bad_request', 'The DNS lookup did not complete. Try again in a moment.');
            }
            const after = store.markDomainChecked(user.id, id, result === 'match');
            audit.record(after.status === 'verified' ? 'domain.verified' : 'domain.verify_failed', { userId: user.id, domainId: id, domain: d.domain, ip: clientIp(req) });
            if (after.status === 'verified') await syncEgress(user, id, d.domain, { recreate: true });
          }
          return json(res, 200, domainView(user));
        }
        if (id !== null && !domainRoute[2] && req.method === 'DELETE') {
          const d = store.domainOf(user.id, id);
          store.removeDomain(user.id, id);
          audit.record('domain.revoke', { userId: user.id, domainId: id, domain: d?.domain, ip: clientIp(req) });
          await syncEgress(user, id, d?.domain, { recreate: false });
          return json(res, 200, domainView(user));
        }
      } catch (e) {
        if (e instanceof DomainError) return json(res, DOMAIN_STATUS[e.code] ?? 400, { error: e.message, code: e.code });
        throw e;
      }
    }
    const scanRoute = /^\/gw\/api\/scans(?:\/([1-9][0-9]{0,15})(\/cancel|\/findings|\/report|\/export)?)?$/.exec(path);
    if (scanRoute) {
      const id = scanRoute[1] ? Number(scanRoute[1]) : null;
      try {
        // Only where managed scans exist and for accounts the operator granted ARTEX to; everyone else gets the answer for a route that does not exist.
        if (!scans || !kindsFor(user).includes('artex')) return json(res, 404, { error: 'not found' });
        if (req.method !== 'GET') {
          const key = String(user.id);
          if (scanWriteLimiter.blocked(key)) {
            if (scanWriteLimiter.firstBlock(key)) audit.record('scan.rate_limited', { userId: user.id, ip: clientIp(req) });
            throw new ScanError('rate_limited', 'Too many changes in a short time. Wait a minute and try again.');
          }
          scanWriteLimiter.fail(key);
        }
        if (id === null && req.method === 'GET') return json(res, 200, scanView(user));
        if (id === null && req.method === 'POST') {
          let body;
          try { body = await readJson(req); } catch { throw new ScanError('bad_request', 'The request body must be a JSON object of up to 4 KB.'); }
          if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new ScanError('bad_request', 'The request body must be a JSON object.');
          const made = scans.submit(user, body, clientIp(req));
          return json(res, 201, { scan: made.id, ...scanView(user) });
        }
        if (id !== null && scanRoute[2] === '/report' && req.method === 'GET') {
          const got = store.reportOf(user.id, id); // by account and id together, like the findings
          if (got === null) throw new ScanError('not_found', 'No such scan.');
          return json(res, 200, got);
        }
        if (id !== null && (scanRoute[2] === '/findings' || scanRoute[2] === '/export') && req.method === 'GET') {
          // Findings are the account's own rows, found by account and id together: another account's scan answers exactly like one that does not exist.
          const found = store.findingsOf(user.id, id);
          if (found === null) throw new ScanError('not_found', 'No such scan.');
          if (scanRoute[2] === '/findings') {
            // Against the last scan of this domain that ran to its end, when this one is over too (a failed scan has nothing to compare).
            const one = store.scanOf(user.id, id);
            const before = one && (one.status === 'done' || one.status === 'stopped') ? store.previousScan(user.id, one) : null;
            if (!before) return json(res, 200, { findings: found, summary: tally(found), byClass: tallyClasses(found), compare: null });
            const diff = compareFindings(found, store.findingsOf(user.id, before.id) ?? []);
            return json(res, 200, {
              findings: found.map((f, i) => ({ ...f, change: diff.states[i] })), summary: tally(found), byClass: tallyClasses(found),
              compare: { previousId: before.id, previousAt: before.finishedAt, partial: one.status === 'stopped', counts: diff.counts, gone: diff.gone },
            });
          }
          const format = new URL(req.url, 'http://x').searchParams.get('format') ?? 'md';
          if (format !== 'md' && format !== 'json') throw new ScanError('bad_request', 'The format must be md or json.');
          const one = store.scanOf(user.id, id);
          // A download, never a page: the type is not HTML, the browser is told not to guess one, and the file name is fixed (the domain is not in it).
          return send(res, 200, format === 'json' ? exportJson(one, found, store.reportOf(user.id, id)) : exportMarkdown(one, found, store.reportOf(user.id, id)), {
            'content-type': format === 'json' ? 'application/json; charset=utf-8' : 'text/markdown; charset=utf-8',
            'content-disposition': `attachment; filename="scan-${id}.${format}"`,
            'x-content-type-options': 'nosniff',
          });
        }
        if (id !== null && !scanRoute[2] && req.method === 'GET') {
          const one = store.scanOf(user.id, id);
          if (!one) throw new ScanError('not_found', 'No such scan.');
          return json(res, 200, scanItem(one));
        }
        if (id !== null && scanRoute[2] === '/cancel' && req.method === 'POST') {
          await scans.cancel(user, id, clientIp(req));
          return json(res, 200, scanView(user));
        }
      } catch (e) {
        if (e instanceof ScanError) return json(res, SCAN_STATUS[e.code] ?? 400, { error: e.message, code: e.code });
        throw e;
      }
    }
    const sbRoute = /^\/gw\/api\/sandboxes(?:\/([1-9][0-9]{0,15})(\/activate|\/stop|\/restart)?)?$/.exec(path);
    if (sbRoute) {
      const id = sbRoute[1] ? Number(sbRoute[1]) : null;
      // A body that is not JSON, or JSON that is not an object (null, a list, a string), is the caller's mistake: 400, never a crash or a stack.
      const readObject = async () => {
        let body;
        try { body = await readJson(req); } catch { throw new SandboxError('bad_request', 'The request body must be a JSON object of up to 4 KB.'); }
        if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new SandboxError('bad_request', 'The request body must be a JSON object.');
        return body;
      };
      try {
        // Every change makes the runner start, stop or remove something. Reading the list is free; changes are limited per account, so a script that
        // creates, switches and deletes in a loop cannot keep the host busy. Humans do a handful a minute.
        if (req.method !== 'GET' && (cfg.sandboxWritesPerMinute ?? 30) > 0) {
          const key = String(user.id);
          if (sandboxWriteLimiter.blocked(key)) {
            if (sandboxWriteLimiter.firstBlock(key)) audit.record('sandbox.rate_limited', { userId: user.id, ip: clientIp(req) });
            throw new SandboxError('rate_limited', 'Too many changes in a short time. Wait a minute and try again.');
          }
          sandboxWriteLimiter.fail(key);
        }
        if (id === null && req.method === 'GET') return json(res, 200, await sandboxView(user));
        if (id === null && req.method === 'POST') {
          const body = await readObject();
          const max = cfg.maxSandboxesPerUser;
          if (max && store.sandboxesOf(user.id).length >= max) throw new SandboxError('limit', `You can have up to ${max} sandboxes. Delete one to make another.`);
          const kind = body.kind === undefined ? DEFAULT_KIND : body.kind; // only a missing kind means the default
          if (!isKind(kind, kinds) || !kindsFor(user).includes(kind)) throw new SandboxError('invalid_name', 'Unknown sandbox type.'); // same answer for a kind that is off and one that does not exist
          const made = store.createSandbox(user.id, { name: body.name, kind });
          audit.record('sandbox.created', { userId: user.id, sandboxId: made.id, kind: made.kind, ip: clientIp(req) });
          if (body.activate === true) store.setActiveSandbox(user.id, made.id);
          return json(res, 201, { sandbox: made.id, ...(await sandboxView(user)) });
        }
        if (id !== null && !sbRoute[2] && req.method === 'PATCH') {
          const body = await readObject();
          store.renameSandbox(user.id, id, body.name);
          audit.record('sandbox.renamed', { userId: user.id, sandboxId: id, ip: clientIp(req) }); // the name itself is the person's own words and stays out of the audit trail
          return json(res, 200, await sandboxView(user));
        }
        // Stop and restart one sandbox of the account's own, active or not. Another person's id answers as an id that does not exist.
        if (id !== null && (sbRoute[2] === '/stop' || sbRoute[2] === '/restart') && req.method === 'POST') {
          const own = store.sandbox(id);
          if (!own || own.userId !== user.id) throw new SandboxError('not_found', 'No such sandbox.');
          if (sbRoute[2] === '/stop') {
            await manager.stopAndHold(id); // stays stopped until the person starts it again or opens it
          } else {
            if (!(await manager.runner.info(id))?.running) throw new SandboxError('not_running', 'Only a running sandbox can be restarted.');
            await manager.restart(id);
          }
          return json(res, 200, await sandboxView(user));
        }
        if (id !== null && sbRoute[2] === '/activate' && req.method === 'POST') {
          store.setActiveSandbox(user.id, id);
          manager.touch(id);
          manager.releaseUserHold?.(id); // choosing it is coming back to it: a stop the user asked for earlier no longer applies
          audit.record('sandbox.activated', { userId: user.id, sandboxId: id });
          return json(res, 200, await sandboxView(user));
        }
        if (id !== null && !sbRoute[2] && req.method === 'DELETE') {
          const target = store.sandbox(id);
          if (!target || target.userId !== user.id) throw new SandboxError('not_found', 'No such sandbox.');
          if (store.sandboxesOf(user.id).length <= 1) throw new SandboxError('last_sandbox', 'A sandbox cannot be deleted while it is your only one.');
          // The container, network, volumes and token first, the row last: if the runner fails the sandbox stays listed and this can be repeated.
          await manager.destroy(id);
          store.deleteSandbox(user.id, id);
          audit.record('sandbox.deleted', { userId: user.id, sandboxId: id, ip: clientIp(req) });
          return json(res, 200, await sandboxView(user));
        }
      } catch (e) {
        if (e instanceof SandboxError) return json(res, SANDBOX_STATUS[e.code] ?? 400, { error: e.message, code: e.code });
        throw e;
      }
    }
    return json(res, 404, { error: 'not found' });
  }

  async function handle(req, res) {
    // The request target is whatever bytes the client sent. Parsed inside the guard: a target that is not a valid URL ("//[") used to
    // throw here, outside any try, and ended the whole process (docs/security-review.md, SEC-01). Once this succeeds, every later
    // `new URL(req.url, ...)` on the same string in the gateway succeeds too.
    let path;
    try {
      path = new URL(req.url, 'http://x').pathname;
    } catch {
      return send(res, 400, 'Bad request', { 'content-type': 'text/plain' });
    }
    try {
      if (path.startsWith('/gw/')) return await handleGw(req, res, path);

      const user = userOf(req);
      if (!user) {
        if ((req.headers.accept ?? '').includes('text/html')) {
          // Come back to this page after signing in (page navigations only; never from the workspace frame's own requests).
          const back = req.method === 'GET' && req.headers['sec-fetch-dest'] !== 'iframe' ? safeNext(req.url) : null;
          return send(res, 303, '', { location: back ? `/gw/login?next=${encodeURIComponent(back)}` : '/gw/login' });
        }
        return json(res, 401, { error: 'unauthenticated' });
      }
      // The workspace page is hidden (SANDBOX_UI off): a page navigation goes home before anything about the sandbox is touched.
      if (!cfg.sandboxUi && req.method === 'GET' && req.headers['sec-fetch-dest'] === 'document') return send(res, 303, '', { location: HOME });
      const sid = activeOf(user);
      manager.touch(sid);
      // Top-level browser navigations get the account shell; the harness itself loads in its iframe.
      if (req.method === 'GET' && req.headers['sec-fetch-dest'] === 'document') {
        const src = req.url.startsWith('//') ? '/' : req.url;
        manager.releaseUserHold?.(sid); // coming back to the app ends a stop the user asked for
        return send(res, 200, appShellPage({ email: user.email, src, workspaceName: cfg.workspaceName }));
      }
      const sb = await manager.ready(sid);
      if (!sb) {
        manager.ensure(sid).catch(() => {}); // failure is surfaced via /gw/api/status
        if ((req.headers.accept ?? '').includes('text/html')) {
          return send(res, 503, launchingPage(), { 'retry-after': '2' });
        }
        return json(res, 503, { error: 'sandbox starting' });
      }
      proxyHttp(req, res, sb, (e) => {
        log(`proxy error user=${user.id} sandbox=${sid}: ${e.message}`);
        manager.invalidate(sid);
      });
    } catch (e) {
      log(`request error: ${e.stack ?? e}`);
      if (!res.headersSent) send(res, 500, 'Internal error', { 'content-type': 'text/plain' });
      else res.destroy();
    }
  }

  async function handleUpgrade(req, socket, head) {
    const reject = (line) => socket.end(`HTTP/1.1 ${line}\r\nConnection: close\r\n\r\n`);
    // First, before any await: once a request is upgraded Node hands over the raw socket and removes its own error handling, so a client
    // that resets the connection while the sandbox is still starting (up to the start timeout plus the waiting room) would emit an
    // unhandled 'error' and end the process (SEC-03).
    socket.on('error', () => {});
    try {
      const user = userOf(req);
      if (!user) return reject('401 Unauthorized');
      if (!sameOrigin(req)) return reject('403 Forbidden');
      const sid = activeOf(user);
      const sb = await manager.ensure(sid);
      if (socket.destroyed) return; // the client left while the sandbox was starting
      proxyUpgrade(req, socket, head, sb, {
        onOpen: () => manager.wsOpen(sid),
        onClose: () => manager.wsClose(sid),
        onError: (e) => {
          log(`ws proxy error user=${user.id} sandbox=${sid}: ${e.message}`);
          manager.invalidate(sid);
        },
      });
    } catch (e) {
      log(`upgrade error: ${e.message}`);
      reject('502 Bad Gateway');
    }
  }

  const server = http.createServer(handle);
  server.mail = mail; // so index.js can wire the sandbox manager's "agent finished" signal to it
  server.on('upgrade', handleUpgrade);
  return server;
}
