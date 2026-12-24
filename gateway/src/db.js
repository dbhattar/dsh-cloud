import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomBytes } from 'node:crypto';
import { hashToken, newSessionToken } from './auth.js';
import { DomainError, MAX_DOMAINS_PER_USER, cleanDomain } from './domains.js';
import { CredentialError, MAX_PER_ACCOUNT, MAX_PER_DOMAIN } from './scan-credentials.js';

/**
 * Sandbox ids (docs/plan-multi-sandbox.md). A user's first sandbox has the SAME id as the user, so every container, volume and
 * network that exists today keeps its name and a rolled-back release still finds it. Every further sandbox gets an id from this
 * range up, from a counter that never hands out a number twice (a deleted sandbox's id is never reused, so a new sandbox can
 * never be given the volumes a deleted one left behind). The ranges only meet after a million accounts; sign-up then fails
 * loudly (the table's primary key) instead of two sandboxes sharing a name.
 */
export const FIRST_EXTRA_SANDBOX_ID = 1_000_000;
export const SANDBOX_NAME_MAX = 60;

const sandboxRow = (r, userId = Number(r.user_id)) => ({
  id: Number(r.id),
  userId,
  name: r.name,
  kind: r.kind,
  volKey: r.vol_key ?? '', // '' for an account that predates volume keys: its volumes keep the old names (SEC-09)
  createdAt: r.created_at,
  original: Number(r.id) === userId, // the sandbox every account started with, whose id is the user's id
});

/** Why a sandbox change was refused: `code` is one of invalid_name, name_taken, not_found, last_sandbox. */
export class SandboxError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/** The name as it will be stored (trimmed, inner whitespace collapsed), or null when it is empty, too long or holds control characters. */
export function cleanSandboxName(name) {
  if (typeof name !== 'string') return null;
  const n = name.replace(/\s+/g, ' ').trim();
  return n.length >= 1 && n.length <= SANDBOX_NAME_MAX && !/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(n) ? n : null;
}

/** Why a scan request was refused: `code` is one of bad_request, invalid, not_found, not_verified, busy, daily_limit, queue_full, rate_limited. */
export class ScanError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}
/** Scan states: a scan is active until it reaches one of the last three. */
export const SCAN_ACTIVE = Object.freeze(['queued', 'starting', 'running', 'collecting']);
export const SCAN_FINAL = Object.freeze(['done', 'stopped', 'failed']);
const scanOptions = (text) => { try { const o = text ? JSON.parse(text) : null; return o !== null && typeof o === 'object' && !Array.isArray(o) ? o : null; } catch { return null; } };
const scanRow = (r) => ({
  options: scanOptions(r.options),
  notify: Number(r.notify ?? 0) === 1,
  workUsed: r.work_used === null || r.work_used === undefined ? null : Number(r.work_used),
  id: Number(r.id),
  userId: Number(r.user_id),
  domain: r.domain,
  profile: r.profile,
  timeoutSeconds: Number(r.timeout_seconds),
  status: r.status,
  reason: r.reason ?? null,
  counts: r.counts ? JSON.parse(r.counts) : null,
  createdAt: Number(r.created_at),
  startedAt: r.started_at === null ? null : Number(r.started_at),
  finishedAt: r.finished_at === null ? null : Number(r.finished_at),
});
const domainRow = (r) => ({
  id: Number(r.id),
  userId: Number(r.user_id),
  domain: r.domain,
  status: r.status, // pending, verified or failed
  token: r.challenge_token,
  createdAt: r.created_at,
  verifiedAt: r.verified_at ?? null,
  lastCheckedAt: r.last_checked_at ?? null,
});

const accountRow = (r) => ({ id: Number(r.id), email: r.email, createdAt: r.created_at, isAdmin: r.is_admin === 1, suspendedAt: r.suspended_at ?? null, lastActive: r.last_active ?? null });

export class Store {
  constructor(file) {
    if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        email TEXT NOT NULL UNIQUE,
        pw_hash TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sessions (
        token_hash TEXT PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id),
        expires_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS feedback (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL REFERENCES users(id),
        kind TEXT NOT NULL,
        message TEXT NOT NULL,
        context TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS audit (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        event TEXT NOT NULL,
        user_id INTEGER,
        ip TEXT,
        detail TEXT NOT NULL DEFAULT '{}'
      );
      CREATE INDEX IF NOT EXISTS audit_ts ON audit (ts);
      CREATE INDEX IF NOT EXISTS audit_user ON audit (user_id, ts);
      CREATE TABLE IF NOT EXISTS policy_overrides (
        key TEXT PRIMARY KEY,
        value INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        updated_by INTEGER
      );
      CREATE TABLE IF NOT EXISTS reset_tokens (
        token_hash TEXT PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id),
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        used_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS waitlist (
        email TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL,
        confirmed_at INTEGER,
        invited_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS sandboxes (
        id INTEGER PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id),
        name TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'dsh',
        vol_key TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS sandboxes_user ON sandboxes (user_id);
      CREATE TABLE IF NOT EXISTS sandbox_seq (
        id INTEGER PRIMARY KEY AUTOINCREMENT
      );
      CREATE TABLE IF NOT EXISTS invites (
        code_hash TEXT PRIMARY KEY,
        note TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        expires_at INTEGER,
        used_by INTEGER REFERENCES users(id),
        used_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS verified_domains (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL REFERENCES users(id),
        domain TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        challenge_token TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        verified_at INTEGER,
        last_checked_at INTEGER,
        UNIQUE (user_id, domain)
      );
      CREATE INDEX IF NOT EXISTS verified_domains_user ON verified_domains (user_id);
      CREATE TABLE IF NOT EXISTS scan_credentials (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL REFERENCES users(id),
        domain_id INTEGER NOT NULL REFERENCES verified_domains(id),
        label TEXT NOT NULL,
        username TEXT NOT NULL,
        secret TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE (domain_id, label)
      );
      CREATE INDEX IF NOT EXISTS scan_credentials_user ON scan_credentials (user_id);
      CREATE TABLE IF NOT EXISTS scans (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL REFERENCES users(id),
        domain TEXT NOT NULL,
        profile TEXT NOT NULL,
        timeout_seconds INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'queued',
        reason TEXT,
        counts TEXT,
        created_at INTEGER NOT NULL,
        started_at INTEGER,
        finished_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS scans_user ON scans (user_id, id);
      CREATE INDEX IF NOT EXISTS scans_status ON scans (status);
      CREATE TABLE IF NOT EXISTS scan_findings (
        scan_id INTEGER NOT NULL REFERENCES scans(id),
        position INTEGER NOT NULL,
        finding TEXT NOT NULL,
        PRIMARY KEY (scan_id, position)
      );
      CREATE TABLE IF NOT EXISTS scan_reports (
        scan_id INTEGER PRIMARY KEY REFERENCES scans(id),
        report TEXT,
        activity TEXT
      );
    `);
    // Columns added after the first release: add them to databases that predate them.
    const columns = this.db.prepare('PRAGMA table_info(users)').all().map((c) => c.name);
    if (!columns.includes('welcomed_at')) this.db.exec('ALTER TABLE users ADD COLUMN welcomed_at INTEGER');
    if (!columns.includes('is_admin')) this.db.exec('ALTER TABLE users ADD COLUMN is_admin INTEGER NOT NULL DEFAULT 0');
    const inviteColumns = this.db.prepare('PRAGMA table_info(invites)').all().map((c) => c.name);
    if (!inviteColumns.includes('revoked_at')) this.db.exec('ALTER TABLE invites ADD COLUMN revoked_at INTEGER');
    if (!inviteColumns.includes('created_by')) this.db.exec('ALTER TABLE invites ADD COLUMN created_by INTEGER');
    const feedbackColumns = this.db.prepare('PRAGMA table_info(feedback)').all().map((c) => c.name);
    if (!feedbackColumns.includes('read_at')) this.db.exec('ALTER TABLE feedback ADD COLUMN read_at INTEGER');
    const scanColumns = this.db.prepare('PRAGMA table_info(scans)').all().map((c) => c.name);
    if (!scanColumns.includes('options')) this.db.exec('ALTER TABLE scans ADD COLUMN options TEXT'); // the person\'s choices, validated JSON (gateway/src/scan-options.js)
    if (!scanColumns.includes('work_used')) this.db.exec('ALTER TABLE scans ADD COLUMN work_used REAL'); // the share of its model budget the scan had used when it ended
    if (!scanColumns.includes('notify')) this.db.exec('ALTER TABLE scans ADD COLUMN notify INTEGER NOT NULL DEFAULT 0');
    if (!columns.includes('suspended_at')) this.db.exec('ALTER TABLE users ADD COLUMN suspended_at INTEGER');
    if (!columns.includes('vol_key')) this.db.exec('ALTER TABLE users ADD COLUMN vol_key TEXT'); // NULL: an account that predates volume keys keeps the old volume names
    if (!columns.includes('mail_notices')) this.db.exec('ALTER TABLE users ADD COLUMN mail_notices INTEGER NOT NULL DEFAULT 1');
    if (!columns.includes('kinds')) this.db.exec("ALTER TABLE users ADD COLUMN kinds TEXT NOT NULL DEFAULT ''"); // comma-separated kinds besides the harness this account may create (Q7); empty: none
    if (!columns.includes('active_sandbox_id')) this.db.exec('ALTER TABLE users ADD COLUMN active_sandbox_id INTEGER'); // NULL: the account's oldest sandbox
    // Every account that has NO sandbox row gets its original one: same id as the user, same volume key (or none), so nothing is renamed.
    // Safe to run at every start; it also covers accounts created by a release that predates sandboxes (after a rollback and a new deploy).
    // Only accounts with none: one whose original sandbox was deleted (it may be deleted once they have another) must not get it back.
    this.db.exec("INSERT OR IGNORE INTO sandboxes (id, user_id, name, kind, vol_key, created_at) SELECT id, id, 'Workspace', 'dsh', vol_key, created_at FROM users WHERE NOT EXISTS (SELECT 1 FROM sandboxes s WHERE s.user_id = users.id)");
  }
  addAudit({ ts = Date.now(), event, userId = null, ip = null, detail = {} }) {
    this.db.prepare('INSERT INTO audit (ts, event, user_id, ip, detail) VALUES (?, ?, ?, ?, ?)').run(ts, event, userId, ip, JSON.stringify(detail));
  }
  /** Newest first. `event` matches exactly, or as a prefix when it ends in "." or "*" ("sandbox." / "login*"). */
  queryAudit({ userId, event, since, limit = 100, beforeId, maxLimit = 1000 } = {}) {
    const where = [];
    const args = [];
    if (beforeId !== undefined) (where.push('id < ?'), args.push(beforeId));
    if (userId !== undefined) (where.push('user_id = ?'), args.push(userId));
    if (event) {
      const prefix = /[.*]$/.test(event);
      where.push(prefix ? 'event LIKE ?' : 'event = ?');
      args.push(prefix ? `${event.replace(/\*$/, '')}%` : event);
    }
    if (since) (where.push('ts >= ?'), args.push(since));
    const rows = this.db
      .prepare(`SELECT id, ts, event, user_id, ip, detail FROM audit ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`)
      .all(...args, Math.min(maxLimit, Math.max(1, limit)));
    return rows.map((r) => ({ id: Number(r.id), ts: r.ts, event: r.event, userId: r.user_id, ip: r.ip, detail: JSON.parse(r.detail) }));
  }
  // ---- aggregates for the admin overview (counts only; nothing here reads content) ----
  /** { total, admins, newSince(ts) }: accounts and how many were created since each given time. */
  userCounts(since = []) {
    const one = (sql, ...a) => Number(this.db.prepare(sql).get(...a).n);
    return { total: one('SELECT COUNT(*) AS n FROM users'), admins: one('SELECT COUNT(*) AS n FROM users WHERE is_admin = 1'), created: since.map((t) => one('SELECT COUNT(*) AS n FROM users WHERE created_at >= ?', t)) };
  }
  /** Email by user id, for naming users in the overview tables. */
  emailsById() {
    return new Map(this.db.prepare('SELECT id, email FROM users').all().map((u) => [Number(u.id), u.email]));
  }
  /** Distinct users with a sign-in, sign-up or sandbox start since `since`: who was active. */
  activeUsers(since) {
    return Number(this.db.prepare("SELECT COUNT(DISTINCT user_id) AS n FROM audit WHERE ts >= ? AND user_id IS NOT NULL AND event IN ('login.ok', 'signup.ok', 'sandbox.start')").get(since).n);
  }
  /** Audit rows since `since` counted by event and, where there is one, the reason or "by" in the detail. */
  auditCounts(since) {
    return this.db
      .prepare("SELECT event, COALESCE(json_extract(detail, '$.reason'), json_extract(detail, '$.by')) AS why, COUNT(*) AS n FROM audit WHERE ts >= ? GROUP BY event, why")
      .all(since)
      .map((r) => ({ event: r.event, why: r.why ?? null, n: Number(r.n) }));
  }
  /** Milliseconds to ready of the sandbox starts since `since` (newest first, at most `limit`), with whether the start resumed a stopped one. */
  startTimes(since, limit = 5000) {
    return this.db
      .prepare("SELECT json_extract(detail, '$.ms') AS ms, json_extract(detail, '$.resumed') AS resumed FROM audit WHERE event = 'sandbox.start' AND ts >= ? ORDER BY id DESC LIMIT ?")
      .all(since, limit)
      .filter((r) => Number.isFinite(r.ms))
      .map((r) => ({ ms: Number(r.ms), resumed: r.resumed === 1 || r.resumed === true }));
  }
  purgeAudit(before) {
    this.db.prepare('DELETE FROM audit WHERE ts < ?').run(before);
  }
  /** When the user dismissed the welcome screen (ms), or null if they have not. */
  welcomedAt(userId) {
    return this.db.prepare('SELECT welcomed_at FROM users WHERE id = ?').get(userId)?.welcomed_at ?? null;
  }
  /** Record that the user has seen the welcome screen; the first time wins. */
  markWelcomed(userId, now = Date.now()) {
    this.db.prepare('UPDATE users SET welcomed_at = ? WHERE id = ? AND welcomed_at IS NULL').run(now, userId);
  }
  /** New single-use invite code (stored hashed; the plaintext is returned once). */
  createInvite({ note = '', ttlDays = 0, createdBy = null } = {}, now = Date.now()) {
    const code = `inv_${randomBytes(12).toString('base64url')}`;
    this.db
      .prepare('INSERT INTO invites (code_hash, note, created_at, expires_at, created_by) VALUES (?, ?, ?, ?, ?)')
      .run(hashToken(code), note, now, ttlDays > 0 ? now + ttlDays * 86400000 : null, createdBy);
    return code;
  }
  /** 'valid', 'used', 'revoked', 'expired' or 'unknown' (never seen, or empty). Only the hash of a code is stored. */
  inviteStatus(code, now = Date.now()) {
    if (typeof code !== 'string' || !code.trim()) return 'unknown';
    const r = this.db.prepare('SELECT used_by, expires_at, revoked_at FROM invites WHERE code_hash = ?').get(hashToken(code.trim()));
    if (!r) return 'unknown';
    if (r.used_by !== null) return 'used';
    if (r.revoked_at !== null) return 'revoked';
    if (r.expires_at !== null && r.expires_at <= now) return 'expired';
    return 'valid';
  }
  /** True if the code exists, is unused and has not expired. */
  inviteValid(code, now = Date.now()) {
    if (typeof code !== 'string' || !code) return false;
    const r = this.db.prepare('SELECT used_by, expires_at, revoked_at FROM invites WHERE code_hash = ?').get(hashToken(code.trim()));
    return Boolean(r) && r.used_by === null && r.revoked_at === null && (r.expires_at === null || r.expires_at > now);
  }
  /**
   * Create the user and spend the invite in one transaction, so a code works for exactly one account even
   * when two sign-ups race. Returns the new user id, or null if the code is not (or no longer) valid.
   */
  createUserWithInvite(email, pwHash, code, now = Date.now()) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (!this.inviteValid(code, now)) {
        this.db.exec('ROLLBACK');
        return null;
      }
      const id = this.createUser(email, pwHash);
      this.db.prepare('UPDATE invites SET used_by = ?, used_at = ? WHERE code_hash = ?').run(id, now, hashToken(code.trim()));
      this.db.exec('COMMIT');
      return id;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }
  /**
   * Every invite, oldest first, without the codes (only hashes are stored). `id` is the first 12 characters of the stored hash: it
   * names the invite for revoking and reveals nothing about the code. `status` is valid, used, revoked or expired.
   */
  listInvites(now = Date.now()) {
    return this.db
      .prepare(
        `SELECT i.code_hash, i.note, i.created_at, i.expires_at, i.used_by, i.used_at, i.revoked_at, i.created_by, u.email AS used_by_email
         FROM invites i LEFT JOIN users u ON u.id = i.used_by ORDER BY i.created_at, i.rowid`,
      )
      .all()
      .map((r) => ({
        id: r.code_hash.slice(0, 12),
        note: r.note,
        createdAt: r.created_at,
        expiresAt: r.expires_at,
        usedBy: r.used_by,
        usedByEmail: r.used_by_email ?? null,
        usedAt: r.used_at,
        revokedAt: r.revoked_at,
        createdBy: r.created_by,
        status: r.used_by !== null ? 'used' : r.revoked_at !== null ? 'revoked' : r.expires_at !== null && r.expires_at <= now ? 'expired' : 'valid',
      }));
  }
  /** Revoke an unused invite by its id. Returns 'revoked', 'used', 'already', or null when there is no such invite. */
  revokeInvite(ref, now = Date.now()) {
    if (!/^[0-9a-f]{12}$/.test(ref ?? '')) return null;
    const rows = this.db.prepare("SELECT code_hash, used_by, revoked_at FROM invites WHERE code_hash LIKE ? || '%'").all(ref);
    if (rows.length !== 1) return null;
    const r = rows[0];
    if (r.used_by !== null) return 'used';
    if (r.revoked_at !== null) return 'already';
    this.db.prepare('UPDATE invites SET revoked_at = ? WHERE code_hash = ?').run(now, r.code_hash);
    return 'revoked';
  }
  createUser(email, pwHash) {
    // The volume key makes this account's volume names unique even if user ids are ever reused (SEC-09). Random, made once, never shown.
    // The account and its original sandbox are made together: either both exist or neither.
    const now = Date.now();
    const key = randomBytes(8).toString('hex');
    this.db.exec('SAVEPOINT create_user');
    try {
      const r = this.db.prepare('INSERT INTO users (email, pw_hash, created_at, vol_key) VALUES (?, ?, ?, ?)').run(email, pwHash, now, key);
      const id = Number(r.lastInsertRowid);
      this.db.prepare("INSERT INTO sandboxes (id, user_id, name, kind, vol_key, created_at) VALUES (?, ?, 'Workspace', 'dsh', ?, ?)").run(id, id, key, now);
      this.db.exec('RELEASE create_user');
      return id;
    } catch (e) {
      this.db.exec('ROLLBACK TO create_user');
      this.db.exec('RELEASE create_user');
      throw e;
    }
  }
  /** The account's volume key, or '' for one that predates keys (its volumes keep the old names). */
  volumeKey(userId) {
    return this.db.prepare('SELECT vol_key FROM users WHERE id = ?').get(userId)?.vol_key ?? '';
  }

  // ---- sandboxes: several per account (docs/plan-multi-sandbox.md). The runner, the proxy and the volumes name a sandbox by its id. ----

  /** One account's sandboxes, oldest first. */
  sandboxesOf(userId) {
    return this.db.prepare('SELECT * FROM sandboxes WHERE user_id = ? ORDER BY created_at, id').all(userId).map((r) => sandboxRow(r));
  }
  /** One sandbox by id, or null. */
  sandbox(id) {
    const r = this.db.prepare('SELECT * FROM sandboxes WHERE id = ?').get(id);
    return r ? sandboxRow(r) : null;
  }
  /** The account that owns a sandbox, or null. */
  ownerOfSandbox(id) {
    const r = this.db.prepare('SELECT user_id FROM sandboxes WHERE id = ?').get(id);
    return r ? Number(r.user_id) : null;
  }
  /** The volume key of a sandbox ('' for an original one that predates keys; null when there is no such sandbox). */
  volumeKeyOfSandbox(id) {
    return this.sandbox(id)?.volKey ?? null;
  }
  /** The kind of a sandbox ('dsh' unless it was created as another kind; null when there is no such sandbox). */
  kindOfSandbox(id) {
    return this.sandbox(id)?.kind ?? null;
  }
  /** Name check shared by create and rename: a clean name, free among this account's other sandboxes (compared without case). */
  #checkName(userId, name, exceptId = null) {
    const clean = cleanSandboxName(name);
    if (clean === null) throw new SandboxError('invalid_name', `A sandbox name is 1 to ${SANDBOX_NAME_MAX} characters, without control characters.`);
    const taken = this.sandboxesOf(userId).some((s) => s.id !== exceptId && s.name.toLowerCase() === clean.toLowerCase());
    if (taken) throw new SandboxError('name_taken', 'You already have a sandbox with that name.');
    return clean;
  }
  /** A further sandbox for the account. Its id and volume key are new (never a deleted sandbox's), so it starts empty. */
  createSandbox(userId, { name, kind = 'dsh' }, now = Date.now()) {
    if (!this.userById(userId)) throw new SandboxError('not_found', 'No such account.');
    const clean = this.#checkName(userId, name);
    const n = Number(this.db.prepare('INSERT INTO sandbox_seq DEFAULT VALUES').run().lastInsertRowid);
    this.db.exec('DELETE FROM sandbox_seq'); // the counter's high-water mark stays (AUTOINCREMENT), so a number is never given out twice
    const id = FIRST_EXTRA_SANDBOX_ID + n;
    this.db.prepare('INSERT INTO sandboxes (id, user_id, name, kind, vol_key, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(id, userId, clean, kind, randomBytes(8).toString('hex'), now);
    return this.sandbox(id);
  }
  renameSandbox(userId, id, name) {
    const s = this.sandbox(id);
    if (!s || s.userId !== userId) throw new SandboxError('not_found', 'No such sandbox.');
    const clean = this.#checkName(userId, name, id);
    this.db.prepare('UPDATE sandboxes SET name = ? WHERE id = ?').run(clean, id);
    return this.sandbox(id);
  }
  /**
   * Forget a sandbox (the caller removes its container, volumes, network and token first). The account's last sandbox cannot be
   * deleted. If it was the active one, the oldest remaining one becomes active. Returns the sandbox that is active afterwards.
   */
  deleteSandbox(userId, id) {
    const s = this.sandbox(id);
    if (!s || s.userId !== userId) throw new SandboxError('not_found', 'No such sandbox.');
    if (this.sandboxesOf(userId).length <= 1) throw new SandboxError('last_sandbox', 'A sandbox cannot be deleted while it is your only one.');
    const wasActive = this.activeSandboxId(userId) === id;
    this.db.prepare('DELETE FROM sandboxes WHERE id = ?').run(id);
    if (wasActive) this.db.prepare('UPDATE users SET active_sandbox_id = NULL WHERE id = ?').run(userId);
    return this.activeSandboxId(userId);
  }
  /** The sandbox this account's browser is routed to: the one it chose, else the oldest it has. null only if it has none. */
  activeSandboxId(userId) {
    const chosen = this.db.prepare('SELECT active_sandbox_id AS a FROM users WHERE id = ?').get(userId)?.a;
    if (chosen !== null && chosen !== undefined && this.ownerOfSandbox(Number(chosen)) === userId) return Number(chosen);
    return this.sandboxesOf(userId)[0]?.id ?? null;
  }
  /** Route the account's browser to one of its own sandboxes. */
  setActiveSandbox(userId, id) {
    if (this.ownerOfSandbox(id) !== userId) throw new SandboxError('not_found', 'No such sandbox.');
    this.db.prepare('UPDATE users SET active_sandbox_id = ? WHERE id = ?').run(id, userId);
    return id;
  }
  userByEmail(email) {
    return this.db.prepare('SELECT * FROM users WHERE email = ?').get(email);
  }

  // ---- domains an account has declared and may prove it controls (docs/design-verified-domains.md) ----

  /** One account's domains, oldest first. */
  domainsOf(userId) {
    return this.db.prepare('SELECT * FROM verified_domains WHERE user_id = ? ORDER BY created_at, id').all(userId).map(domainRow);
  }
  /** The account's verified domains only, sorted: what its sandbox's egress scope may add. */
  verifiedDomainsOf(userId) {
    return this.db.prepare("SELECT domain FROM verified_domains WHERE user_id = ? AND status = 'verified' ORDER BY domain").all(userId).map((r) => r.domain);
  }
  /** One of the account's own domains, or null: another account's id is the same answer as an id that does not exist. */
  domainOf(userId, id) {
    const r = this.db.prepare('SELECT * FROM verified_domains WHERE id = ? AND user_id = ?').get(id, userId);
    return r ? domainRow(r) : null;
  }
  /** Declare a domain: pending, with a new random token to publish in DNS. */
  declareDomain(userId, domain, now = Date.now()) {
    const clean = cleanDomain(domain);
    if (clean === null) throw new DomainError('invalid_domain', 'Enter a plain domain name such as app.example.org (no scheme, port, path or wildcard).');
    if (this.domainsOf(userId).length >= MAX_DOMAINS_PER_USER) throw new DomainError('limit', `You can hold up to ${MAX_DOMAINS_PER_USER} domains. Remove one to add another.`);
    try {
      const r = this.db.prepare('INSERT INTO verified_domains (user_id, domain, challenge_token, created_at) VALUES (?, ?, ?, ?)').run(userId, clean, randomBytes(16).toString('hex'), now);
      return this.domainOf(userId, Number(r.lastInsertRowid));
    } catch (e) {
      if (/UNIQUE/i.test(String(e?.message))) throw new DomainError('duplicate', 'You have already added that domain.');
      throw e;
    }
  }
  /** Record the result of a check ('verified' or 'failed'). A domain that is verified stays so unless it is removed. */
  markDomainChecked(userId, id, ok, now = Date.now()) {
    const d = this.domainOf(userId, id);
    if (!d) throw new DomainError('not_found', 'No such domain.');
    if (d.status === 'verified') return d;
    this.db.prepare('UPDATE verified_domains SET status = ?, verified_at = ?, last_checked_at = ? WHERE id = ?').run(ok ? 'verified' : 'failed', ok ? now : null, now, id);
    return this.domainOf(userId, id);
  }
  /** Remove a domain (verified or not): it stops being allowed from the next time the account's scope is computed. */
  removeDomain(userId, id) {
    this.db.prepare('DELETE FROM scan_credentials WHERE domain_id = ? AND user_id = ?').run(id, userId); // a login is useless without its domain
    if (this.db.prepare('DELETE FROM verified_domains WHERE id = ? AND user_id = ?').run(id, userId).changes === 0) throw new DomainError('not_found', 'No such domain.');
  }
  // ---- test accounts for authenticated scans (gateway/src/scan-credentials.js): the secret is stored sealed and is never listed ----

  /** The account's test accounts for one of its domains, oldest first. No secret, sealed or not, is returned. */
  credentialsOf(userId, domainId) {
    return this.db.prepare('SELECT id, domain_id, label, username, created_at, updated_at FROM scan_credentials WHERE user_id = ? AND domain_id = ? ORDER BY created_at, id').all(userId, domainId)
      .map((r) => ({ id: r.id, domainId: r.domain_id, label: r.label, username: r.username, createdAt: r.created_at, updatedAt: r.updated_at }));
  }
  /** The sealed secret of one of the account's own test accounts, or null. Only the code that hands it to the scanner may ask. */
  sealedCredential(userId, id) {
    return this.db.prepare('SELECT domain_id, username, secret FROM scan_credentials WHERE id = ? AND user_id = ?').get(id, userId) ?? null;
  }
  addCredential(userId, domainId, { label, username, sealed }, now = Date.now()) {
    const d = this.domainOf(userId, domainId);
    if (!d || d.status !== 'verified') throw new CredentialError('not_found', 'No such domain.');
    if (this.credentialsOf(userId, domainId).length >= MAX_PER_DOMAIN) throw new CredentialError('limit', `A domain can hold up to ${MAX_PER_DOMAIN} test accounts.`);
    if (this.db.prepare('SELECT COUNT(*) AS n FROM scan_credentials WHERE user_id = ?').get(userId).n >= MAX_PER_ACCOUNT) throw new CredentialError('limit', `You can hold up to ${MAX_PER_ACCOUNT} test accounts.`);
    try {
      const r = this.db.prepare('INSERT INTO scan_credentials (user_id, domain_id, label, username, secret, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(userId, domainId, label, username, sealed, now, now);
      return Number(r.lastInsertRowid);
    } catch (e) {
      if (/UNIQUE/.test(String(e?.message))) throw new CredentialError('invalid', 'This domain already has a test account with that name.');
      throw e;
    }
  }
  /** Replace the username and secret of one of the account's own test accounts. */
  replaceCredential(userId, id, { username, sealed }, now = Date.now()) {
    if (this.db.prepare('UPDATE scan_credentials SET username = ?, secret = ?, updated_at = ? WHERE id = ? AND user_id = ?').run(username, sealed, now, id, userId).changes === 0) throw new CredentialError('not_found', 'No such test account.');
  }
  removeCredential(userId, id) {
    if (this.db.prepare('DELETE FROM scan_credentials WHERE id = ? AND user_id = ?').run(id, userId).changes === 0) throw new CredentialError('not_found', 'No such test account.');
  }
  // ---- scans: managed security scans of an account's verified domains (docs/design-scan-service.md) ----

  /** Queue a scan. `domain` is the host as verified when the scan is made; the row keeps its own copy. */
  createScan(userId, { domain, profile, timeoutSeconds, options = null, notify = false }, now = Date.now()) {
    const r = this.db.prepare('INSERT INTO scans (user_id, domain, profile, timeout_seconds, created_at, options, notify) VALUES (?, ?, ?, ?, ?, ?, ?)').run(userId, domain, profile, timeoutSeconds, now, options ? JSON.stringify(options) : null, notify ? 1 : 0);
    return this.scanById(Number(r.lastInsertRowid));
  }
  scanById(id) {
    const r = this.db.prepare('SELECT * FROM scans WHERE id = ?').get(id);
    return r ? scanRow(r) : null;
  }
  /** One of the account's own scans, or null: another account's id is the same answer as an id that does not exist. */
  scanOf(userId, id) {
    const r = this.db.prepare('SELECT * FROM scans WHERE id = ? AND user_id = ?').get(id, userId);
    return r ? scanRow(r) : null;
  }
  /** The latest earlier scan of the same domain that ran to its end (status done), or null. Another account's scans are never looked at. */
  previousScan(userId, scan) {
    const r = this.db.prepare("SELECT * FROM scans WHERE user_id = ? AND domain = ? AND status = 'done' AND id < ? ORDER BY id DESC LIMIT 1").get(userId, scan.domain, scan.id);
    return r ? scanRow(r) : null;
  }
  /** The account's scans, newest first. */
  scansOf(userId, limit = 50) {
    return this.db.prepare('SELECT * FROM scans WHERE user_id = ? ORDER BY id DESC LIMIT ?').all(userId, limit).map(scanRow);
  }
  /** Scans in any of these states, oldest first (the queue is served in this order). */
  scansIn(statuses) {
    const marks = statuses.map(() => '?').join(',');
    return this.db.prepare(`SELECT * FROM scans WHERE status IN (${marks}) ORDER BY id`).all(...statuses).map(scanRow);
  }
  activeScanCount(userId) {
    const marks = SCAN_ACTIVE.map(() => '?').join(',');
    return Number(this.db.prepare(`SELECT COUNT(*) AS n FROM scans WHERE user_id = ? AND status IN (${marks})`).get(userId, ...SCAN_ACTIVE).n);
  }
  scansCreatedSince(userId, since) {
    return Number(this.db.prepare('SELECT COUNT(*) AS n FROM scans WHERE user_id = ? AND created_at >= ?').get(userId, since).n);
  }
  /** Replace a scan's findings with this (already sanitised) list. One transaction, so a reader never sees half a list. */
  saveFindings(scanId, findings) {
    this.db.exec('BEGIN');
    try {
      this.db.prepare('DELETE FROM scan_findings WHERE scan_id = ?').run(scanId);
      const ins = this.db.prepare('INSERT INTO scan_findings (scan_id, position, finding) VALUES (?, ?, ?)');
      findings.forEach((f, i) => ins.run(scanId, i, JSON.stringify(f)));
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }
  /** Keep the scanner's report (sanitised plain text or null) and activity ({ toolCalls, wallSeconds } or null) for a scan; a second call replaces the first. */
  saveReport(scanId, report, activity) {
    this.db.prepare('INSERT OR REPLACE INTO scan_reports (scan_id, report, activity) VALUES (?, ?, ?)').run(scanId, report, activity ? JSON.stringify(activity) : null);
  }
  /** { report, activity } of one of this account's scans (both null for a scan that has none, e.g. one made before reports were kept), or null when the account has no such scan. */
  reportOf(userId, scanId) {
    if (!this.scanOf(userId, scanId)) return null;
    const r = this.db.prepare('SELECT report, activity FROM scan_reports WHERE scan_id = ?').get(scanId);
    return { report: r?.report ?? null, activity: r?.activity ? JSON.parse(r.activity) : null };
  }
  /** The findings of one of this account's scans, in stored order, or null when the account has no such scan (another account's id answers the same). */
  findingsOf(userId, scanId) {
    if (!this.scanOf(userId, scanId)) return null;
    return this.db.prepare('SELECT finding FROM scan_findings WHERE scan_id = ? ORDER BY position').all(scanId).map((r) => JSON.parse(r.finding));
  }
  /**
   * Move a scan from one of the `from` states to `to`, only if it is still in one of them (so two things advancing the same scan cannot both win).
   * `patch` may set reason, counts, startedAt and finishedAt. Returns the new row, or null when the scan was no longer in a `from` state.
   */
  moveScan(id, from, to, patch = {}) {
    const marks = from.map(() => '?').join(',');
    const sets = ['status = ?'];
    const args = [to];
    for (const [key, col, f] of [['reason', 'reason', (v) => v], ['counts', 'counts', (v) => (v === null ? null : JSON.stringify(v))], ['startedAt', 'started_at', (v) => v], ['finishedAt', 'finished_at', (v) => v], ['workUsed', 'work_used', (v) => v]]) {
      if (Object.hasOwn(patch, key)) { sets.push(`${col} = ?`); args.push(f(patch[key])); }
    }
    const r = this.db.prepare(`UPDATE scans SET ${sets.join(', ')} WHERE id = ? AND status IN (${marks})`).run(...args, id, ...from);
    return r.changes === 1 ? this.scanById(id) : null;
  }
  createSession(userId, ttlSeconds) {
    const token = newSessionToken();
    this.db
      .prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)')
      .run(hashToken(token), userId, Date.now() + ttlSeconds * 1000);
    return token;
  }
  userBySession(token) {
    if (!token) return null;
    const row = this.db
      .prepare(
        `SELECT u.id, u.email, u.is_admin, u.suspended_at, s.expires_at FROM sessions s JOIN users u ON u.id = s.user_id
         WHERE s.token_hash = ?`,
      )
      .get(hashToken(token));
    if (!row) return null;
    if (row.suspended_at !== null) return null; // a suspended account has no working session, even one that somehow survived
    if (row.expires_at < Date.now()) {
      this.deleteSession(token);
      return null;
    }
    return { id: row.id, email: row.email, isAdmin: row.is_admin === 1 };
  }
  /**
   * Grant or take away the admin role. Only the command line calls this (scripts/make-admin.sh): no request can, so taking over
   * a normal account never leads to admin. Returns the user, or null if there is no such account.
   */
  setAdmin(email, isAdmin) {
    const user = this.userByEmail(email);
    if (!user) return null;
    this.db.prepare('UPDATE users SET is_admin = ? WHERE id = ?').run(isAdmin ? 1 : 0, user.id);
    return { id: user.id, email: user.email, isAdmin: Boolean(isAdmin), changed: (user.is_admin === 1) !== Boolean(isAdmin) };
  }
  /** The kinds besides the harness's own that this account may create (the operator grants them; none by default). */
  allowedKinds(userId) {
    const row = this.db.prepare('SELECT kinds FROM users WHERE id = ?').get(userId);
    return (row?.kinds ?? '').split(',').filter(Boolean);
  }
  /** Allow or stop allowing one kind for the account with this email; only the command line calls it (scripts/kinds.sh). Null when there is no such account. */
  setKindAccess(email, kind, on) {
    const user = this.userByEmail(email);
    if (!user) return null;
    const had = this.allowedKinds(user.id);
    const next = on ? [...new Set([...had, kind])] : had.filter((k) => k !== kind);
    this.db.prepare('UPDATE users SET kinds = ? WHERE id = ?').run(next.sort().join(','), user.id);
    return { id: user.id, email: user.email, kinds: next, changed: had.includes(kind) !== Boolean(on) };
  }
  listAdmins() {
    return this.db.prepare('SELECT id, email FROM users WHERE is_admin = 1 ORDER BY id').all();
  }
  // ---- admin-editable settings (policy.js) ----
  policyOverrides() {
    return this.db.prepare('SELECT key, value, updated_at, updated_by FROM policy_overrides').all().map((r) => ({ key: r.key, value: Number(r.value), updatedAt: r.updated_at, updatedBy: r.updated_by ?? null }));
  }
  setPolicy(key, value, by = null, now = Date.now()) {
    this.db.prepare('INSERT INTO policy_overrides (key, value, updated_at, updated_by) VALUES (?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by').run(key, value, now, by);
  }
  deletePolicy(key) {
    this.db.prepare('DELETE FROM policy_overrides WHERE key = ?').run(key);
  }

  // ---- accounts, for the admin pages ----
  /**
   * Accounts with when they were last active (sign-in or workspace start), newest sign-up first. `q` matches part of the email
   * (case-insensitive); `limit` is at most 200. Returns { rows, total } where total counts every match.
   */
  listUsers({ q = '', limit = 50, offset = 0 } = {}) {
    const like = `%${String(q).trim().toLowerCase().replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    const total = Number(this.db.prepare("SELECT COUNT(*) AS n FROM users WHERE lower(email) LIKE ? ESCAPE '\\'").get(like).n);
    const rows = this.db
      .prepare(
        `SELECT u.id, u.email, u.created_at, u.is_admin, u.suspended_at,
           (SELECT MAX(ts) FROM audit a WHERE a.user_id = u.id AND a.event IN ('login.ok', 'signup.ok', 'sandbox.start')) AS last_active
         FROM users u WHERE lower(u.email) LIKE ? ESCAPE '\\' ORDER BY u.id DESC LIMIT ? OFFSET ?`,
      )
      .all(like, Math.min(200, Math.max(1, limit)), Math.max(0, offset))
      .map(accountRow);
    return { rows, total };
  }
  /** One account in the same shape as listUsers, or null. */
  accountById(id) {
    const r = this.db
      .prepare(
        `SELECT u.id, u.email, u.created_at, u.is_admin, u.suspended_at,
           (SELECT MAX(ts) FROM audit a WHERE a.user_id = u.id AND a.event IN ('login.ok', 'signup.ok', 'sandbox.start')) AS last_active
         FROM users u WHERE u.id = ?`,
      )
      .get(id);
    return r ? accountRow(r) : null;
  }
  /** Suspend an account and end every session it has. Returns true if it changed. */
  suspendUser(id, now = Date.now()) {
    const r = this.db.prepare('UPDATE users SET suspended_at = ? WHERE id = ? AND suspended_at IS NULL').run(now, id);
    this.deleteSessionsFor(id);
    return r.changes > 0;
  }
  unsuspendUser(id) {
    return this.db.prepare('UPDATE users SET suspended_at = NULL WHERE id = ? AND suspended_at IS NOT NULL').run(id).changes > 0;
  }
  /** End every session of a user ("sign out everywhere"). Returns how many there were. */
  deleteSessionsFor(userId) {
    return this.db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId).changes;
  }
  /** Feedback for the admin inbox, newest first, with who sent it. `unreadOnly` hides what an admin has marked read. */
  listFeedback({ unreadOnly = false, limit = 25, offset = 0 } = {}) {
    const where = unreadOnly ? 'WHERE f.read_at IS NULL' : '';
    const total = Number(this.db.prepare(`SELECT COUNT(*) AS n FROM feedback f ${where}`).get().n);
    const rows = this.db
      .prepare(`SELECT f.id, f.user_id, u.email, f.kind, f.message, f.created_at, f.read_at FROM feedback f LEFT JOIN users u ON u.id = f.user_id ${where} ORDER BY f.id DESC LIMIT ? OFFSET ?`)
      .all(Math.min(100, Math.max(1, limit)), Math.max(0, offset))
      .map((f) => ({ id: Number(f.id), userId: Number(f.user_id), email: f.email ?? null, kind: f.kind, message: f.message, createdAt: f.created_at, readAt: f.read_at ?? null }));
    return { rows, total };
  }
  feedbackCounts() {
    const one = (sql) => Number(this.db.prepare(sql).get().n);
    return { total: one('SELECT COUNT(*) AS n FROM feedback'), unread: one('SELECT COUNT(*) AS n FROM feedback WHERE read_at IS NULL') };
  }
  /** Mark one piece of feedback read or unread. Returns false if there is no such feedback. */
  markFeedback(id, read, now = Date.now()) {
    return this.db.prepare('UPDATE feedback SET read_at = ? WHERE id = ?').run(read ? now : null, id).changes > 0;
  }
  /** What the user sent through the feedback form (they sent it to us), newest first. */
  feedbackFor(userId, limit = 20) {
    return this.db
      .prepare('SELECT id, kind, message, created_at FROM feedback WHERE user_id = ? ORDER BY id DESC LIMIT ?')
      .all(userId, limit)
      .map((f) => ({ id: Number(f.id), kind: f.kind, message: f.message, createdAt: f.created_at }));
  }
  deleteSession(token) {
    this.db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(hashToken(token));
  }
  addFeedback(userId, kind, message, context) {
    const r = this.db
      .prepare('INSERT INTO feedback (user_id, kind, message, context, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(userId, kind, message, JSON.stringify(context), Date.now());
    return Number(r.lastInsertRowid);
  }
  purgeExpired() {
    this.db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(Date.now());
    this.db.prepare('DELETE FROM reset_tokens WHERE expires_at < ?').run(Date.now() - 86400000);
  }
  // ---- the waitlist: people without an invite who asked for a place (docs/email.md) ----
  /** 'new', 'exists', or 'full' (the list is capped so it cannot be used to fill the database). */
  joinWaitlist(email, now = Date.now(), cap = 5000) {
    if (this.db.prepare('SELECT 1 FROM waitlist WHERE email = ?').get(email)) return 'exists';
    if (Number(this.db.prepare('SELECT COUNT(*) AS n FROM waitlist').get().n) >= cap) return 'full';
    this.db.prepare('INSERT INTO waitlist (email, created_at) VALUES (?, ?)').run(email, now);
    return 'new';
  }
  /** The person confirmed that the address is theirs. False if they are not on the list. */
  confirmWaitlist(email, now = Date.now()) {
    return this.db.prepare('UPDATE waitlist SET confirmed_at = COALESCE(confirmed_at, ?) WHERE email = ?').run(now, email).changes > 0;
  }
  waitlistEntry(email) {
    const r = this.db.prepare('SELECT * FROM waitlist WHERE email = ?').get(email);
    return r ? { email: r.email, joinedAt: r.created_at, confirmedAt: r.confirmed_at ?? null, invitedAt: r.invited_at ?? null } : null;
  }
  /** Oldest first: the order people asked in. */
  listWaitlist(limit = 500) {
    return this.db.prepare('SELECT * FROM waitlist ORDER BY created_at, email LIMIT ?').all(limit).map((r) => ({ email: r.email, joinedAt: r.created_at, confirmedAt: r.confirmed_at ?? null, invitedAt: r.invited_at ?? null }));
  }
  markWaitlistInvited(email, now = Date.now()) {
    return this.db.prepare('UPDATE waitlist SET invited_at = ? WHERE email = ?').run(now, email).changes > 0;
  }
  /** Entries that never confirmed their address and are older than `before`: so unconfirmed requests cannot hold the list's places for ever. */
  purgeUnconfirmedWaitlist(before) {
    return this.db.prepare('DELETE FROM waitlist WHERE confirmed_at IS NULL AND created_at < ?').run(before).changes;
  }
  removeFromWaitlist(email) {
    return this.db.prepare('DELETE FROM waitlist WHERE email = ?').run(email).changes > 0;
  }
  userById(id) {
    return this.db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  }
  // ---- password reset (docs/email.md). Only the hash of a token is stored; a token works once and expires. ----
  /** A new reset token for the user (the plaintext is returned once). Earlier unused tokens of that user stop working. */
  createResetToken(userId, ttlMs, now = Date.now()) {
    const token = randomBytes(32).toString('base64url');
    this.db.prepare('UPDATE reset_tokens SET used_at = ? WHERE user_id = ? AND used_at IS NULL').run(now, userId);
    this.db.prepare('INSERT INTO reset_tokens (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)').run(hashToken(token), userId, now, now + ttlMs);
    return token;
  }
  /** 'valid', 'used', 'expired' or 'unknown'. Looks only; does not use the token up. */
  resetTokenStatus(token, now = Date.now()) {
    if (typeof token !== 'string' || !token) return 'unknown';
    const r = this.db.prepare('SELECT used_at, expires_at FROM reset_tokens WHERE token_hash = ?').get(hashToken(token));
    if (!r) return 'unknown';
    if (r.used_at !== null) return 'used';
    return r.expires_at < now ? 'expired' : 'valid';
  }
  /** Use the token up and return the user id, or null if it is unknown, used or expired. One statement, so two requests cannot both win. */
  consumeResetToken(token, now = Date.now()) {
    if (typeof token !== 'string' || !token) return null;
    const r = this.db.prepare('UPDATE reset_tokens SET used_at = ? WHERE token_hash = ? AND used_at IS NULL AND expires_at >= ? RETURNING user_id').get(now, hashToken(token), now);
    return r ? Number(r.user_id) : null;
  }
  /** Set a new password and end every session of the account. */
  setPassword(userId, pwHash) {
    this.db.prepare('UPDATE users SET pw_hash = ? WHERE id = ?').run(pwHash, userId);
    this.deleteSessionsFor(userId);
  }
  /** Whether the user wants the "your workspace finished" message (the default). */
  mailNotices(userId) {
    return this.db.prepare('SELECT mail_notices FROM users WHERE id = ?').get(userId)?.mail_notices === 1;
  }
  setMailNotices(userId, on) {
    return this.db.prepare('UPDATE users SET mail_notices = ? WHERE id = ?').run(on ? 1 : 0, userId).changes > 0;
  }
}
