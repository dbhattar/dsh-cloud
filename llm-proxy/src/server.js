import { createHash, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import { Limiter } from './limits.js';
import { createPolicies, policyOf } from './policy.js';
import { ActivityTracker } from './activity.js';
import { scanReport, usageReport, windows } from './quota.js';
import { SseUsageScanner, usageOf } from './usage-parse.js';

const digest = (s) => createHash('sha256').update(s).digest();

/**
 * OpenAI-compatible metering proxy. Sandboxes authenticate with a per-user token; the real upstream key
 * is added here and never leaves this process. Bodies and keys are never logged.
 *
 * Returns two servers. `user` serves /v1/* on TCP and is reachable from every sandbox network, so it has
 * no admin routes at all. `admin` serves /admin/* and is meant for a unix socket on a volume that only the
 * gateway mounts; the admin secret is still required on top of that.
 */
export function createProxy({ cfg, store, log = console.log, fetchImpl = fetch, now = Date.now }) {
  /** One scan job's token budget, by the depth its token was issued for (each has its own policy); 0 means unlimited. Read live, so a policy change applies at once. */
  const jobBudget = (sandboxId) => ({ quick: cfg.scanJobTokenBudgetQuick, deep: cfg.scanJobTokenBudgetDeep }[store.scanDepthOf(sandboxId)] ?? cfg.scanJobTokenBudget);
  const limiter = new Limiter({ perMinute: cfg.rateLimitPerMinute, maxConcurrent: cfg.maxConcurrent, now });
  // Admin-editable settings (policy.js): the stored overrides are applied to cfg now and on every change.
  const policies = createPolicies({ cfg, store, log, onChange: (c) => limiter.configure({ perMinute: c.rateLimitPerMinute, maxConcurrent: c.maxConcurrent }) });
  policies.load();
  const adminDigest = digest(cfg.adminSecret);
  const activity = new ActivityTracker();
  // Audit lines: one JSON object per event, no request or model content. Quota hits repeat on every blocked
  // request, so each (event, user) is written at most once per 10 minutes.
  const auditSeen = new Map();
  function audit(event, fields, { throttle = false } = {}) {
    if (throttle) {
      const key = `${event}|${fields.userId}`;
      if (now() - (auditSeen.get(key) ?? -Infinity) < 600_000) return;
      auditSeen.set(key, now());
    }
    log(`audit ${JSON.stringify({ ts: new Date(now()).toISOString(), event, ...fields })}`);
  }

  const sendJson = (res, status, obj, headers = {}) => {
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers });
    res.end(JSON.stringify(obj));
  };
  const fail = (res, status, code, message, headers) => sendJson(res, status, { error: { message, type: code, code } }, headers);
  const bearer = (req) => /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? '')?.[1] ?? null;

  function readBody(req, limit) {
    return new Promise((resolve, reject) => {
      let size = 0;
      const chunks = [];
      req.on('data', (c) => {
        size += c.length;
        if (size > limit) {
          reject(Object.assign(new Error('body too large'), { status: 413 }));
          req.destroy();
        } else chunks.push(c);
      });
      req.on('end', () => resolve(Buffer.concat(chunks)));
      req.on('error', reject);
    });
  }

  function quotaMessage(report) {
    const w = report[report.blockedBy];
    return `You have used your ${report.blockedBy === 'day' ? 'daily' : 'monthly'} token allowance (${w.used} of ${w.limit}). It resets at ${w.resetsAt}.`;
  }

  /** The service-wide daily budget as the gateway needs it to explain a refusal; null when there is no budget. */
  function globalReport() {
    if (!(cfg.globalDailyTokenBudget > 0)) return null;
    const used = store.usedAllToday(now());
    return { used, limit: cfg.globalDailyTokenBudget, exhausted: used >= cfg.globalDailyTokenBudget, resetsAt: new Date(windows(now()).dayResetsAt).toISOString() };
  }

  async function admin(req, res, path) {
    const given = bearer(req);
    if (!given || !timingSafeEqual(digest(given), adminDigest)) return fail(res, 401, 'unauthorized', 'Invalid admin credentials.');
    const userId = (s) => (/^\d{1,9}$/.test(s ?? '') ? Number(s) : null);
    if (path === '/admin/tokens' && req.method === 'POST') {
      let body;
      try {
        body = JSON.parse((await readBody(req, 4096)).toString() || '{}');
      } catch {
        return fail(res, 400, 'invalid_request', 'Body must be JSON.');
      }
      const id = userId(String(body.userId));
      if (id === null) return fail(res, 400, 'invalid_request', 'userId must be a positive integer.');
      // A sandbox of this user other than the first (whose id is the user's): its token is separate, so issuing it revokes no other.
      const sandboxId = body.sandboxId === undefined ? id : userId(String(body.sandboxId));
      if (sandboxId === null) return fail(res, 400, 'invalid_request', 'sandboxId must be a positive integer.');
      // `scan: true` marks a managed scan's instance: its calls use the scan budgets, not the user's allowance. Only a real true counts.
      const scan = body.scan === true;
      if (body.scan !== undefined && typeof body.scan !== 'boolean') return fail(res, 400, 'invalid_request', 'scan must be true or false.');
      if (scan && sandboxId === id) return fail(res, 400, 'invalid_request', 'A scan needs its own sandboxId.');
      // `depth` (quick, standard or deep) picks which per-scan budget applies to this scan. Only for a scan.
      let depth = 'standard';
      if (body.depth !== undefined) {
        if (!scan || !['quick', 'standard', 'deep'].includes(body.depth)) return fail(res, 400, 'invalid_request', 'depth must be quick, standard or deep, and only for a scan.');
        depth = body.depth;
      }
      audit('token.issue', { userId: id, ...(sandboxId !== id ? { sandboxId } : {}), ...(scan ? { scan: true } : {}), ...(depth !== 'standard' ? { depth } : {}) });
      return sendJson(res, 200, { token: store.issueToken(id, now(), sandboxId, { scan, depth }) });
    }
    if (path === '/admin/activity' && req.method === 'GET') {
      // Users with a model request in flight or finished in the last 15 minutes (the gateway applies its own window).
      return sendJson(res, 200, { users: activity.snapshot(now(), 15 * 60 * 1000) });
    }
    // Policies: the settings an admin may change, their values and where each comes from.
    if (path === '/admin/policy' && req.method === 'GET') return sendJson(res, 200, { settings: policies.list() });
    const pm = /^\/admin\/policy\/([A-Za-z]{1,40})$/.exec(path);
    if (pm && (req.method === 'PUT' || req.method === 'DELETE')) {
      if (!policyOf(pm[1])) return fail(res, 404, 'not_found', 'No such setting.');
      let out;
      if (req.method === 'PUT') {
        let body;
        try {
          body = JSON.parse((await readBody(req, 4096)).toString() || '{}');
        } catch {
          return fail(res, 400, 'invalid_request', 'Body must be JSON.');
        }
        out = policies.set(pm[1], body.value, { confirmed: body.confirm === true });
      } else out = policies.reset(pm[1]);
      if (!out.ok) return fail(res, out.status, out.error, out.message);
      audit(req.method === 'PUT' ? 'policy.set' : 'policy.reset', { key: pm[1], from: out.from, to: out.to });
      return sendJson(res, 200, { key: pm[1], from: out.from, to: out.to, settings: policies.list() });
    }
    if (path === '/admin/stats' && req.method === 'GET') {
      // For the gateway's admin overview: tokens per day, today's and this month's totals, the shared budget. Counts only, no content.
      const days = Number(new URL(req.url, 'http://x').searchParams.get('days') ?? 14);
      return sendJson(res, 200, { days: store.dailySeries(days, now()), global: globalReport() });
    }
    // One scan job's model use against its budget, for the gateway to end a scan that has spent it (ARTEX keeps running after the proxy refuses it).
    const sm = /^\/admin\/scans\/([^/]*)$/.exec(path);
    if (sm && req.method === 'GET') {
      const sandboxId = userId(sm[1]);
      if (sandboxId === null || sandboxId < 1) return fail(res, 400, 'invalid_request', 'sandboxId must be a positive integer.');
      const used = store.scanJobUsed(sandboxId);
      const budget = jobBudget(sandboxId);
      return sendJson(res, 200, { used, budget, exhausted: budget > 0 && used >= budget });
    }
    const m = /^\/admin\/(tokens|usage)(?:\/([^/]*))?(?:\/([^/]*))?$/.exec(path);
    if (m?.[1] === 'tokens' && req.method === 'DELETE') {
      const id = userId(m[2]);
      if (id === null) return fail(res, 400, 'invalid_request', 'userId must be a positive integer.');
      if (m[3] === undefined) {
        store.revoke(id, now()); // every sandbox of the user
        audit('token.revoke', { userId: id });
      } else {
        const sandboxId = userId(m[3]);
        if (sandboxId === null) return fail(res, 400, 'invalid_request', 'sandboxId must be a positive integer.');
        store.revokeSandbox(id, sandboxId, now()); // one sandbox of the user
        audit('token.revoke', { userId: id, sandboxId });
      }
      res.writeHead(204).end();
      return;
    }
    if (m?.[1] === 'usage' && req.method === 'GET' && m[3] === undefined) {
      if (m[2] === undefined) return sendJson(res, 200, store.allUsed(now()).map((u) => usageReport(u.userId, u, cfg, now())));
      const id = userId(m[2]);
      if (id === null) return fail(res, 400, 'invalid_request', 'userId must be a positive integer.');
      return sendJson(res, 200, { ...usageReport(id, store.used(id, now()), cfg, now()), scans: scanReport(store.scanUsedToday(id, now()), cfg, now()), global: globalReport() });
    }
    return fail(res, 404, 'not_found', 'Not found.');
  }

  /**
   * A slot under the per-user limits. When none is free it waits, up to LIMIT_WAIT_SECONDS: a request that waits costs nothing and no
   * client has to change. It refuses at once when the wait could not help (a per-minute window that reopens later than the wait
   * allows) and stops waiting when the client goes away. Quota and budget refusals are not handled here: waiting does not clear them.
   */
  async function acquireSlot(req, res, userId) {
    const deadline = Date.now() + cfg.limitWaitSeconds * 1000;
    let gone = false;
    res.once('close', () => (gone = true));
    let lease = limiter.acquire(userId);
    while (!lease.ok && cfg.limitWaitSeconds > 0 && !gone) {
      const left = deadline - Date.now();
      if (left <= 0 || (lease.reason === 'rate' && lease.retryAfter * 1000 > left)) break;
      const pause = lease.reason === 'rate' ? Math.min(left, lease.retryAfter * 1000) : Math.min(left, 100 + Math.random() * 150);
      await new Promise((r) => setTimeout(r, pause));
      lease = limiter.acquire(userId);
    }
    if (gone && lease.ok) lease.release();
    return gone && lease.ok ? { ok: false, reason: 'gone', retryAfter: 1 } : lease;
  }

  async function chat(req, res, userId, scanId = null) {
    const started = now();
    // A scan has its own rate and concurrency slots, so it cannot starve its owner's own sandboxes of theirs.
    const lease = await acquireSlot(req, res, scanId === null ? userId : `scan:${scanId}`);
    if (!lease.ok) {
      if (lease.reason === 'gone') return; // the client left while waiting
      const msg = lease.reason === 'rate' ? 'Too many requests. Slow down.' : 'Too many requests in flight.';
      return fail(res, 429, 'rate_limited', msg, { 'retry-after': String(lease.retryAfter) });
    }
    activity.begin(userId, now());
    const ctrl = new AbortController();
    let model = '-';
    let status = 0;
    let usage = null;
    let estimated = false;
    try {
      const declared = Number(req.headers['content-length']);
      if (declared > cfg.maxBodyBytes) return (status = 413), fail(res, 413, 'request_too_large', 'Request body is too large.');
      let raw;
      let body;
      try {
        raw = await readBody(req, cfg.maxBodyBytes);
        body = JSON.parse(raw.toString());
      } catch (e) {
        status = e.status ?? 400;
        return fail(res, status, status === 413 ? 'request_too_large' : 'invalid_request', status === 413 ? 'Request body is too large.' : 'Body must be JSON.');
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) return (status = 400), fail(res, 400, 'invalid_request', 'Body must be a JSON object.');
      model = typeof body.model === 'string' ? body.model : '-';
      if (!cfg.allowedModels.includes(model)) {
        status = 400;
        return fail(res, 400, 'model_not_allowed', `Model is not available. Allowed: ${cfg.allowedModels.join(', ')}.`);
      }
      if (cfg.globalDailyTokenBudget > 0 && store.usedAllToday(now()) >= cfg.globalDailyTokenBudget) {
        status = 429;
        audit('budget.exhausted', { userId, budget: cfg.globalDailyTokenBudget }, { throttle: true });
        const resetsAt = windows(now()).dayResetsAt;
        return fail(res, 429, 'budget_exhausted', `The service's daily model budget is used up for everyone. It resets at ${new Date(resetsAt).toISOString()}.`, { 'retry-after': String(Math.max(1, Math.ceil((resetsAt - now()) / 1000))) });
      }
      if (scanId !== null) {
        // A scan instance: its job budget and its owner's daily scan allowance, never the owner's own allowance.
        const retry = () => ({ 'retry-after': String(Math.max(1, Math.ceil((windows(now()).dayResetsAt - now()) / 1000))) });
        const jobCap = jobBudget(scanId);
        if (jobCap > 0 && store.scanJobUsed(scanId) >= jobCap) {
          status = 429;
          audit('scan.job_budget', { userId, sandboxId: scanId, budget: jobCap }, { throttle: true });
          return fail(res, 429, 'budget_exhausted', 'This scan has used its token budget.', { 'retry-after': '86400' });
        }
        const sr = scanReport(store.scanUsedToday(userId, now()), cfg, now());
        if (sr.exhausted) {
          status = 429;
          audit('scan.quota', { userId, used: sr.used, limit: sr.limit }, { throttle: true });
          return fail(res, 429, 'budget_exhausted', `Your scans have used their daily token allowance (${sr.used} of ${sr.limit}). It resets at ${sr.resetsAt}.`, retry());
        }
      } else {
        const report = usageReport(userId, store.used(userId, now()), cfg, now());
        if (report.exhausted) {
          status = 429;
          audit('quota.hit', { userId, window: report.blockedBy, used: report[report.blockedBy].used, limit: report[report.blockedBy].limit }, { throttle: true });
          const resetsAt = Date.parse(report[report.blockedBy].resetsAt);
          return fail(res, 429, 'quota_exceeded', quotaMessage(report), { 'retry-after': String(Math.max(1, Math.ceil((resetsAt - now()) / 1000))) });
        }
      }

      // One call must not overshoot the quota by much: cap output, and make streams report usage.
      const cap = cfg.maxOutputTokens;
      if (cap > 0) {
        const key = body.max_completion_tokens !== undefined ? 'max_completion_tokens' : 'max_tokens';
        body[key] = Number.isFinite(body[key]) && body[key] > 0 ? Math.min(body[key], cap) : cap;
      }
      // Some upstream models (e.g. OpenRouter free) require reasoning and reject requests that disable it.
      if (body.reasoning && typeof body.reasoning === 'object' && (body.reasoning.enabled === false || body.reasoning.effort === 'none')) delete body.reasoning;
      if (body.reasoning_effort === 'none') delete body.reasoning_effort;
      if (body.stream === true) body.stream_options = { ...(typeof body.stream_options === 'object' ? body.stream_options : {}), include_usage: true };
      const payload = JSON.stringify(body);

      res.on('close', () => {
        if (!res.writableFinished) ctrl.abort();
      });
      let upstream;
      try {
        upstream = await fetchImpl(`${cfg.upstreamBaseUrl}/chat/completions`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: body.stream === true ? 'text/event-stream' : 'application/json',
            authorization: `Bearer ${cfg.upstreamApiKey}`,
          },
          body: payload,
          signal: AbortSignal.any([ctrl.signal, AbortSignal.timeout(cfg.upstreamTimeoutSeconds * 1000)]),
        });
      } catch (e) {
        const timedOut = e?.name === 'TimeoutError';
        status = timedOut ? 504 : 502;
        log(JSON.stringify({ ev: 'upstream_error', user: userId, error: e?.name ?? 'Error' }));
        return fail(res, status, timedOut ? 'upstream_timeout' : 'upstream_unavailable', timedOut ? 'The model provider timed out.' : 'The model provider is unavailable.');
      }
      if (upstream.status === 401 || upstream.status === 403) {
        upstream.body?.cancel().catch(() => {});
        status = 502;
        log(JSON.stringify({ ev: 'upstream_rejected_credentials', user: userId, upstreamStatus: upstream.status }));
        return fail(res, 502, 'upstream_auth_failed', 'The model provider rejected the service credentials.');
      }

      status = upstream.status;
      const type = upstream.headers.get('content-type') ?? 'application/json';
      const headers = { 'content-type': type, 'cache-control': 'no-store' };
      const retryAfter = upstream.headers.get('retry-after');
      if (retryAfter) headers['retry-after'] = retryAfter;
      res.writeHead(status, headers);

      const sse = type.includes('text/event-stream');
      const scanner = new SseUsageScanner();
      const parts = [];
      let outBytes = 0;
      try {
        for await (const chunk of upstream.body ?? []) {
          outBytes += chunk.length;
          if (sse) scanner.feed(chunk);
          else if (outBytes <= 16 * 1024 * 1024) parts.push(chunk);
          if (!res.write(chunk)) await new Promise((r) => res.once('drain', r).once('close', r));
        }
        res.end();
      } catch {
        res.destroy(); // client went away or the upstream stream broke; charge for what was produced
      }
      if (status < 200 || status >= 300) return;
      if (sse) {
        scanner.end();
        usage = scanner.usage;
      } else {
        try {
          usage = usageOf(JSON.parse(Buffer.concat(parts).toString()));
        } catch {
          usage = null;
        }
      }
      if (!usage) {
        // Provider omitted usage: charge a conservative byte-based estimate rather than nothing.
        usage = { input: Math.ceil(raw.length / 4), output: Math.ceil(outBytes / 4) };
        estimated = true;
      }
    } finally {
      lease.release();
      activity.end(userId, now());
      if (usage) store.record(userId, usage, now(), scanId);
      log(
        JSON.stringify({
          ev: 'llm',
          user: userId,
          ...(scanId !== null ? { scan: scanId } : {}),
          model,
          status,
          input: usage?.input ?? 0,
          output: usage?.output ?? 0,
          estimated,
          ms: now() - started,
        }),
      );
    }
  }

  async function handle(req, res) {
    // Parsed inside the guard: a request target that is not a valid URL ("//[") threw here, outside any try, and ended the process,
    // which any sandbox could do to every user (docs/security-review.md, SEC-01).
    let path;
    try {
      path = new URL(req.url, 'http://x').pathname;
    } catch {
      return fail(res, 400, 'bad_request', 'Bad request.');
    }
    try {
      if (path === '/healthz') return sendJson(res, 200, { ok: true });
      if (path !== '/v1/chat/completions' && path !== '/v1/models') return fail(res, 404, 'not_found', 'Not found.');

      const who = store.authByToken(bearer(req));
      const userId = who?.userId ?? null;
      if (userId === null) return fail(res, 401, 'invalid_api_key', 'Invalid or revoked API token.');
      if (path === '/v1/models' && req.method === 'GET') {
        return sendJson(res, 200, { object: 'list', data: cfg.allowedModels.map((id) => ({ id, object: 'model', owned_by: 'dsh-cloud' })) });
      }
      if (path === '/v1/chat/completions' && req.method === 'POST') return await chat(req, res, userId, who.scan ? who.sandboxId : null);
      return fail(res, 405, 'method_not_allowed', 'Method not allowed.', { allow: path === '/v1/models' ? 'GET' : 'POST' });
    } catch (e) {
      log(JSON.stringify({ ev: 'error', error: e?.message ?? String(e) }));
      if (!res.headersSent) fail(res, 500, 'internal_error', 'Internal error.');
      else res.destroy();
    }
  }

  async function handleAdmin(req, res) {
    let path;
    try {
      path = new URL(req.url, 'http://x').pathname;
    } catch {
      return sendJson(res, 400, { error: 'bad_request' });
    }
    try {
      return await admin(req, res, path);
    } catch (e) {
      log(JSON.stringify({ ev: 'error', error: e?.message ?? String(e) }));
      if (!res.headersSent) fail(res, 500, 'internal_error', 'Internal error.');
      else res.destroy();
    }
  }

  return { user: http.createServer(handle), admin: http.createServer(handleAdmin) };
}
