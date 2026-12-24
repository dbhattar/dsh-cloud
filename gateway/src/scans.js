// Managed security scans of an account's verified domains (docs/design-scan-service.md, slice S1).
//
// The gateway keeps each job's state in its own database and moves it along from a timer; the thing that actually runs a scan is a BACKEND the
// caller passes in. S1 ships no real backend (the throwaway ARTEX instance is slice S2), so in production nothing constructs a ScanManager and the
// API answers 404; tests pass a fake. The backend contract, all async, one scan id each:
//
//   begin({ scanId, userId, host, profile, depth, task })  create the instance and the task; resolves when the scan is running (throws if it cannot)
//   poll(scanId)                                    -> 'running' | 'finished' | 'failed' | 'unknown' ('unknown': no such instance any more)
//   collect(scanId)                                 -> { counts: { critical, high, medium, low }, findings: [...], report?: string, activity?: { tool_calls, wall_seconds } } (all untrusted: scan-findings.js reduces them before anything is stored)
//   usage(scanId)                                   optional: -> { used, budget, exhausted } of the scan's model budget; when exhausted the scan is ended (reason `budget`), because ARTEX keeps running after the proxy refuses it
//   stop(scanId)                                    ask the scan to stop (time limit, budget, cancel); best effort
//   remove(scanId)                                  remove the instance and its data; must be safe to call twice
//   sweep(isActive)                                 optional: remove every instance whose scan is not active (isActive(scanId) says which are); returns how many
//
// States: queued -> starting -> running -> collecting -> done | stopped | failed. A scan that is stopped or fails still goes through collecting, so
// partial findings are kept. `reason` says why it is not simply done: cancelled, time_limit, budget, start_failed, backend_failed, collect_failed, lost.
import { SCAN_ACTIVE, ScanError } from './db.js';
import { sanitiseFindings, sanitiseReport, activityOf } from './scan-findings.js';
import { depthOf, focusSentence, optionSentences, parseChoices } from './scan-options.js';

/** What the person can ask for. `auth_access` needs test credentials, which come with a later slice. */
export const SCAN_PROFILES = Object.freeze({
  web_api: Object.freeze({ label: 'Web and API', description: 'Pages, forms and API endpoints: input handling, access control and information disclosure.', focus: 'map the pages and API endpoints, then test input handling, access control and information disclosure' }),
  recon_surface: Object.freeze({ label: 'External surface', description: 'What is exposed from the outside: services, files, headers and configuration.', focus: 'map what the host exposes from the outside, including files, headers, services and configuration, without exploiting anything' }),
});

/**
 * What the gateway sends ARTEX for every scan, set explicitly because an omitted `turbo` means ON in ARTEX (`req.Turbo == nil || *req.Turbo`, read in the
 * source) and the README says off. Turbo accepts the task's approval requests on its own, which a job nobody watches needs; the target gate (an
 * approval for each new asset) is off for the same reason, and the scan is bounded instead by the instance's single-host egress proxy. These two are
 * a decision for the owner (docs/design-scan-service.md); a test pins that both are sent.
 */
export const TASK_SETTINGS = Object.freeze({ turbo: true, target_gate: false, coverage_enabled: true, task_mode: 'coverage' });

/**
 * The task for one scan, built from the verified host, a profile from the fixed menu, a number and the validated options (areas from a fixed menu, plain
 * paths in a fixed sentence): no other text from the person reaches ARTEX.
 * ARTEX refuses a goal that names no target, so the host is written into it.
 */
export function buildTask(host, profile, timeoutSeconds, options = null) {
  const p = SCAN_PROFILES[profile];
  if (!p) throw new Error(`unknown scan profile: ${profile}`);
  const extra = optionSentences(options);
  return {
    name: `Scan of ${host}`,
    description: `Security test of ${host}, which belongs to the person who asked for this test. Only this host is in scope.`,
    goal: `Find and report the vulnerabilities of the web application at https://${host}: ${focusSentence(options) ?? p.focus}. Report each finding with evidence.${extra.length ? ` ${extra.join(' ')}` : ''}`,
    timeout_seconds: timeoutSeconds,
    coverage_profile: profile,
    ...TASK_SETTINGS,
  };
}

const COUNT_KEYS = ['critical', 'high', 'medium', 'low'];
/** The counts a backend reported, or null when they are not four whole numbers: nothing else from the backend is stored. */
function cleanCounts(c) {
  if (c === null || typeof c !== 'object') return null;
  const out = {};
  for (const k of COUNT_KEYS) {
    const n = c[k];
    if (!Number.isInteger(n) || n < 0 || n > 1_000_000) return null;
    out[k] = n;
  }
  return out;
}

const DAY_MS = 86_400_000;
const SWEEP_EVERY = 120; // ticks: every ten minutes at the default pace
const REFUSAL_AUDIT_MS = 10 * 60 * 1000; // a refusal is written to the audit trail once per account and reason in this window

export class ScanManager {
  /** limits: { perDay, maxSeconds, pool, queueMax }. */
  constructor({ store, backend, audit, log = () => {}, limits, now = Date.now, tickMs = 5000 }) {
    this.store = store;
    this.backend = backend;
    this.audit = audit;
    this.log = log;
    this.limits = limits;
    this.now = now;
    this.tickMs = tickMs;
    this.starting = new Set(); // scan ids whose begin() is in flight
    this.refused = new Map(); // `${userId}:${reason}` -> when it was last written to the audit trail
    this.ticking = false;
    this.timer = null;
    this.budget = new Map(); // scan id -> fraction of its model budget used (0 to 1), as of the last tick; only for scans that are running
    this.onFinished = null; // (scan) => void, called once when a scan ends (the gateway sends the email from it)
  }

  /** How much of its model budget a running scan has used, 0 to 1, or null when that is not known. */
  budgetUsed(scanId) { return this.budget.get(scanId) ?? null; }

  /** The seconds a scan may run when the person does not choose: the cap, at most half an hour. */
  get defaultSeconds() { return Math.min(this.limits.maxSeconds, 1800); }

  /** Start the timer. Runs a sweep first (an instance left by a crash goes now, not at the next window) and then every SWEEP_EVERY ticks. */
  start() {
    if (this.timer) return;
    let n = 0;
    this.sweep().catch((e) => this.log(`scan sweep failed: ${e.message}`));
    this.timer = setInterval(() => {
      this.tick().catch((e) => this.log(`scan tick failed: ${e.message}`));
      if (++n % SWEEP_EVERY === 0) this.sweep().catch((e) => this.log(`scan sweep failed: ${e.message}`));
    }, this.tickMs);
    this.timer.unref?.();
  }

  /** Remove instances of scans that are over (or never existed): nothing is left running or on disk after a crash between "scan ended" and "instance removed". */
  async sweep() {
    if (typeof this.backend.sweep !== 'function') return 0;
    const active = new Set(this.store.scansIn(SCAN_ACTIVE).map((x) => x.id));
    const n = await this.backend.sweep((scanId) => active.has(scanId));
    if (n > 0) this.audit.record('scan.swept', { count: n });
    return n;
  }
  stop() {
    clearInterval(this.timer);
    this.timer = null;
  }

  #refuse(user, code, message, extra = {}) {
    const key = `${user.id}:${code}`;
    const last = this.refused.get(key);
    if (last === undefined || this.now() - last >= REFUSAL_AUDIT_MS) {
      this.refused.set(key, this.now());
      this.audit.record('scan.refused', { userId: user.id, reason: code, ...extra });
    }
    throw new ScanError(code, message);
  }

  /**
   * Queue a scan of one of the account's verified domains. The domain is chosen by id from the account's own list, never typed, and it is
   * checked here again against the verified rows.
   */
  submit(user, body, ip = null) {
    const { domainId } = body;
    if (!Number.isSafeInteger(domainId) || domainId < 1) throw new ScanError('bad_request', 'Choose one of your verified domains.');
    const { profile, timeoutSeconds: seconds, options, notify } = parseChoices(body, this.limits, this.defaultSeconds);
    if (typeof profile !== 'string' || !Object.hasOwn(SCAN_PROFILES, profile)) throw new ScanError('bad_request', 'Choose a scan type from the list.');
    if (!Number.isInteger(seconds) || seconds < 300 || seconds > this.limits.maxSeconds) throw new ScanError('bad_request', `The time limit must be a whole number of seconds from 300 to ${this.limits.maxSeconds}.`);
    const d = this.store.domainOf(user.id, domainId);
    if (!d) throw new ScanError('not_found', 'No such domain.');
    if (d.status !== 'verified') throw new ScanError('not_verified', 'Verify that domain before scanning it.');
    if (this.store.activeScanCount(user.id) >= 1) this.#refuse(user, 'busy', 'You already have a scan queued or running. Wait for it to finish or cancel it.', { domain: d.domain });
    if (this.store.scansCreatedSince(user.id, this.now() - DAY_MS) >= this.limits.perDay) this.#refuse(user, 'daily_limit', `You can start ${this.limits.perDay} scans a day. Try again later.`, { domain: d.domain });
    if (this.store.scansIn(['queued']).length >= this.limits.queueMax) this.#refuse(user, 'queue_full', 'Scans are busy right now. Try again in a few minutes.', { domain: d.domain });
    const scan = this.store.createScan(user.id, { domain: d.domain, profile, timeoutSeconds: seconds, options, notify }, this.now());
    // The paths themselves are not written to the audit trail, only how many.
    this.audit.record('scan.created', { userId: user.id, scanId: scan.id, domain: scan.domain, profile, seconds, ip, ...(options ? { preset: options.preset ?? null, focus: options.focus?.length ?? 0, startPaths: options.startPaths?.length ?? 0, skipPaths: options.skipPaths?.length ?? 0 } : {}), notify });
    return scan;
  }

  /** Cancel one of the account's own scans. A queued one just stops; a started one is told to stop, and its partial findings are collected. */
  async cancel(user, id, ip = null) {
    const scan = this.store.scanOf(user.id, id);
    if (!scan) throw new ScanError('not_found', 'No such scan.');
    if (!SCAN_ACTIVE.includes(scan.status)) return scan; // already over: nothing to do
    if (scan.status === 'queued') {
      const moved = this.store.moveScan(id, ['queued'], 'stopped', { reason: 'cancelled', finishedAt: this.now() });
      if (moved) this.audit.record('scan.cancelled', { userId: user.id, scanId: id, ip });
      return this.store.scanById(id);
    }
    const moved = this.store.moveScan(id, ['starting', 'running'], 'collecting', { reason: 'cancelled' });
    if (moved) {
      this.audit.record('scan.cancelled', { userId: user.id, scanId: id, ip });
      try { await this.backend.stop(id); } catch (e) { this.log(`scan ${id} stop failed: ${e.message}`); }
    }
    return this.store.scanById(id);
  }

  /** Scans that hold an instance (or are about to). */
  #holding() { return this.store.scansIn(['starting', 'running', 'collecting']); }

  /**
   * One pass: move running scans on, finish collecting ones, start queued ones while the pool has room. Never overlaps itself.
   * Also the recovery path after a restart: a scan the backend no longer knows is marked failed with what was collected (nothing).
   */
  async tick() {
    if (this.ticking) return;
    this.ticking = true;
    try {
      for (const scan of this.store.scansIn(['running'])) await this.#advance(scan);
      for (const scan of this.store.scansIn(['collecting'])) if (!this.starting.has(scan.id)) await this.#finish(scan); // not while begin() is still making the instance
      for (const scan of this.store.scansIn(['starting'])) if (!this.starting.has(scan.id)) await this.#lose(scan); // its begin() died with a restart
      this.#startQueued();
    } finally {
      this.ticking = false;
    }
  }

  async #advance(scan) {
    if (this.now() >= (scan.startedAt ?? 0) + scan.timeoutSeconds * 1000) {
      if (this.store.moveScan(scan.id, ['running'], 'collecting', { reason: 'time_limit' })) {
        try { await this.backend.stop(scan.id); } catch (e) { this.log(`scan ${scan.id} stop failed: ${e.message}`); }
      }
      return;
    }
    if (await this.#budgetSpent(scan)) return;
    let state;
    try { state = await this.backend.poll(scan.id); } catch (e) { this.log(`scan ${scan.id} poll failed: ${e.message}`); return; } // try again next tick
    if (state === 'finished') this.store.moveScan(scan.id, ['running'], 'collecting');
    else if (state === 'failed') this.store.moveScan(scan.id, ['running'], 'collecting', { reason: 'backend_failed' });
    else if (state === 'unknown') await this.#lose(scan);
  }

  /** Reads the scan's model use; when its budget is spent, ends the scan (partial findings are kept). True when it did. Errors and a backend without `usage` change nothing. */
  async #budgetSpent(scan) {
    if (typeof this.backend.usage !== 'function') return false;
    let u;
    try { u = await this.backend.usage(scan.id); } catch (e) { this.log(`scan ${scan.id} usage failed: ${e.message}`); return false; }
    if (!u || !Number.isFinite(u.used) || !Number.isFinite(u.budget)) return false;
    this.budget.set(scan.id, u.budget > 0 ? Math.min(1, Math.max(0, u.used / u.budget)) : 0);
    if (u.exhausted !== true) return false;
    if (this.store.moveScan(scan.id, ['running'], 'collecting', { reason: 'budget' })) {
      try { await this.backend.stop(scan.id); } catch (e) { this.log(`scan ${scan.id} stop failed: ${e.message}`); }
    }
    return true;
  }

  async #lose(scan) {
    try { await this.backend.remove(scan.id); } catch (e) { this.log(`scan ${scan.id} remove failed: ${e.message}`); }
    this.#end(scan.id, ['starting', 'running', 'collecting'], 'failed', { reason: 'lost' });
  }

  async #finish(scan) {
    let counts = null;
    let findings = null;
    let report = null;
    let activity = null;
    let reason = scan.reason;
    try {
      const got = await this.backend.collect(scan.id);
      counts = cleanCounts(got?.counts);
      findings = sanitiseFindings(got?.findings);
      report = sanitiseReport(got?.report);
      activity = activityOf(got?.activity);
    } catch (e) {
      this.log(`scan ${scan.id} collect failed: ${e.message}`);
      reason ??= 'collect_failed';
    }
    // Kept before the instance goes: once it is removed there is nothing to read again.
    if (findings) {
      try { this.store.saveFindings(scan.id, findings); } catch (e) { this.log(`scan ${scan.id} could not store its findings: ${e.message}`); reason ??= 'collect_failed'; }
    }
    if (report !== null || activity !== null) {
      try { this.store.saveReport(scan.id, report, activity); } catch (e) { this.log(`scan ${scan.id} could not store its report: ${e.message}`); }
    }
    try { await this.backend.remove(scan.id); } catch (e) { this.log(`scan ${scan.id} remove failed: ${e.message}`); }
    const status = reason === null || reason === undefined ? 'done' : ['cancelled', 'time_limit', 'budget'].includes(reason) ? 'stopped' : 'failed';
    this.#end(scan.id, ['collecting'], status, { reason: reason ?? null, counts });
  }

  #end(id, from, status, patch) {
    // Keep how much of its budget the scan had used (as of the last tick) so the page can still say so once it is over.
    const used = this.budget.get(id);
    const done = this.store.moveScan(id, from, status, { ...patch, finishedAt: this.now(), ...(used === undefined ? {} : { workUsed: used }) });
    this.budget.delete(id);
    if (done) {
      this.audit.record('scan.finished', { userId: done.userId, scanId: id, status, reason: done.reason });
      // The one place a scan ends, and a scan leaves its active states once: so this runs once per scan. A failure here never touches the scan.
      try { this.onFinished?.(done); } catch (e) { this.log(`scan ${id} onFinished failed: ${e.message}`); }
    }
  }

  #startQueued() {
    let room = this.limits.pool - this.#holding().length;
    for (const scan of this.store.scansIn(['queued'])) {
      if (room <= 0) break;
      if (!this.store.moveScan(scan.id, ['queued'], 'starting')) continue;
      room -= 1;
      this.starting.add(scan.id);
      void this.#begin(scan);
    }
  }

  async #begin(scan) {
    try {
      await this.backend.begin({ scanId: scan.id, userId: scan.userId, host: scan.domain, profile: scan.profile, depth: depthOf(scan.options), task: buildTask(scan.domain, scan.profile, scan.timeoutSeconds, scan.options) });
      // A cancel while the instance was being made moved the scan on: do not resurrect it, and do not leave the instance behind.
      if (this.store.moveScan(scan.id, ['starting'], 'running', { startedAt: this.now() })) this.audit.record('scan.started', { userId: scan.userId, scanId: scan.id });
      else await this.backend.remove(scan.id).catch(() => {});
    } catch (e) {
      this.log(`scan ${scan.id} did not start: ${e.message}`);
      await this.backend.remove(scan.id).catch(() => {});
      this.#end(scan.id, ['starting', 'collecting'], 'failed', { reason: 'start_failed' });
    } finally {
      this.starting.delete(scan.id);
    }
  }
}
