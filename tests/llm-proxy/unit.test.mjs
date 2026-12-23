// llm-proxy unit tests: the real proxy server in-process against a fake upstream. No Docker needed.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../../llm-proxy/src/config.js';
import { UsageStore } from '../../llm-proxy/src/db.js';
import { DatabaseSync } from 'node:sqlite';
import { Limiter } from '../../llm-proxy/src/limits.js';
import { POLICIES, createPolicies, crossCheck, policyOf, validate } from '../../llm-proxy/src/policy.js';
import { windows } from '../../llm-proxy/src/quota.js';
import { createProxy } from '../../llm-proxy/src/server.js';
import { SseUsageScanner, usageOf } from '../../llm-proxy/src/usage-parse.js';

const REAL_KEY = 'sk-REAL-upstream-key-do-not-leak';
const ADMIN = 'admin-secret-01234567890';
const MODEL = 'test/model';

const baseEnv = (extra = {}) => ({
  UPSTREAM_API_KEY: REAL_KEY,
  ADMIN_SECRET: ADMIN,
  ALLOWED_MODELS: MODEL,
  ...extra,
});

/** Fake provider. `behavior(req, body)` returns {status, json} | {sse: [lines]} | {hang: true}. */
async function fakeUpstream(behavior) {
  const calls = [];
  const srv = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString() || '{}');
    calls.push({ url: req.url, auth: req.headers.authorization, body });
    const r = behavior(req, body);
    if (r.hang) return; // never answers
    if (r.sse) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const line of r.sse) res.write(line);
      return res.end();
    }
    res.writeHead(r.status ?? 200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(r.json));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return { calls, url: `http://127.0.0.1:${srv.address().port}/v1`, close: () => srv.closeAllConnections() || srv.close() };
}

const ok = (p = 10, c = 20) => ({ json: { id: 'x', choices: [{ message: { content: 'hi' } }], usage: { prompt_tokens: p, completion_tokens: c } } });

async function harness({ env = {}, upstream = () => ok(), now } = {}) {
  const up = await fakeUpstream(upstream);
  const logs = [];
  const cfg = loadConfig(baseEnv({ UPSTREAM_BASE_URL: up.url, ...env }));
  const store = new UsageStore(':memory:');
  const { user: server, admin } = createProxy({ cfg, store, log: (m) => logs.push(m), now });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const sockDir = mkdtempSync(join(tmpdir(), 'llm-admin-'));
  const socketPath = join(sockDir, 'admin.sock');
  await new Promise((r) => admin.listen(socketPath, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (path, { token, method = 'POST', body, headers = {} } = {}) =>
    fetch(base + path, {
      method,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    });
  const chat = (token, extra = {}) => call('/v1/chat/completions', { token, body: { model: MODEL, messages: [{ role: 'user', content: 'hello' }], ...extra } });
  /** Admin API: only over the unix socket. Returns a fetch-like { status, json() }. */
  const adminCall = (path, method = 'GET', body, token = ADMIN) =>
    new Promise((resolve, reject) => {
      const data = body === undefined ? undefined : JSON.stringify(body);
      const req = http.request({ socketPath, path, method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(data ? { 'content-type': 'application/json' } : {}) } }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, json: async () => JSON.parse(Buffer.concat(chunks).toString()) }));
      });
      req.on('error', reject);
      req.end(data);
    });
  return {
    up, logs, cfg, store, call, chat, adminCall, socketPath,
    close: async () => {
      server.closeAllConnections();
      admin.closeAllConnections();
      await new Promise((r) => server.close(r));
      await new Promise((r) => admin.close(r));
      rmSync(sockDir, { recursive: true, force: true });
      up.close();
    },
  };
}

test('config: refuses to start without key, admin secret or model allowlist', () => {
  assert.throws(() => loadConfig({}), /UPSTREAM_API_KEY/);
  assert.throws(() => loadConfig({ UPSTREAM_API_KEY: 'k' }), /ADMIN_SECRET/);
  assert.throws(() => loadConfig({ UPSTREAM_API_KEY: 'k', ADMIN_SECRET: 'short' }), /ADMIN_SECRET must be at least 24 characters/);
  assert.throws(() => loadConfig({ UPSTREAM_API_KEY: 'k', ADMIN_SECRET: ADMIN }), /ALLOWED_MODELS/);
  assert.throws(() => loadConfig(baseEnv({ DAILY_TOKEN_QUOTA: '-5' })), /DAILY_TOKEN_QUOTA/);
  const c = loadConfig(baseEnv({ UPSTREAM_BASE_URL: 'https://x.example/v1///', ALLOWED_MODELS: 'a, b' }));
  assert.equal(c.upstreamBaseUrl, 'https://x.example/v1');
  assert.deepEqual(c.allowedModels, ['a', 'b']);
});

test('store: tokens are hashed, rotation and revocation invalidate, users never share', () => {
  const s = new UsageStore(':memory:');
  const t1 = s.issueToken(1);
  const t2 = s.issueToken(2);
  assert.equal(s.userByToken(t1), 1);
  assert.equal(s.userByToken(t2), 2);
  assert.equal(s.userByToken('nope'), null);
  assert.equal(s.userByToken(null), null);
  const rows = s.db.prepare('SELECT token_hash FROM tokens').all();
  assert.ok(rows.every((r) => r.token_hash !== t1 && r.token_hash !== t2 && !r.token_hash.includes(t1)), 'plaintext never stored');
  const t1b = s.issueToken(1);
  assert.equal(s.userByToken(t1), null, 'rotation invalidates the old token');
  assert.equal(s.userByToken(t1b), 1);
  s.revoke(1);
  assert.equal(s.userByToken(t1b), null);
  assert.equal(s.userByToken(t2), 2, 'revoking one user leaves others');
  assert.notEqual(s.issueToken(1), t1b, 'reissue after revoke works');
});

test('store: usage accumulates per user and rolls over at UTC day and month boundaries', () => {
  const s = new UsageStore(':memory:');
  const d1 = Date.UTC(2026, 0, 31, 23, 59, 0);
  s.record(1, { input: 5, output: 7 }, d1);
  s.record(1, { input: 1, output: 1 }, d1);
  s.record(2, { input: 100, output: 0 }, d1);
  assert.deepEqual(s.used(1, d1), { day: 14, month: 14 });
  assert.deepEqual(s.used(2, d1), { day: 100, month: 100 });
  const d2 = Date.UTC(2026, 1, 1, 0, 1, 0); // next day, next month
  assert.deepEqual(s.used(1, d2), { day: 0, month: 0 });
  s.record(1, { input: 3, output: 0 }, d2);
  assert.deepEqual(s.used(1, d2), { day: 3, month: 3 });
  const d3 = Date.UTC(2026, 0, 31, 12, 0, 0);
  assert.deepEqual(s.used(1, d3), { day: 14, month: 14 }, 'January is untouched');
  const w = windows(d1);
  assert.equal(w.dayResetsAt, Date.UTC(2026, 1, 1));
  assert.equal(w.monthResetsAt, Date.UTC(2026, 1, 1));
  assert.equal(windows(Date.UTC(2026, 11, 31, 1)).monthResetsAt, Date.UTC(2027, 0, 1), 'December rolls into next year');
});

test('Limiter: per-minute window, concurrency cap, release, and per-user isolation', () => {
  let t = 0;
  const l = new Limiter({ perMinute: 3, maxConcurrent: 2, now: () => t });
  const a = l.acquire(1);
  const b = l.acquire(1);
  assert.ok(a.ok && b.ok);
  const c = l.acquire(1);
  assert.equal(c.reason, 'concurrency');
  assert.ok(l.acquire(2).ok, 'other user unaffected');
  a.release();
  a.release(); // idempotent
  const d = l.acquire(1);
  assert.ok(d.ok);
  d.release();
  b.release();
  const e = l.acquire(1);
  assert.equal(e.ok, false);
  assert.equal(e.reason, 'rate');
  assert.ok(e.retryAfter >= 1 && e.retryAfter <= 60);
  t = 61_000;
  assert.ok(l.acquire(1).ok, 'window slides');
});

test('usage parsing: JSON shapes and SSE across chunk boundaries', () => {
  assert.deepEqual(usageOf({ usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 } }), { input: 3, output: 4 });
  assert.deepEqual(usageOf({ usage: { input_tokens: 1, output_tokens: 2 } }), { input: 1, output: 2 });
  assert.equal(usageOf({}), null);
  assert.equal(usageOf({ usage: { prompt_tokens: -1, completion_tokens: 2 } }), null);
  assert.equal(usageOf({ usage: { prompt_tokens: 'x', completion_tokens: 2 } }), null);
  const sc = new SseUsageScanner();
  const text = 'data: {"choices":[{"delta":{"content":"a"}}]}\r\n\r\n: keep-alive\n\ndata: {"choices":[],"usage":{"prompt_tokens":9,"completion_tokens":11}}\n\ndata: [DONE]\n\n';
  const bytes = Buffer.from(text);
  for (let i = 0; i < bytes.length; i += 7) sc.feed(bytes.subarray(i, i + 7)); // split mid-line and mid-token
  sc.end();
  assert.deepEqual(sc.usage, { input: 9, output: 11 });
});

test('auth: missing, malformed, unknown, revoked and admin-secret tokens are all refused', async () => {
  const h = await harness();
  try {
    const token = h.store.issueToken(1);
    assert.equal((await h.chat(undefined)).status, 401);
    assert.equal((await h.chat('garbage')).status, 401);
    assert.equal((await h.call('/v1/chat/completions', { headers: { authorization: token }, body: {} })).status, 401, 'needs Bearer scheme');
    assert.equal((await h.chat(ADMIN)).status, 401, 'admin secret is not a user token');
    assert.equal((await h.call('/v1/models', { method: 'GET' })).status, 401);
    assert.equal((await h.chat(token)).status, 200);
    h.store.revoke(1);
    const r = await h.chat(token);
    assert.equal(r.status, 401);
    assert.equal((await r.json()).error.code, 'invalid_api_key');
    assert.equal(h.up.calls.length, 1, 'refused calls never reach the provider');
  } finally {
    await h.close();
  }
});

test('passthrough swaps in the real key, drops client headers, and never leaks the key back', async () => {
  const h = await harness();
  try {
    const token = h.store.issueToken(7);
    const r = await h.chat(token, { temperature: 0.2 });
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.equal(body.choices[0].message.content, 'hi');
    assert.equal(h.up.calls[0].auth, `Bearer ${REAL_KEY}`);
    assert.equal(h.up.calls[0].url, '/v1/chat/completions');
    assert.equal(h.up.calls[0].body.temperature, 0.2, 'other parameters pass through');
    assert.ok(![...r.headers.values()].some((v) => v.includes(REAL_KEY)));
    // Provider errors carry through; provider credential failures are masked.
    h.up.calls.length = 0;
  } finally {
    await h.close();
  }
});

test('upstream credential rejection and outages become generic gateway errors (no upstream detail)', async () => {
  let mode = 'auth';
  const h = await harness({ upstream: () => (mode === 'auth' ? { status: 401, json: { error: { message: `bad key ${REAL_KEY}` } } } : { status: 429, json: { error: { message: 'provider busy' } } }) });
  try {
    const token = h.store.issueToken(1);
    const r = await h.chat(token);
    assert.equal(r.status, 502);
    const text = await r.text();
    assert.ok(!text.includes(REAL_KEY));
    assert.match(text, /upstream_auth_failed/);
    mode = 'busy';
    const busy = await h.chat(token);
    assert.equal(busy.status, 429, 'provider rate limits are passed through');
    assert.equal(h.store.used(1).day, 0, 'failed calls are not charged');
  } finally {
    await h.close();
  }
  const down = await harness({ env: { UPSTREAM_BASE_URL: 'http://127.0.0.1:1/v1' } });
  try {
    const token = down.store.issueToken(1);
    const r = await down.chat(token);
    assert.equal(r.status, 502);
    assert.equal((await r.json()).error.code, 'upstream_unavailable');
  } finally {
    await down.close();
  }
});

test('metering: JSON usage is charged to the calling user only', async () => {
  const h = await harness({ upstream: () => ok(10, 20) });
  try {
    const a = h.store.issueToken(1);
    const b = h.store.issueToken(2);
    await (await h.chat(a)).text();
    await (await h.chat(a)).text();
    await (await h.chat(b)).text();
    assert.equal(h.store.used(1).day, 60);
    assert.equal(h.store.used(2).day, 30);
    assert.equal(h.store.used(3).day, 0);
    const line = JSON.parse(h.logs.find((l) => l.includes('"ev":"llm"')));
    assert.deepEqual([line.user, line.model, line.status, line.input, line.output, line.estimated], [1, MODEL, 200, 10, 20, false]);
  } finally {
    await h.close();
  }
});

test('streaming: SSE is forwarded unchanged, include_usage is requested, usage is charged', async () => {
  const sse = [
    'data: {"choices":[{"delta":{"content":"he"}}]}\n\n',
    'data: {"choices":[{"delta":{"content":"llo"}}]}\n\n',
    'data: {"choices":[],"usage":{"prompt_tokens":12,"completion_tokens":34}}\n\n',
    'data: [DONE]\n\n',
  ];
  const h = await harness({ upstream: () => ({ sse }) });
  try {
    const token = h.store.issueToken(1);
    const r = await h.chat(token, { stream: true });
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-type'), /text\/event-stream/);
    assert.equal(await r.text(), sse.join(''));
    assert.equal(h.up.calls[0].body.stream_options.include_usage, true);
    assert.equal(h.store.used(1).day, 46);
  } finally {
    await h.close();
  }
});

test('missing provider usage is charged a byte-based estimate, flagged as estimated', async () => {
  const h = await harness({ upstream: () => ({ json: { choices: [{ message: { content: 'x'.repeat(400) } }] } }) });
  try {
    const token = h.store.issueToken(1);
    await (await h.chat(token)).text();
    const used = h.store.used(1).day;
    assert.ok(used > 100, `estimate should be conservative, got ${used}`);
    assert.equal(JSON.parse(h.logs.find((l) => l.includes('"ev":"llm"'))).estimated, true);
  } finally {
    await h.close();
  }
});

test('client disconnect mid-stream aborts upstream and still records usage', async () => {
  const srvCalls = [];
  const up = http.createServer((req, res) => {
    srvCalls.push(1);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n');
    // never ends
  });
  await new Promise((r) => up.listen(0, '127.0.0.1', r));
  const cfg = loadConfig(baseEnv({ UPSTREAM_BASE_URL: `http://127.0.0.1:${up.address().port}/v1` }));
  const store = new UsageStore(':memory:');
  const logs = [];
  const { user: server } = createProxy({ cfg, store, log: (m) => logs.push(m) });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const token = store.issueToken(1);
    const ctrl = new AbortController();
    const r = await fetch(`http://127.0.0.1:${server.address().port}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: MODEL, stream: true, messages: [] }),
      signal: ctrl.signal,
    });
    const reader = r.body.getReader();
    await reader.read();
    ctrl.abort();
    const deadline = Date.now() + 5000;
    while (store.used(1).day === 0 && Date.now() < deadline) await new Promise((x) => setTimeout(x, 50));
    assert.ok(store.used(1).day > 0, 'partial output is charged');
  } finally {
    server.closeAllConnections();
    up.closeAllConnections();
    server.close();
    up.close();
  }
});

test('quota: daily cap blocks with 429 before any upstream call; other users and later days are fine', async () => {
  let t = Date.UTC(2026, 5, 10, 12, 0, 0);
  const h = await harness({ env: { DAILY_TOKEN_QUOTA: '100', MONTHLY_TOKEN_QUOTA: '0' }, upstream: () => ok(10, 20), now: () => t });
  try {
    const a = h.store.issueToken(1);
    const b = h.store.issueToken(2);
    for (let i = 0; i < 4; i++) assert.equal((await h.chat(a)).status, 200, `call ${i}`); // 120 tokens
    h.up.calls.length = 0;
    const blocked = await h.chat(a);
    assert.equal(blocked.status, 429);
    const err = (await blocked.json()).error;
    assert.equal(err.code, 'quota_exceeded');
    assert.match(err.message, /daily token allowance \(120 of 100\)/);
    assert.match(err.message, /resets at 2026-06-11T00:00:00\.000Z/);
    assert.equal(Number(blocked.headers.get('retry-after')), 12 * 3600);
    assert.equal(h.up.calls.length, 0, 'no provider call once the quota is exhausted');
    assert.equal((await h.chat(b)).status, 200, 'another user is unaffected');
    t += 13 * 3600 * 1000; // next UTC day
    assert.equal((await h.chat(a)).status, 200, 'quota resets with the day');
  } finally {
    await h.close();
  }
});

test('quota: monthly cap applies across days and 0 means unlimited', async () => {
  let t = Date.UTC(2026, 5, 10, 12, 0, 0);
  const h = await harness({ env: { DAILY_TOKEN_QUOTA: '0', MONTHLY_TOKEN_QUOTA: '50' }, upstream: () => ok(10, 20), now: () => t });
  try {
    const a = h.store.issueToken(1);
    assert.equal((await h.chat(a)).status, 200);
    assert.equal((await h.chat(a)).status, 200); // 60 >= 50
    t += 24 * 3600 * 1000;
    const r = await h.chat(a);
    assert.equal(r.status, 429);
    assert.match((await r.json()).error.message, /monthly token allowance/);
    t = Date.UTC(2026, 6, 1, 0, 0, 1);
    assert.equal((await h.chat(a)).status, 200, 'new month');
  } finally {
    await h.close();
  }
  const free = await harness({ env: { DAILY_TOKEN_QUOTA: '0', MONTHLY_TOKEN_QUOTA: '0' } });
  try {
    const a = free.store.issueToken(1);
    for (let i = 0; i < 5; i++) assert.equal((await free.chat(a)).status, 200);
  } finally {
    await free.close();
  }
});

test('rate limit: 429 with Retry-After, no provider call, not charged', async () => {
  const h = await harness({ env: { RATE_LIMIT_PER_MINUTE: '2' } });
  try {
    const a = h.store.issueToken(1);
    assert.equal((await h.chat(a)).status, 200);
    assert.equal((await h.chat(a)).status, 200);
    const r = await h.chat(a);
    assert.equal(r.status, 429);
    assert.equal((await r.json()).error.code, 'rate_limited');
    assert.ok(Number(r.headers.get('retry-after')) >= 1);
    assert.equal(h.up.calls.length, 2);
    assert.equal(h.store.used(1).day, 60);
    assert.equal((await h.chat(h.store.issueToken(2))).status, 200, 'per-user limit');
  } finally {
    await h.close();
  }
});

test('concurrency limit: extra in-flight requests are refused while others are running', async () => {
  let release;
  const gate = new Promise((r) => (release = r));
  const up = http.createServer(async (req, res) => {
    for await (const _ of req);
    await gate;
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(ok().json));
  });
  await new Promise((r) => up.listen(0, '127.0.0.1', r));
  const cfg = loadConfig(baseEnv({ UPSTREAM_BASE_URL: `http://127.0.0.1:${up.address().port}/v1`, MAX_CONCURRENT: '1', LIMIT_WAIT_SECONDS: '0' }));
  const store = new UsageStore(':memory:');
  const { user: server } = createProxy({ cfg, store, log: () => {} });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const call = (token) =>
    fetch(`http://127.0.0.1:${server.address().port}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: MODEL, messages: [] }),
    });
  try {
    const token = store.issueToken(1);
    const first = call(token);
    await new Promise((r) => setTimeout(r, 200));
    assert.equal((await call(token)).status, 429);
    release();
    assert.equal((await first).status, 200);
    assert.equal((await call(token)).status, 200, 'slot freed');
  } finally {
    release();
    server.closeAllConnections();
    up.closeAllConnections();
    server.close();
    up.close();
  }
});

/** A proxy over a fake provider whose answers wait on a gate, for the tests of waiting for a slot. */
async function gatedProxy(env) {
  let release;
  let gate = new Promise((r) => (release = r));
  const up = http.createServer(async (req, res) => {
    for await (const _ of req);
    await gate;
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(ok().json));
  });
  await new Promise((r) => up.listen(0, '127.0.0.1', r));
  const cfg = loadConfig(baseEnv({ UPSTREAM_BASE_URL: `http://127.0.0.1:${up.address().port}/v1`, ...env }));
  const store = new UsageStore(':memory:');
  const { user: server } = createProxy({ cfg, store, log: () => {} });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    store,
    token: store.issueToken(1),
    open: () => release(),
    call(token, signal) {
      return fetch(`http://127.0.0.1:${server.address().port}/v1/chat/completions`, {
        method: 'POST',
        signal,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: MODEL, messages: [] }),
      });
    },
    async close() {
      release();
      server.closeAllConnections();
      up.closeAllConnections();
      server.close();
      up.close();
    },
  };
}

test('concurrency limit: a request waits for a free slot instead of being refused, then succeeds', async () => {
  const h = await gatedProxy({ MAX_CONCURRENT: '1', LIMIT_WAIT_SECONDS: '10' });
  try {
    const first = h.call(h.token);
    await new Promise((r) => setTimeout(r, 200));
    const second = h.call(h.token); // would have been 429 "Too many requests in flight" before
    await new Promise((r) => setTimeout(r, 400));
    h.open();
    assert.equal((await first).status, 200);
    assert.equal((await second).status, 200, 'it waited for the slot');
  } finally {
    await h.close();
  }
});

test('concurrency limit: the wait is bounded, then the request gets 429 with Retry-After', async () => {
  const h = await gatedProxy({ MAX_CONCURRENT: '1', LIMIT_WAIT_SECONDS: '1' });
  try {
    const first = h.call(h.token);
    await new Promise((r) => setTimeout(r, 200));
    const started = Date.now();
    const r = await h.call(h.token);
    assert.equal(r.status, 429);
    assert.equal((await r.json()).error.message, 'Too many requests in flight.');
    assert.ok(Date.now() - started >= 800, 'it waited about the configured time');
    h.open();
    await first;
  } finally {
    await h.close();
  }
});

test('concurrency limit: a client that leaves while waiting does not take the slot', async () => {
  const h = await gatedProxy({ MAX_CONCURRENT: '1', LIMIT_WAIT_SECONDS: '10' });
  try {
    const first = h.call(h.token);
    await new Promise((r) => setTimeout(r, 200));
    const ctrl = new AbortController();
    const waiting = h.call(h.token, ctrl.signal).catch((e) => e.name);
    await new Promise((r) => setTimeout(r, 300));
    ctrl.abort();
    assert.equal(await waiting, 'AbortError');
    h.open();
    assert.equal((await first).status, 200);
    assert.equal((await h.call(h.token)).status, 200, 'the abandoned request did not keep the slot');
  } finally {
    await h.close();
  }
});

test('rate limit: a per-minute window that reopens later than the wait allows is refused at once', async () => {
  const h = await gatedProxy({ RATE_LIMIT_PER_MINUTE: '1', MAX_CONCURRENT: '0', LIMIT_WAIT_SECONDS: '5' });
  try {
    h.open();
    assert.equal((await h.call(h.token)).status, 200);
    const started = Date.now();
    const r = await h.call(h.token);
    assert.equal(r.status, 429);
    assert.ok(Date.now() - started < 1000, 'no pointless wait');
    assert.ok(Number(r.headers.get('retry-after')) >= 1);
  } finally {
    await h.close();
  }
});

test('guards: model allowlist, output-token clamp, body size, invalid JSON, unknown routes', async () => {
  const h = await harness({ env: { MAX_OUTPUT_TOKENS: '1000', MAX_BODY_BYTES: '2000' } });
  try {
    const a = h.store.issueToken(1);
    const wrong = await h.chat(a, { model: 'expensive/model' });
    assert.equal(wrong.status, 400);
    assert.equal((await wrong.json()).error.code, 'model_not_allowed');
    assert.equal(h.up.calls.length, 0);

    await (await h.chat(a)).text();
    assert.equal(h.up.calls.at(-1).body.max_tokens, 1000, 'cap is applied when absent');
    await (await h.chat(a, { max_tokens: 50 })).text();
    assert.equal(h.up.calls.at(-1).body.max_tokens, 50, 'smaller request is kept');
    await (await h.chat(a, { max_tokens: 999999 })).text();
    assert.equal(h.up.calls.at(-1).body.max_tokens, 1000, 'larger request is clamped');
    await (await h.chat(a, { max_completion_tokens: 999999 })).text();
    assert.equal(h.up.calls.at(-1).body.max_completion_tokens, 1000);

    const big = await h.call('/v1/chat/completions', { token: a, body: JSON.stringify({ model: MODEL, pad: 'x'.repeat(5000) }) });
    assert.equal(big.status, 413);
    assert.equal((await h.call('/v1/chat/completions', { token: a, body: '{not json' })).status, 400);
    assert.equal((await h.call('/v1/chat/completions', { token: a, body: '[]' })).status, 400);
    assert.equal((await h.call('/v1/embeddings', { token: a, body: {} })).status, 404, 'only chat and models are exposed');
    assert.equal((await h.call('/v1/chat/completions', { token: a, method: 'GET' })).status, 405);
    const models = await (await h.call('/v1/models', { token: a, method: 'GET' })).json();
    assert.deepEqual(models.data.map((m) => m.id), [MODEL]);
  } finally {
    await h.close();
  }
});

test('the user listener has no admin routes, even for a caller holding the admin secret; the admin socket is private', async () => {
  const h = await harness();
  try {
    const token = h.store.issueToken(1);
    for (const [method, path, body] of [['GET', '/admin/usage/1'], ['GET', '/admin/usage'], ['GET', '/admin/stats?days=7'], ['GET', '/admin/policy'], ['PUT', '/admin/policy/dailyTokenQuota', { value: 5000 }], ['DELETE', '/admin/policy/dailyTokenQuota'], ['POST', '/admin/tokens', { userId: 1 }], ['DELETE', '/admin/tokens/1'], ['GET', '/admin']]) {
      for (const bearer of [ADMIN, token, undefined]) {
        const r = await h.call(path, { token: bearer, method, body });
        assert.equal(r.status, 404, `${method} ${path} with ${bearer === ADMIN ? 'admin secret' : bearer ? 'user token' : 'no auth'}`);
      }
    }
    assert.equal(h.store.userByToken(token), 1, 'a refused DELETE must not revoke anything');
    assert.equal(statSync(h.socketPath).isSocket(), true);
    // The admin server serves only admin routes: no model traffic and no healthz on it.
    assert.equal((await h.adminCall('/v1/models')).status, 404);
    assert.equal((await h.adminCall('/v1/chat/completions', 'POST', {})).status, 404);
  } finally {
    await h.close();
  }
});

test('config: the admin socket path is configurable and there is no admin TCP port setting', () => {
  assert.equal(loadConfig(baseEnv()).adminSocket, '/run/llm-admin/admin.sock');
  assert.equal(loadConfig(baseEnv({ ADMIN_SOCKET: '/tmp/x.sock' })).adminSocket, '/tmp/x.sock');
  assert.ok(!Object.keys(loadConfig(baseEnv())).some((k) => /adminPort|adminHost/i.test(k)));
});

test('admin API: requires the secret; issue, rotate, revoke and usage report', async () => {
  const h = await harness({ env: { DAILY_TOKEN_QUOTA: '100', MONTHLY_TOKEN_QUOTA: '1000' } });
  try {
    for (const bad of [null, 'wrong', 'x'.repeat(40)]) { // null = no Authorization header
      assert.equal((await h.adminCall('/admin/tokens', 'POST', { userId: 1 }, bad)).status, 401);
      assert.equal((await h.adminCall('/admin/usage/1', 'GET', undefined, bad)).status, 401);
      assert.equal((await h.adminCall('/admin/tokens/1', 'DELETE', undefined, bad)).status, 401);
    }
    const first = (await (await h.adminCall('/admin/tokens', 'POST', { userId: 5 })).json()).token;
    assert.match(first, /^dshu_/);
    assert.equal((await h.chat(first)).status, 200);
    const second = (await (await h.adminCall('/admin/tokens', 'POST', { userId: 5 })).json()).token;
    assert.notEqual(first, second);
    assert.equal((await h.chat(first)).status, 401, 'rotation revokes the old token');
    assert.equal((await h.chat(second)).status, 200);
    const usage = await (await h.adminCall('/admin/usage/5')).json();
    assert.equal(usage.userId, 5);
    assert.equal(usage.day.used, 60);
    assert.equal(usage.day.limit, 100);
    assert.equal(usage.month.limit, 1000);
    assert.equal(usage.exhausted, false);
    assert.equal((await (await h.adminCall('/admin/usage/6')).json()).day.used, 0);
    const all = await (await h.adminCall('/admin/usage')).json();
    assert.deepEqual(all.map((u) => u.userId), [5]);
    assert.equal((await h.adminCall('/admin/tokens/5', 'DELETE')).status, 204);
    assert.equal((await h.chat(second)).status, 401);
    assert.equal((await h.adminCall('/admin/tokens', 'POST', { userId: 'abc' })).status, 400);
    assert.equal((await h.adminCall('/admin/usage/abc')).status, 400);
    assert.equal((await h.adminCall('/admin/nope')).status, 404);
  } finally {
    await h.close();
  }
});

test('logs never contain the real key, user tokens, prompts or completions', async () => {
  const secretPrompt = 'PROMPT-SECRET-' + Math.random();
  const h = await harness({ upstream: () => ({ status: 401, json: { error: { message: REAL_KEY } } }) });
  try {
    const t = h.store.issueToken(1);
    await (await h.chat(t, { messages: [{ role: 'user', content: secretPrompt }] })).text();
    await (await h.chat('bad-token')).text();
    h.up.calls.length = 0;
    const joined = h.logs.join('\n');
    assert.ok(joined.length > 0);
    for (const needle of [REAL_KEY, t, secretPrompt, ADMIN]) assert.ok(!joined.includes(needle), `log leaked ${needle.slice(0, 12)}`);
  } finally {
    await h.close();
  }
});

test('global budget: once all users together use it up everyone gets 429 until the next UTC day; 0 disables it', async () => {
  let t = Date.UTC(2026, 5, 10, 12, 0, 0);
  const h = await harness({ env: { GLOBAL_DAILY_TOKEN_BUDGET: '90', DAILY_TOKEN_QUOTA: '0', MONTHLY_TOKEN_QUOTA: '0' }, upstream: () => ok(10, 20), now: () => t });
  try {
    const a = h.store.issueToken(1);
    const b = h.store.issueToken(2);
    const c = h.store.issueToken(3);
    assert.equal((await h.chat(a)).status, 200); // 30
    assert.equal((await h.chat(b)).status, 200); // 60
    assert.equal((await h.chat(c)).status, 200); // 90 reaches the budget
    h.up.calls.length = 0;
    for (const token of [a, b, c]) {
      const r = await h.chat(token);
      assert.equal(r.status, 429, 'every user, including one who used nothing yet');
      const err = (await r.json()).error;
      assert.equal(err.code, 'budget_exhausted');
      assert.match(err.message, /resets at 2026-06-11T00:00:00\.000Z/);
      assert.equal(Number(r.headers.get('retry-after')), 12 * 3600);
    }
    assert.equal(h.up.calls.length, 0, 'no provider call once the budget is gone');
    t += 13 * 3600 * 1000;
    assert.equal((await h.chat(a)).status, 200, 'budget resets with the day');
  } finally {
    await h.close();
  }
  const open = await harness({ env: { GLOBAL_DAILY_TOKEN_BUDGET: '0', DAILY_TOKEN_QUOTA: '0', MONTHLY_TOKEN_QUOTA: '0' }, upstream: () => ok(10, 20) });
  try {
    const a = open.store.issueToken(1);
    for (let i = 0; i < 5; i++) assert.equal((await open.chat(a)).status, 200);
  } finally {
    await open.close();
  }
});

test('audit: token issue/revoke, quota hits and budget hits are logged as JSON without content; repeats are throttled', async () => {
  let t = Date.UTC(2026, 5, 10, 12, 0, 0);
  const h = await harness({ env: { DAILY_TOKEN_QUOTA: '30', MONTHLY_TOKEN_QUOTA: '0', GLOBAL_DAILY_TOKEN_BUDGET: '1000' }, upstream: () => ok(10, 20), now: () => t });
  try {
    const issued = await (await h.adminCall('/admin/tokens', 'POST', { userId: 5 })).json();
    await h.adminCall('/admin/tokens/5', 'DELETE');
    const token = h.store.issueToken(6);
    assert.equal((await h.chat(token, { messages: [{ role: 'user', content: 'SECRET-PROMPT-TEXT' }] })).status, 200); // 30 = the quota
    for (let i = 0; i < 3; i++) assert.equal((await h.chat(token)).status, 429);
    const lines = h.logs.filter((l) => l.startsWith('audit ')).map((l) => JSON.parse(l.slice(6)));
    assert.deepEqual(lines.map((l) => l.event), ['token.issue', 'token.revoke', 'quota.hit'], 'three blocked requests, one audit line');
    assert.deepEqual({ userId: lines[2].userId, window: lines[2].window, used: lines[2].used, limit: lines[2].limit }, { userId: 6, window: 'day', used: 30, limit: 30 });
    const all = h.logs.join('\n');
    assert.ok(!all.includes(issued.token), 'token never logged');
    assert.ok(!all.includes('SECRET-PROMPT-TEXT'), 'prompt never logged');
    t += 11 * 60 * 1000; // past the throttle window, same UTC day
    await h.chat(token);
    assert.equal(h.logs.filter((l) => l.startsWith('audit ') && l.includes('quota.hit')).length, 2);
  } finally {
    await h.close();
  }
});

test('activity: the admin socket reports who has a model request in flight or finished recently; the user listener does not serve it', async () => {
  let t = Date.UTC(2026, 5, 10, 12, 0, 0);
  const h = await harness({ env: { DAILY_TOKEN_QUOTA: '0', MONTHLY_TOKEN_QUOTA: '0' }, upstream: () => ok(1, 1), now: () => t });
  try {
    const a = h.store.issueToken(1);
    const idle = await (await h.adminCall('/admin/activity')).json();
    assert.deepEqual(idle.users, [], 'nobody yet');
    assert.equal((await h.chat(a)).status, 200);
    const after = (await (await h.adminCall('/admin/activity')).json()).users;
    assert.equal(after.length, 1);
    assert.deepEqual({ userId: after[0].userId, inflight: after[0].inflight, lastAt: after[0].lastAt }, { userId: 1, inflight: 0, lastAt: new Date(t).toISOString() });
    t += 16 * 60 * 1000;
    assert.deepEqual((await (await h.adminCall('/admin/activity')).json()).users, [], 'forgotten after 15 minutes');
    assert.equal((await h.adminCall('/admin/activity', 'GET', undefined, null)).status, 401, 'needs the admin secret');
    assert.equal((await h.call('/admin/activity', { method: 'GET', token: a })).status, 404, 'not on the user listener');
  } finally {
    await h.close();
  }
});

test('activity: a request still waiting on the provider counts as in flight, and stops counting when it ends', async () => {
  const h = await harness({ env: { DAILY_TOKEN_QUOTA: '0', MONTHLY_TOKEN_QUOTA: '0' }, upstream: () => ({ hang: true }) });
  try {
    const a = h.store.issueToken(7);
    const pending = h.chat(a).catch(() => null);
    let inflight = 0;
    for (let i = 0; i < 50 && inflight === 0; i++) {
      await new Promise((r) => setTimeout(r, 20));
      inflight = (await (await h.adminCall('/admin/activity')).json()).users.find((u) => u.userId === 7)?.inflight ?? 0;
    }
    assert.equal(inflight, 1);
    await h.close();
    await pending;
  } catch (e) {
    await h.close().catch(() => {});
    throw e;
  }
});

test('admin usage includes the service-wide budget state, or null when there is no budget', async () => {
  let t = Date.UTC(2026, 5, 10, 12, 0, 0);
  const h = await harness({ env: { GLOBAL_DAILY_TOKEN_BUDGET: '60', DAILY_TOKEN_QUOTA: '0', MONTHLY_TOKEN_QUOTA: '0' }, upstream: () => ok(10, 20), now: () => t });
  try {
    const a = h.store.issueToken(1);
    let u = await (await h.adminCall('/admin/usage/1')).json();
    assert.deepEqual(u.global, { used: 0, limit: 60, exhausted: false, resetsAt: '2026-06-11T00:00:00.000Z' });
    await h.chat(a);
    await h.chat(a); // 60 tokens
    u = await (await h.adminCall('/admin/usage/1')).json();
    assert.equal(u.global.used, 60);
    assert.equal(u.global.exhausted, true);
    assert.equal(u.exhausted, false, "the user's own quota is a separate fact");
  } finally {
    await h.close();
  }
  const open = await harness({ env: { GLOBAL_DAILY_TOKEN_BUDGET: '0' } });
  try {
    assert.equal((await (await open.adminCall('/admin/usage/1')).json()).global, null);
  } finally {
    await open.close();
  }
});

test('stats: tokens, requests and users per day with zero days filled in, bounded, behind the admin secret', async () => {
  const h = await harness();
  try {
    const day = 86_400_000;
    const now = Date.UTC(2026, 10, 26, 12);
    h.store.record(1, { input: 30, output: 20 }, now);
    h.store.record(2, { input: 5, output: 5 }, now);
    h.store.record(1, { input: 100, output: 0 }, now - 2 * day);
    h.store.record(1, { input: 999, output: 1 }, now - 40 * day);
    const series = h.store.dailySeries(5, now);
    assert.deepEqual(series.map((d) => d.day), ['2026-11-22', '2026-11-23', '2026-11-24', '2026-11-25', '2026-11-26'], 'oldest first, ending today');
    assert.deepEqual(series[4], { day: '2026-11-26', tokens: 60, requests: 2, users: 2 });
    assert.deepEqual(series[2], { day: '2026-11-24', tokens: 100, requests: 1, users: 1 });
    assert.deepEqual(series[3], { day: '2026-11-25', tokens: 0, requests: 0, users: 0 }, 'a quiet day is a zero, not a gap');
    assert.equal(h.store.dailySeries(5, now).reduce((n, d) => n + d.tokens, 0), 160, 'older usage is outside the window');
    assert.equal(h.store.dailySeries(1000, now).length, 90, 'at most 90 days');
    assert.equal(h.store.dailySeries(-3, now).length, 1, 'a negative count is one day');
    assert.equal(h.store.dailySeries(Number.NaN, now).length, 14, 'not a number falls back to the default');
    const bad = await h.adminCall('/admin/stats', 'GET', undefined, 'wrong-secret');
    assert.equal(bad.status, 401);
    const ok = await (await h.adminCall('/admin/stats?days=3')).json();
    assert.equal(ok.days.length, 3);
    assert.ok('global' in ok);
  } finally {
    await h.close();
  }
});

// ---- admin-editable policies (P5-15) ----
test('policy validation: whole numbers inside the bounds; 0 only where it means "off" and only when confirmed', () => {
  const daily = policyOf('dailyTokenQuota');
  assert.deepEqual(validate(daily, 50_000), { ok: true, value: 50_000 });
  assert.deepEqual(validate(daily, ' 50000 '), { ok: true, value: 50_000 }, 'a number typed into a form');
  for (const bad of [-1, 1.5, 'abc', '', '1e6', '12 34', null, undefined, NaN, 'Infinity', 10 ** 13]) assert.equal(validate(daily, bad).ok, false, String(bad));
  assert.equal(validate(daily, 999).error, 'out_of_range');
  assert.equal(validate(daily, 10_000_000_001).error, 'out_of_range');
  assert.equal(validate(daily, 0).error, 'confirm_zero', 'turning a limit off needs a yes');
  assert.match(validate(daily, 0).message, /0 means unlimited/);
  assert.deepEqual(validate(daily, 0, { confirmed: true }), { ok: true, value: 0 });
  assert.equal(POLICIES.every((p) => p.min >= 1 && p.max > p.min && p.zero && p.label && p.description && p.applies && p.unit && p.group), true, 'every setting is described');
  assert.equal(crossCheck({ dailyTokenQuota: 1000, monthlyTokenQuota: 500 }) !== null, true, 'a month smaller than a day makes no sense');
  assert.equal(crossCheck({ dailyTokenQuota: 1000, monthlyTokenQuota: 0 }), null);
  assert.equal(crossCheck({ dailyTokenQuota: 0, monthlyTokenQuota: 500 }), null);
});

test('policies: the environment value is the default, overrides are stored, applied in place, survive a new start, and reset removes them', () => {
  const store = new UsageStore(':memory:');
  const cfg = loadConfig(baseEnv({ DAILY_TOKEN_QUOTA: '100000', MONTHLY_TOKEN_QUOTA: '2000000' }));
  const seen = [];
  const p = createPolicies({ cfg, store, onChange: (c) => seen.push(c.rateLimitPerMinute) });
  p.load();
  const row = (key) => p.list().find((x) => x.key === key);
  assert.deepEqual([row('dailyTokenQuota').value, row('dailyTokenQuota').default, row('dailyTokenQuota').source], [100000, 100000, 'default']);
  assert.deepEqual(p.set('dailyTokenQuota', 250_000), { ok: true, from: 100000, to: 250000 });
  assert.equal(cfg.dailyTokenQuota, 250_000, 'the running configuration changed in place');
  assert.deepEqual([row('dailyTokenQuota').source, row('dailyTokenQuota').default], ['admin', 100000]);
  assert.ok(row('dailyTokenQuota').updatedAt > 0);
  // A new start of the proxy with the same database and the same environment: the override is still there.
  const cfg2 = loadConfig(baseEnv({ DAILY_TOKEN_QUOTA: '100000', MONTHLY_TOKEN_QUOTA: '2000000' }));
  createPolicies({ cfg: cfg2, store }).load();
  assert.equal(cfg2.dailyTokenQuota, 250_000);
  assert.deepEqual(p.reset('dailyTokenQuota'), { ok: true, from: 250000, to: 100000 });
  assert.equal(cfg.dailyTokenQuota, 100000);
  assert.equal(row('dailyTokenQuota').source, 'default');
  assert.equal(store.policyOverrides().length, 0);
  // Refusals change nothing.
  for (const [key, value, error] of [['dailyTokenQuota', 5, 'out_of_range'], ['dailyTokenQuota', 'lots', 'not_a_number'], ['dailyTokenQuota', 0, 'confirm_zero'], ['monthlyTokenQuota', 90_000, 'conflict'], ['nope', 1, 'not_found']]) {
    const r = p.set(key, value);
    assert.deepEqual([r.ok, r.error], [false, error], `${key}=${value}`);
  }
  assert.equal(cfg.dailyTokenQuota, 100000);
  assert.equal(store.policyOverrides().length, 0, 'nothing was stored');
  assert.deepEqual(p.set('rateLimitPerMinute', 5), { ok: true, from: 60, to: 5 });
  assert.equal(seen.at(-1), 5, 'a part that copied a value is told');
  assert.equal(p.reset('nope').status, 404);
});

test('policies: a stored value that is not valid, or that conflicts, is ignored with a log line and the defaults apply', () => {
  const store = new UsageStore(':memory:');
  store.setPolicy('dailyTokenQuota', 5);
  store.setPolicy('retiredSetting', 7);
  const logs = [];
  const cfg = loadConfig(baseEnv());
  createPolicies({ cfg, store, log: (m) => logs.push(m) }).load();
  assert.equal(cfg.dailyTokenQuota, 500_000, 'the default, not 5');
  assert.equal(logs.length, 2);
  assert.ok(logs.every((l) => /ignoring the stored value/.test(l)));
  const store2 = new UsageStore(':memory:');
  store2.setPolicy('dailyTokenQuota', 900_000);
  store2.setPolicy('monthlyTokenQuota', 2_000);
  const logs2 = [];
  const cfg2 = loadConfig(baseEnv());
  createPolicies({ cfg: cfg2, store: store2, log: (m) => logs2.push(m) }).load();
  assert.deepEqual([cfg2.dailyTokenQuota, cfg2.monthlyTokenQuota], [500_000, 5_000_000]);
  assert.match(logs2.at(-1), /conflict/);
});

test('policy routes: list, change, reset over the admin socket; the change takes effect on the next request; the secret is required', async () => {
  const h = await harness({ env: { DAILY_TOKEN_QUOTA: '100000' } });
  try {
    const token = h.store.issueToken(1);
    assert.equal((await h.adminCall('/admin/policy', 'GET', undefined, 'wrong')).status, 401);
    const listed = await (await h.adminCall('/admin/policy')).json();
    assert.equal(listed.settings.length, POLICIES.length);
    assert.deepEqual(listed.settings.find((s) => s.key === 'dailyTokenQuota'), { ...POLICIES.find((p) => p.key === 'dailyTokenQuota'), default: 100000, value: 100000, source: 'default', updatedAt: null });
    // Some usage, then a daily allowance below it: the very next request is refused, with no restart.
    h.store.record(1, { input: 900, output: 600 });
    assert.equal((await h.chat(token)).status, 200);
    const set = await h.adminCall('/admin/policy/dailyTokenQuota', 'PUT', { value: 1000 });
    assert.equal(set.status, 200);
    const out = await set.json();
    assert.deepEqual([out.from, out.to], [100000, 1000]);
    assert.equal(out.settings.find((s) => s.key === 'dailyTokenQuota').source, 'admin');
    assert.equal((await h.chat(token)).status, 429, 'refused under the new allowance');
    assert.equal((await (await h.adminCall('/admin/usage/1')).json()).day.limit, 1000, 'the usage report shows the new limit');
    assert.equal((await h.adminCall('/admin/policy/dailyTokenQuota', 'DELETE')).status, 200);
    assert.equal((await h.chat(token)).status, 200, 'and fine again once reset');
    // Rate limit and output cap are live too.
    const token2 = h.store.issueToken(2); // a user with no requests yet this minute
    await h.adminCall('/admin/policy/rateLimitPerMinute', 'PUT', { value: 1 });
    assert.equal((await h.chat(token2)).status, 200);
    assert.equal((await h.chat(token2)).status, 429, 'a second request in the minute is over the new rate limit');
    await h.adminCall('/admin/policy/rateLimitPerMinute', 'DELETE');
    assert.equal((await h.chat((h.store.issueToken(3)))).status, 200);
    assert.equal((await h.chat(token2)).status, 200, 'and the default limit applies again');
    await h.adminCall('/admin/policy/maxOutputTokens', 'PUT', { value: 300 });
    await h.chat(token, { max_tokens: 5000 });
    assert.equal(h.up.calls.at(-1).body.max_tokens, 300, 'the reply cap changed');
    // Refusals: the status and a plain message, and nothing stored.
    const zero = await h.adminCall('/admin/policy/dailyTokenQuota', 'PUT', { value: 0 });
    assert.equal(zero.status, 400);
    assert.equal((await zero.json()).error.code, 'confirm_zero');
    assert.equal((await h.adminCall('/admin/policy/dailyTokenQuota', 'PUT', { value: 0, confirm: true })).status, 200, 'with the yes');
    assert.equal((await h.adminCall('/admin/policy/dailyTokenQuota', 'PUT', { value: 'many' })).status, 400);
    assert.equal((await h.adminCall('/admin/policy/nope', 'PUT', { value: 5 })).status, 404);
    assert.equal((await h.adminCall('/admin/policy/not-a-key!', 'PUT', { value: 5 })).status, 404);
    const logged = h.logs.filter((l) => l.includes('audit') && l.includes('policy.')).join('\n');
    assert.match(logged, /"event":"policy.set","key":"dailyTokenQuota","from":100000,"to":1000/);
    assert.match(logged, /"event":"policy.reset"/);
    assert.ok(!/dshu_|sk-REAL/.test(logged));
  } finally {
    await h.close();
  }
});

// ---- several sandboxes per user (docs/plan-multi-sandbox.md): a token per sandbox, usage and quotas per user ----

test('store: a second sandbox of a user has its own token; issuing it revokes nobody else, and every token meters to the user', () => {
  const s = new UsageStore(':memory:');
  const first = s.issueToken(5); // the user's first sandbox: its id is the user id
  const second = s.issueToken(5, Date.now(), 1_000_001);
  const third = s.issueToken(5, Date.now(), 1_000_002);
  const other = s.issueToken(6);
  assert.equal(s.userByToken(first), 5, 'issuing a sandbox token did not revoke the first');
  assert.equal(s.userByToken(second), 5);
  assert.equal(s.userByToken(third), 5);
  const second2 = s.issueToken(5, Date.now(), 1_000_001);
  assert.equal(s.userByToken(second), null, 'reissue replaces that sandbox only');
  assert.equal(s.userByToken(second2), 5);
  assert.equal(s.userByToken(third), 5, 'a sibling sandbox is untouched');
  assert.equal(s.userByToken(first), 5);
  for (const t of [first, second2, third]) assert.ok(!s.db.prepare('SELECT token_hash FROM sandbox_tokens UNION SELECT token_hash FROM tokens').all().some((r) => r.token_hash === t), 'plaintext never stored');
  assert.equal(s.userByToken(other), 6);
});

test('store: revokeSandbox cuts one sandbox; revoke cuts them all (suspension) and no other user', () => {
  const s = new UsageStore(':memory:');
  const first = s.issueToken(5);
  const second = s.issueToken(5, Date.now(), 1_000_001);
  const third = s.issueToken(5, Date.now(), 1_000_002);
  const other = s.issueToken(6, Date.now(), 1_000_003);
  s.revokeSandbox(5, 1_000_001);
  assert.equal(s.userByToken(second), null);
  assert.equal(s.userByToken(first), 5);
  assert.equal(s.userByToken(third), 5);
  s.revokeSandbox(6, 1_000_002); // not this user's sandbox: nothing happens
  assert.equal(s.userByToken(third), 5, 'a sandbox id is only revoked together with its owner');
  s.revokeSandbox(5, 5); // the first sandbox is the user-id row
  assert.equal(s.userByToken(first), null);
  assert.equal(s.userByToken(third), 5);
  s.revoke(5);
  assert.equal(s.userByToken(third), null, 'suspending a user cuts every sandbox');
  assert.equal(s.userByToken(other), 6, 'another user is untouched');
});

test('proxy: tokens of two sandboxes both work, share one user quota, and the admin API issues and revokes them separately', async () => {
  const h = await harness({ env: { DAILY_TOKEN_QUOTA: '100' } });
  try {
    const a = await (await h.adminCall('/admin/tokens', 'POST', { userId: 5 })).json();
    const b = await (await h.adminCall('/admin/tokens', 'POST', { userId: 5, sandboxId: 1_000_001 })).json();
    assert.ok(a.token && b.token && a.token !== b.token);
    assert.equal((await h.chat(a.token)).status, 200, 'first sandbox');
    assert.equal((await h.chat(b.token)).status, 200, 'second sandbox');
    assert.equal(h.store.used(5).day, 60, 'both sandboxes are charged to the user (2 x 30 tokens)');
    assert.equal((await h.chat(b.token)).status, 200, '90 of 100 used: still under the quota');
    assert.equal((await h.chat(a.token)).status, 200, 'this call takes the user to 120');
    assert.equal((await h.chat(a.token)).status, 429, 'the quota is the user\'s: over it, the first sandbox is refused');
    assert.equal((await h.chat(b.token)).status, 429, 'and so is the second, though it made fewer calls itself');
    assert.equal((await h.adminCall('/admin/tokens/5/1000001', 'DELETE')).status, 204);
    assert.equal((await h.chat(b.token)).status, 401, 'the deleted sandbox is cut off');
    assert.notEqual((await h.chat(a.token)).status, 401, 'the first sandbox still authenticates');
    assert.equal((await h.adminCall('/admin/tokens/5', 'DELETE')).status, 204);
    assert.equal((await h.chat(a.token)).status, 401, 'revoking the user cuts what is left');
  } finally {
    await h.close();
  }
});

test('proxy admin API: a bad sandbox id is refused, and the usage route takes no extra path', async () => {
  const h = await harness();
  try {
    assert.equal((await h.adminCall('/admin/tokens', 'POST', { userId: 5, sandboxId: 'x' })).status, 400);
    assert.equal((await h.adminCall('/admin/tokens', 'POST', { userId: 5, sandboxId: -1 })).status, 400);
    assert.equal((await h.adminCall('/admin/tokens', 'POST', { userId: 5, sandboxId: 12345678901 })).status, 400);
    assert.equal((await h.adminCall('/admin/tokens/5/abc', 'DELETE')).status, 400);
    assert.equal((await h.adminCall('/admin/usage/5')).status, 200);
    assert.notEqual((await h.adminCall('/admin/usage/5/6')).status, 200, 'usage has no sandbox level');
  } finally {
    await h.close();
  }
});

// ---- scan budgets (S4): a scan instance's token has a budget per job and per user per day, and never touches the user's own allowance ----

const SCAN_ID = 900_000_007;
const scanToken = async (h, userId = 5, sandboxId = SCAN_ID) => (await (await h.adminCall('/admin/tokens', 'POST', { userId, sandboxId, scan: true })).json()).token;

test('scan budget: one job stops at its own budget with 429, no provider call, and the owner\'s allowance is untouched', async () => {
  const h = await harness({ env: { DAILY_TOKEN_QUOTA: '100', MONTHLY_TOKEN_QUOTA: '0', SCAN_JOB_TOKEN_BUDGET: '100', SCAN_DAILY_TOKEN_QUOTA: '0' } });
  try {
    const own = (await (await h.adminCall('/admin/tokens', 'POST', { userId: 5 })).json()).token;
    const scan = await scanToken(h);
    for (let i = 0; i < 4; i++) assert.equal((await h.chat(scan)).status, 200, `scan call ${i}`); // 120 tokens: past 100, past the user's 100 a day
    h.up.calls.length = 0;
    const blocked = await h.chat(scan);
    assert.equal(blocked.status, 429);
    assert.equal((await blocked.json()).error.code, 'budget_exhausted');
    assert.equal(h.up.calls.length, 0, 'no provider call once the job budget is used');
    assert.equal(h.store.scanJobUsed(SCAN_ID), 120);
    assert.equal(h.store.used(5).day, 0, 'the scan used none of the user\'s own allowance');
    assert.equal((await h.chat(own)).status, 200, 'the user\'s own sandbox still works, though their scan used more than their daily allowance');
    assert.equal(h.store.used(5).day, 30);
  } finally {
    await h.close();
  }
});

test('scan budget: the user\'s own allowance being used up does not stop a scan', async () => {
  const h = await harness({ env: { DAILY_TOKEN_QUOTA: '50', MONTHLY_TOKEN_QUOTA: '0', SCAN_JOB_TOKEN_BUDGET: '0', SCAN_DAILY_TOKEN_QUOTA: '0' } });
  try {
    const own = (await (await h.adminCall('/admin/tokens', 'POST', { userId: 5 })).json()).token;
    for (let i = 0; i < 2; i++) assert.equal((await h.chat(own)).status, 200);
    assert.equal((await h.chat(own)).status, 429, 'the user\'s own allowance is gone');
    const scan = await scanToken(h);
    assert.equal((await h.chat(scan)).status, 200, 'a scan has its own budgets');
  } finally {
    await h.close();
  }
});

test('scan budget: the daily scan allowance is per user and per UTC day, shared by all of that user\'s scans', async () => {
  let t = Date.UTC(2026, 5, 10, 12, 0, 0);
  const h = await harness({ env: { SCAN_JOB_TOKEN_BUDGET: '0', SCAN_DAILY_TOKEN_QUOTA: '100' }, now: () => t });
  try {
    const a = await scanToken(h, 5, SCAN_ID);
    const b = await scanToken(h, 5, SCAN_ID + 1);
    const other = await scanToken(h, 6, SCAN_ID + 2);
    assert.equal((await h.chat(a)).status, 200);
    assert.equal((await h.chat(b)).status, 200);
    assert.equal((await h.chat(a)).status, 200);
    assert.equal((await h.chat(b)).status, 200); // 120
    const blocked = await h.chat(a);
    assert.equal(blocked.status, 429);
    assert.match((await blocked.json()).error.message, /daily token allowance \(120 of 100\)/);
    assert.equal((await h.chat(b)).status, 429, 'the second scan shares the allowance');
    assert.equal((await h.chat(other)).status, 200, 'another user\'s scans are unaffected');
    t += 13 * 3600 * 1000;
    assert.equal((await h.chat(a)).status, 200, 'the allowance resets with the day');
  } finally {
    await h.close();
  }
});

test('scan budget: a job\'s budget is its whole life, across UTC days', async () => {
  let t = Date.UTC(2026, 5, 10, 23, 0, 0);
  const h = await harness({ env: { SCAN_JOB_TOKEN_BUDGET: '60', SCAN_DAILY_TOKEN_QUOTA: '0' }, now: () => t });
  try {
    const a = await scanToken(h);
    assert.equal((await h.chat(a)).status, 200);
    assert.equal((await h.chat(a)).status, 200); // 60
    t += 2 * 3600 * 1000;
    assert.equal((await h.chat(a)).status, 429, 'the new day does not give a scan a new budget');
  } finally {
    await h.close();
  }
});

test('scan budget: scan tokens still count toward the shared budget and the statistics', async () => {
  const h = await harness({ env: { GLOBAL_DAILY_TOKEN_BUDGET: '60', SCAN_JOB_TOKEN_BUDGET: '0', SCAN_DAILY_TOKEN_QUOTA: '0' } });
  try {
    const own = (await (await h.adminCall('/admin/tokens', 'POST', { userId: 6 })).json()).token;
    const scan = await scanToken(h);
    assert.equal((await h.chat(scan)).status, 200);
    assert.equal((await h.chat(scan)).status, 200); // 60 of 60
    assert.equal(h.store.usedAllToday(), 60);
    assert.equal((await h.chat(own)).status, 429, 'everyone is refused once scans used up the shared budget');
    assert.equal((await h.chat(scan)).status, 429);
  } finally {
    await h.close();
  }
});

test('scan budget: a scan has its own concurrency slot, so it cannot starve its owner\'s sandboxes', async () => {
  const g = await gatedProxy({ MAX_CONCURRENT: '1', LIMIT_WAIT_SECONDS: '0', SCAN_JOB_TOKEN_BUDGET: '0', SCAN_DAILY_TOKEN_QUOTA: '0' });
  try {
    const scan = g.store.issueToken(1, Date.now(), SCAN_ID, { scan: true });
    const held = g.call(scan); // the scan holds its one slot, waiting on the provider
    await new Promise((r) => setTimeout(r, 100));
    assert.equal((await g.call(scan)).status, 429, 'a second scan request is refused: the slot is full');
    const own = g.call(g.token); // the user's own sandbox, same user, its own slot
    await new Promise((r) => setTimeout(r, 100));
    g.open();
    assert.equal((await own).status, 200, 'the owner\'s own sandbox was not refused for the scan\'s sake');
    assert.equal((await held).status, 200);
  } finally {
    await g.close();
  }
});

test('scan budget: only the admin API can make a scan token, and it needs its own sandbox id and a real boolean', async () => {
  const h = await harness();
  try {
    assert.equal((await h.adminCall('/admin/tokens', 'POST', { userId: 5, scan: true })).status, 400, 'a scan is never the user\'s first sandbox');
    assert.equal((await h.adminCall('/admin/tokens', 'POST', { userId: 5, sandboxId: SCAN_ID, scan: 'yes' })).status, 400);
    assert.equal((await h.adminCall('/admin/tokens', 'POST', { userId: 5, sandboxId: SCAN_ID, scan: 1 })).status, 400);
    const plain = (await (await h.adminCall('/admin/tokens', 'POST', { userId: 5, sandboxId: SCAN_ID + 1 })).json()).token;
    assert.equal(h.store.authByToken(plain).scan, false, 'no flag, no scan budgets');
    const scan = await scanToken(h);
    assert.deepEqual(h.store.authByToken(scan), { userId: 5, sandboxId: SCAN_ID, scan: true });
    assert.equal((await h.call('/admin/tokens', { token: scan })).status, 404, 'the user listener has no admin routes');
    // Reissuing the same sandbox without the flag clears it: the flag follows the latest issue.
    await h.adminCall('/admin/tokens', 'POST', { userId: 5, sandboxId: SCAN_ID });
    assert.equal(h.store.authByToken(scan), null);
  } finally {
    await h.close();
  }
});

test('scan budget: the audit trail names a job or daily refusal once, and the usage report shows scan use apart from the allowance', async () => {
  const h = await harness({ env: { SCAN_JOB_TOKEN_BUDGET: '30', SCAN_DAILY_TOKEN_QUOTA: '0' } });
  try {
    const scan = await scanToken(h);
    await h.chat(scan);
    for (let i = 0; i < 3; i++) assert.equal((await h.chat(scan)).status, 429);
    assert.equal(h.logs.filter((l) => l.includes('"event":"scan.job_budget"')).length, 1, 'repeats are throttled');
    assert.ok(h.logs.every((l) => !l.includes(scan)), 'no token in the logs');
    const usage = await (await h.adminCall('/admin/usage/5')).json();
    assert.equal(usage.day.used, 0);
    assert.equal(usage.scans.used, 30);
    assert.equal(usage.scans.jobLimit, 30);
  } finally {
    await h.close();
  }
});

test('scan budget: settings are policies, 0 needs a confirmation, and the daily scan allowance may not be below one job', () => {
  for (const k of ['scanJobTokenBudget', 'scanDailyTokenQuota']) {
    const p = policyOf(k);
    assert.ok(p && p.zero === 'unlimited', k);
    assert.equal(validate(p, 0).error, 'confirm_zero');
  }
  assert.match(crossCheck({ dailyTokenQuota: 0, monthlyTokenQuota: 0, scanJobTokenBudget: 3_000_000, scanDailyTokenQuota: 1_000_000 }), /daily scan allowance/);
  assert.equal(crossCheck({ dailyTokenQuota: 0, monthlyTokenQuota: 0, scanJobTokenBudget: 3_000_000, scanDailyTokenQuota: 0 }), null);
});

test('store: a database made before scan budgets gains the columns, keeps its tokens and usage, and old tokens are not scans', () => {
  const dir = mkdtempSync(join(tmpdir(), 'llm-old-'));
  try {
    const file = join(dir, 'old.db');
    const old = new DatabaseSync(file);
    old.exec(`CREATE TABLE tokens (user_id INTEGER PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL, revoked_at INTEGER);
      CREATE TABLE sandbox_tokens (sandbox_id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, token_hash TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL, revoked_at INTEGER);
      CREATE TABLE usage (user_id INTEGER NOT NULL, day TEXT NOT NULL, input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0, requests INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (user_id, day));
      INSERT INTO usage VALUES (1, '${windows(Date.now()).day}', 40, 10, 2);`);
    old.close();
    const s = new UsageStore(file);
    assert.equal(s.used(1).day, 50, 'earlier usage still counts for the user');
    const t = s.issueToken(1, Date.now(), 1_000_001);
    assert.equal(s.authByToken(t).scan, false);
    new UsageStore(file); // opening it again changes nothing
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- the gateway asks how much of a scan's budget is used (P2b), to end a scan that has spent it ----

test('admin: GET /admin/scans/ID returns the job\'s tokens, its budget and whether it is spent; only with the admin secret; hostile ids are 400', async () => {
  const h = await harness({ env: { DAILY_TOKEN_QUOTA: '0', MONTHLY_TOKEN_QUOTA: '0', SCAN_JOB_TOKEN_BUDGET: '100', SCAN_DAILY_TOKEN_QUOTA: '0' } });
  try {
    const scan = await scanToken(h);
    const at = async (id = SCAN_ID) => (await h.adminCall(`/admin/scans/${id}`)).json();
    assert.deepEqual(await at(), { used: 0, budget: 100, exhausted: false });
    for (let i = 0; i < 3; i++) assert.equal((await h.chat(scan)).status, 200);
    assert.deepEqual(await at(), { used: 90, budget: 100, exhausted: false });
    assert.equal((await h.chat(scan)).status, 200);
    assert.deepEqual(await at(), { used: 120, budget: 100, exhausted: true });
    assert.deepEqual(await at(SCAN_ID + 1), { used: 0, budget: 100, exhausted: false }, 'another job is its own count');
    assert.equal((await h.adminCall(`/admin/scans/${SCAN_ID}`, 'GET', undefined, 'wrong-secret')).status, 401);
    for (const bad of ['x', '0', '-1', '1e3', '1234567890', '9007199254740993', '..%2f1', '1/2']) assert.notEqual((await h.adminCall(`/admin/scans/${bad}`)).status, 200, bad);
    assert.equal((await h.adminCall(`/admin/scans/${SCAN_ID}`, 'POST', {})).status, 404, 'read only');
    assert.equal((await h.adminCall(`/admin/scans/${SCAN_ID}`, 'DELETE')).status, 404);
  } finally {
    await h.close();
  }
});

test('admin: a scan budget of 0 means unlimited and is never reported as spent', async () => {
  const h = await harness({ env: { DAILY_TOKEN_QUOTA: '0', MONTHLY_TOKEN_QUOTA: '0', SCAN_JOB_TOKEN_BUDGET: '0', SCAN_DAILY_TOKEN_QUOTA: '0' } });
  try {
    const scan = await scanToken(h);
    for (let i = 0; i < 3; i++) await h.chat(scan);
    assert.deepEqual(await (await h.adminCall(`/admin/scans/${SCAN_ID}`)).json(), { used: 90, budget: 0, exhausted: false });
  } finally {
    await h.close();
  }
});

test('scan budget per depth: each depth has its own budget setting; the proxy refuses at that budget, reports it, follows a policy change, and refuses nonsense', async () => {
  const h = await harness({ env: { SCAN_JOB_TOKEN_BUDGET: '100', SCAN_JOB_TOKEN_BUDGET_QUICK: '35', SCAN_JOB_TOKEN_BUDGET_DEEP: '200', SCAN_DAILY_TOKEN_QUOTA: '0', DAILY_TOKEN_QUOTA: '0', MONTHLY_TOKEN_QUOTA: '0' } });
  try {
    const issue = (sandboxId, extra) => h.adminCall('/admin/tokens', 'POST', { userId: 5, sandboxId, scan: true, ...extra });
    const quick = (await (await issue(SCAN_ID, { depth: 'quick' })).json()).token;
    const deep = (await (await issue(SCAN_ID + 1, { depth: 'deep' })).json()).token;
    const plain = (await (await issue(SCAN_ID + 2, {})).json()).token;
    assert.deepEqual(await (await h.adminCall(`/admin/scans/${SCAN_ID}`)).json(), { used: 0, budget: 35, exhausted: false });
    assert.equal((await (await h.adminCall(`/admin/scans/${SCAN_ID + 1}`)).json()).budget, 200);
    assert.equal((await (await h.adminCall(`/admin/scans/${SCAN_ID + 2}`)).json()).budget, 100, 'no depth: the Standard budget, as before');
    assert.equal(h.store.scanDepthOf(424242), 'standard', 'an unknown scan has the Standard depth');
    h.store.issueToken(5, Date.now(), SCAN_ID + 9, { scan: true, depth: 'bogus' }); // the store does not trust what it is given either
    assert.equal(h.store.scanDepthOf(SCAN_ID + 9), 'standard');
    await h.chat(quick); // each call uses 30 tokens in this harness
    await h.chat(quick);
    assert.equal((await h.chat(quick)).status, 429, 'the quick scan is refused past its 35');
    for (let i = 0; i < 3; i++) assert.equal((await h.chat(deep)).status, 200, 'the deep scan is not');
    assert.equal((await h.chat(plain)).status, 200);
    assert.equal((await (await h.adminCall(`/admin/scans/${SCAN_ID}`)).json()).exhausted, true);
    // The admin settings: each depth is its own policy, applied to scans already running.
    assert.equal((await h.adminCall('/admin/policy/scanJobTokenBudgetQuick', 'PUT', { value: 10_000 })).status, 200);
    assert.equal((await (await h.adminCall(`/admin/scans/${SCAN_ID}`)).json()).budget, 10_000);
    assert.equal((await (await h.adminCall(`/admin/scans/${SCAN_ID + 1}`)).json()).budget, 200, 'the other depths are untouched');
    assert.equal((await h.adminCall('/admin/policy/scanJobTokenBudgetDeep', 'PUT', { value: 20_000 })).status, 200);
    assert.equal((await (await h.adminCall(`/admin/scans/${SCAN_ID + 1}`)).json()).budget, 20_000);
    assert.equal((await h.adminCall('/admin/policy/scanJobTokenBudgetDeep', 'PUT', { value: 0 })).status, 400, '0 (unlimited) needs a confirmation, as for the other limits');
    assert.equal((await h.adminCall('/admin/policy/scanJobTokenBudgetDeep', 'PUT', { value: 0, confirm: true })).status, 200);
    assert.equal((await (await h.adminCall(`/admin/scans/${SCAN_ID + 1}`)).json()).exhausted, false, 'unlimited for that depth');
    for (const bad of ['fast', 'QUICK', '', null, true, 2, [], {}, 'quick ']) assert.equal((await issue(SCAN_ID + 3, { depth: bad })).status, 400, `depth ${JSON.stringify(bad)}`);
    assert.equal((await h.adminCall('/admin/tokens', 'POST', { userId: 5, sandboxId: SCAN_ID + 3, depth: 'deep' })).status, 400, 'a depth only for a scan');
    assert.equal(h.logs.filter((l) => l.includes('"event":"token.issue"') && l.includes('"depth":"quick"')).length, 1, 'the audit trail names the depth');
    assert.ok(h.logs.every((l) => !l.includes(quick) && !l.includes(deep)));
  } finally { await h.close(); }
});

test('scan budget settings: the daily scan allowance may not be below the largest per-scan budget, whichever depth it is', async () => {
  const { crossCheck } = await import('../../llm-proxy/src/policy.js');
  const base = { dailyTokenQuota: 0, monthlyTokenQuota: 0, scanJobTokenBudget: 3_000_000, scanJobTokenBudgetQuick: 1_000_000, scanJobTokenBudgetDeep: 6_000_000 };
  assert.match(crossCheck({ ...base, scanDailyTokenQuota: 5_000_000 }), /daily scan allowance/, 'below the Deep budget');
  assert.equal(crossCheck({ ...base, scanDailyTokenQuota: 6_000_000 }), null);
  assert.equal(crossCheck({ ...base, scanDailyTokenQuota: 0 }), null);
  assert.equal(crossCheck({ ...base, scanJobTokenBudgetDeep: 0, scanDailyTokenQuota: 3_000_000 }), null, 'an unlimited depth is not compared');
});
