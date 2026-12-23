import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { windows } from './quota.js';

const hash = (t) => createHash('sha256').update(t).digest('hex');

/**
 * Tokens (stored hashed) and daily usage counters. Usage and quotas are always per USER. Tokens are per sandbox: a user's first
 * sandbox has the same id as the user and keeps the original one-row-per-user `tokens` table (so a rolled-back release still
 * works); every further sandbox of that user has a row in `sandbox_tokens`, so issuing a token for one sandbox never revokes
 * another's.
 */
export class UsageStore {
  constructor(file) {
    if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS tokens (
        user_id INTEGER PRIMARY KEY,
        token_hash TEXT NOT NULL UNIQUE,
        created_at INTEGER NOT NULL,
        revoked_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS sandbox_tokens (
        sandbox_id INTEGER PRIMARY KEY,
        user_id INTEGER NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        created_at INTEGER NOT NULL,
        revoked_at INTEGER,
        scan INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS sandbox_tokens_user ON sandbox_tokens (user_id);
      CREATE TABLE IF NOT EXISTS usage (
        user_id INTEGER NOT NULL,
        day TEXT NOT NULL,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        requests INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (user_id, day)
      );
      CREATE TABLE IF NOT EXISTS scan_jobs (
        sandbox_id INTEGER PRIMARY KEY,
        user_id INTEGER NOT NULL,
        tokens INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS policy (
        key TEXT PRIMARY KEY,
        value INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
    // Databases made before scan budgets: add the columns in place. `usage.scan_tokens` is the part of a day's tokens that scans used.
    for (const [table, col] of [['sandbox_tokens', 'scan INTEGER NOT NULL DEFAULT 0'], ['usage', 'scan_tokens INTEGER NOT NULL DEFAULT 0'], ['sandbox_tokens', "scan_depth TEXT NOT NULL DEFAULT 'standard'"]]) {
      if (!this.db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === col.split(' ')[0])) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${col}`);
    }
  }

  /** Admin overrides of the settings in policy.js: [{ key, value, updatedAt }]. */
  policyOverrides() {
    return this.db.prepare('SELECT key, value, updated_at FROM policy').all().map((r) => ({ key: r.key, value: Number(r.value), updatedAt: r.updated_at }));
  }
  setPolicy(key, value, now = Date.now()) {
    this.db.prepare('INSERT INTO policy (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at').run(key, value, now);
  }
  deletePolicy(key) {
    this.db.prepare('DELETE FROM policy WHERE key = ?').run(key);
  }

  /**
   * Issue a fresh token for a sandbox of the user, invalidating that sandbox's previous one (and no other). `sandboxId` defaults to
   * the user id: the user's first sandbox. The plaintext is returned once.
   */
  issueToken(userId, now = Date.now(), sandboxId = userId, { scan = false, depth = 'standard' } = {}) {
    const token = `dshu_${randomBytes(32).toString('base64url')}`;
    // A scan token is always a sandbox_tokens row: the `tokens` row is the user's own first sandbox and is never a scan.
    if (scan && sandboxId === userId) throw new Error('a scan token needs its own sandbox id');
    if (sandboxId === userId) {
      this.db
        .prepare(
          `INSERT INTO tokens (user_id, token_hash, created_at, revoked_at) VALUES (?, ?, ?, NULL)
           ON CONFLICT(user_id) DO UPDATE SET token_hash = excluded.token_hash, created_at = excluded.created_at, revoked_at = NULL`,
        )
        .run(userId, hash(token), now);
      return token;
    }
    this.db
      .prepare(
        `INSERT INTO sandbox_tokens (sandbox_id, user_id, token_hash, created_at, revoked_at, scan, scan_depth) VALUES (?, ?, ?, ?, NULL, ?, ?)
         ON CONFLICT(sandbox_id) DO UPDATE SET user_id = excluded.user_id, token_hash = excluded.token_hash, created_at = excluded.created_at, revoked_at = NULL, scan = excluded.scan, scan_depth = excluded.scan_depth`,
      )
      .run(sandboxId, userId, hash(token), now, scan ? 1 : 0, scan ? depth : 'standard');
    return token;
  }
  /** Cut off every sandbox of the user (suspension). */
  revoke(userId, now = Date.now()) {
    this.db.prepare('UPDATE tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL').run(now, userId);
    this.db.prepare('UPDATE sandbox_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL').run(now, userId);
  }
  /** Cut off one sandbox of the user (deleting it); the user's other sandboxes keep working. */
  revokeSandbox(userId, sandboxId, now = Date.now()) {
    if (sandboxId === userId) this.db.prepare('UPDATE tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL').run(now, userId);
    else this.db.prepare('UPDATE sandbox_tokens SET revoked_at = ? WHERE sandbox_id = ? AND user_id = ? AND revoked_at IS NULL').run(now, sandboxId, userId);
  }
  /** Who a token is: { userId, sandboxId, scan } (scan: a throwaway scan instance, with its own budgets), or null for an unknown or revoked token. */
  authByToken(token) {
    if (!token) return null;
    const h = hash(token);
    const first = this.db.prepare('SELECT user_id FROM tokens WHERE token_hash = ? AND revoked_at IS NULL').get(h);
    if (first) return { userId: Number(first.user_id), sandboxId: Number(first.user_id), scan: false };
    const row = this.db.prepare('SELECT user_id, sandbox_id, scan FROM sandbox_tokens WHERE token_hash = ? AND revoked_at IS NULL').get(h);
    return row ? { userId: Number(row.user_id), sandboxId: Number(row.sandbox_id), scan: Number(row.scan) === 1 } : null;
  }
  /** The user a token belongs to (metering and quotas are per user), or null for an unknown or revoked token. */
  userByToken(token) {
    return this.authByToken(token)?.userId ?? null;
  }

  /**
   * Count one call. A call made by a scan instance (`scanSandboxId`) is counted in the day's total (so the shared budget and the
   * statistics still see it) and in `scan_tokens` and the job's own row, and is taken out of the user's own allowance by `used()`.
   */
  record(userId, { input = 0, output = 0 }, now = Date.now(), scanSandboxId = null) {
    const scan = scanSandboxId === null ? 0 : input + output;
    this.db
      .prepare(
        `INSERT INTO usage (user_id, day, input_tokens, output_tokens, requests, scan_tokens) VALUES (?, ?, ?, ?, 1, ?)
         ON CONFLICT(user_id, day) DO UPDATE SET input_tokens = input_tokens + excluded.input_tokens,
           output_tokens = output_tokens + excluded.output_tokens, requests = requests + 1, scan_tokens = scan_tokens + excluded.scan_tokens`,
      )
      .run(userId, windows(now).day, input, output, scan);
    if (scanSandboxId !== null) {
      this.db
        .prepare('INSERT INTO scan_jobs (sandbox_id, user_id, tokens) VALUES (?, ?, ?) ON CONFLICT(sandbox_id) DO UPDATE SET tokens = tokens + excluded.tokens')
        .run(scanSandboxId, userId, scan);
    }
  }

  /** Tokens one scan job has used so far, over its whole life. */
  /** The depth this scan's token was issued for: quick, standard or deep ('standard' when it has none). */
  scanDepthOf(sandboxId) {
    const d = this.db.prepare('SELECT scan_depth FROM sandbox_tokens WHERE sandbox_id = ?').get(sandboxId)?.scan_depth;
    return d === 'quick' || d === 'deep' ? d : 'standard';
  }
  scanJobUsed(sandboxId) {
    return Number(this.db.prepare('SELECT COALESCE(SUM(tokens), 0) AS n FROM scan_jobs WHERE sandbox_id = ?').get(sandboxId).n);
  }
  /** Tokens the user's scans used today (UTC). */
  scanUsedToday(userId, now = Date.now()) {
    return Number(this.db.prepare('SELECT COALESCE(SUM(scan_tokens), 0) AS n FROM usage WHERE user_id = ? AND day = ?').get(userId, windows(now).day).n);
  }

  /** Tokens (input + output) used by one user today and this month (UTC), not counting what their scans used (those have their own budgets). */
  used(userId, now = Date.now()) {
    const w = windows(now);
    const sum = (where, arg) =>
      Number(
        this.db
          .prepare(`SELECT COALESCE(SUM(input_tokens + output_tokens - scan_tokens), 0) AS n FROM usage WHERE user_id = ? AND ${where}`)
          .get(userId, arg).n,
      );
    return { day: sum('day = ?', w.day), month: sum('day LIKE ?', `${w.month}-%`) };
  }

  /** Tokens (input + output) used by every user today (UTC). */
  usedAllToday(now = Date.now()) {
    return Number(
      this.db.prepare('SELECT COALESCE(SUM(input_tokens + output_tokens), 0) AS n FROM usage WHERE day = ?').get(windows(now).day).n,
    );
  }

  /**
   * Tokens, requests and distinct users per UTC day for the last `days` days ending today, oldest first, with a zero entry for a
   * day nobody used (the admin overview charts it). Never more than 90 days.
   */
  dailySeries(days = 14, now = Date.now()) {
    const n = Math.min(90, Math.max(1, Math.trunc(days) || 14));
    const dayOf = (offset) => new Date(now - offset * 86_400_000).toISOString().slice(0, 10);
    const rows = new Map(
      this.db
        .prepare('SELECT day, SUM(input_tokens + output_tokens) AS tokens, SUM(requests) AS requests, COUNT(DISTINCT user_id) AS users FROM usage WHERE day >= ? GROUP BY day')
        .all(dayOf(n - 1))
        .map((r) => [r.day, { tokens: Number(r.tokens), requests: Number(r.requests), users: Number(r.users) }]),
    );
    return Array.from({ length: n }, (_, i) => dayOf(n - 1 - i)).map((day) => ({ day, ...(rows.get(day) ?? { tokens: 0, requests: 0, users: 0 }) }));
  }

  /** Per-user totals for scripts/usage.sh. */
  allUsed(now = Date.now()) {
    const ids = this.db.prepare('SELECT user_id FROM tokens UNION SELECT user_id FROM sandbox_tokens UNION SELECT user_id FROM usage ORDER BY user_id').all();
    return ids.map((r) => ({ userId: Number(r.user_id), ...this.used(Number(r.user_id), now) }));
  }
}
