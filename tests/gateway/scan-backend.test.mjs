// The real scan backend (slice S2) against a fake runner, a fake llm-proxy client and a fake ARTEX panel over real HTTP: what it asks the runner for,
// how it signs in and starts the task, how it reads the task's state, and that it removes everything. No Docker.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { loadConfig } from '../../gateway/src/config.js';
import { ArtexScanBackend, countsOf, mapTaskState } from '../../gateway/src/scan-backend.js';
import { SCAN_ID_BASE, scanSandboxId } from '../../common/scan-ids.js';

const SETUP = '0123456789abcdef0123456789abcdef';
const JWT = 'aaa.bbb.ccc';

async function world({ readyAfter = 0, task = undefined } = {}) {
  const panel = { calls: [], password: null, statusHits: 0, tasks: task === undefined ? [] : [task], refuseInit: false, unauthorizedOnce: false, findings: [], findingsStatus: 200, report: '# Report\n\nWhat was tried.', reportStatus: 200, outcome: { tool_calls: 29, wall_seconds: 187, input_tokens: 5 }, outcomeStatus: 200 };
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      const j = body ? JSON.parse(body) : {};
      panel.calls.push({ method: req.method, url: req.url, auth: req.headers.authorization, host: req.headers.host, body: j });
      const send = (code, obj) => res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(obj));
      if (req.url === '/api/auth/status') { panel.statusHits += 1; return panel.statusHits <= readyAfter ? send(503, {}) : send(200, { initialized: Boolean(panel.password) }); }
      if (req.url === '/api/auth/init') { if (panel.refuseInit || j.setup_token !== SETUP) return send(403, { error: 'secret-body' }); panel.password = j.password; return send(200, { token: JWT }); }
      if (req.url === '/api/auth/login') return j.password === panel.password ? send(200, { token: JWT }) : send(401, {});
      if (panel.unauthorizedOnce && req.headers.authorization) { panel.unauthorizedOnce = false; return send(401, {}); }
      if (req.method === 'POST' && req.url === '/api/tasks') { panel.tasks.push({ id: '1', status: 'running', ...j }); return send(201, { id: '1' }); }
      if (req.method === 'GET' && req.url === '/api/tasks') return send(200, panel.tasks);
      if (req.method === 'GET' && req.url.startsWith('/api/exploration/findings')) { panel.findingsUrl = req.url; return send(panel.findingsStatus, panel.findings); }
      if (req.method === 'GET' && req.url.startsWith('/api/report')) { panel.reportUrl = req.url; if (panel.reportStatus === 'drop') return req.socket.destroy(); return panel.reportStatus === 200 ? res.writeHead(200, { 'content-type': 'text/markdown' }).end(panel.report) : send(panel.reportStatus, {}); }
      if (req.method === 'GET' && /^\/api\/tasks\/[^/]+\/outcome$/.test(req.url)) return panel.outcomeStatus === 200 ? send(200, panel.outcome) : send(panel.outcomeStatus, {});
      if (req.method === 'POST' && /^\/api\/tasks\/[^/]+\/control$/.test(req.url)) return send(200, { ok: true });
      send(404, {});
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const runnerCalls = [];
  const instances = new Map();
  const runner = {
    async create(id, token, key, kind, hosts) { runnerCalls.push(['create', id, token, key, kind, hosts]); instances.set(id, { running: false }); },
    async start(id) { runnerCalls.push(['start', id]); instances.get(id).running = true; },
    async info(id) { return instances.get(id) ?? null; },
    async logs() { return `[artex] Setup token for the /setup page: ${SETUP}\n`; },
    async remove(id, opts) { runnerCalls.push(['remove', id, opts]); instances.delete(id); },
    async listScans() { return [...instances.keys()].map((userId) => ({ userId, running: true, kind: 'artex' })); },
  };
  const llmCalls = [];
  const llm = { issueToken: async (u, s, o) => { llmCalls.push(['issue', u, s, o?.scan === true, o?.depth]); return 'dshu_faketoken'; }, scanUsage: async (s) => { llmCalls.push(['usage', s]); return { used: 5, budget: 10, exhausted: false }; }, revokeSandbox: async (u, s) => { llmCalls.push(['revoke', u, s]); if (llm.failRevoke) throw new Error('proxy down'); }, failRevoke: false };
  const cfg = loadConfig({ PUBLIC_URL: 'https://localhost/', RUNNER_URL: 'http://r:1', RUNNER_SECRET: 'runner-secret-0123456789' });
  const logs = [];
  const backend = new ArtexScanBackend({ runner, llm, cfg, log: (m) => logs.push(m), ownerOf: (scanId) => (scanId === 404 ? undefined : 7), address: () => ({ host: '127.0.0.1', port: srv.address().port }), readyTimeoutMs: 1000, readyEveryMs: 1, sleep: () => new Promise((r) => setImmediate(r)) });
  return { backend, panel, runnerCalls, instances, llmCalls, llm, logs, close: () => srv.close() };
}
const TASK = { name: 'Scan of client.example.org', goal: 'Find ... https://client.example.org ...', turbo: true, target_gate: false };
const JOB = { scanId: 5, userId: 7, host: 'client.example.org', profile: 'web_api', task: TASK };

test('begin: a model token for this instance, an ARTEX sandbox with the one host, started, signed in, and the task created exactly as built', async () => {
  const w = await world({ readyAfter: 2 });
  try {
    await w.backend.begin(JOB);
    const id = scanSandboxId(5);
    assert.ok(id >= SCAN_ID_BASE);
    assert.deepEqual(w.llmCalls, [['issue', 7, id, true, 'standard']], "the token is issued to the account for this instance's id, marked as a scan's (its own budgets)");
    const create = w.runnerCalls.find(([c]) => c === 'create');
    assert.deepEqual(create.slice(1, 3), [id, 'dshu_faketoken']);
    assert.match(create[3], /^[0-9a-f]{16}$/, 'a derived volume key');
    assert.deepEqual(create.slice(4), ['artex', ['client.example.org']], 'ARTEX, and its one host');
    assert.deepEqual(w.runnerCalls.map(([c]) => c).slice(0, 2), ['create', 'start']);
    assert.ok(w.panel.statusHits > 2, 'it waited for the panel to answer');
    assert.match(w.panel.password, /^[0-9a-f]{64}$/);
    const made = w.panel.calls.find((c) => c.method === 'POST' && c.url === '/api/tasks');
    assert.deepEqual(made.body, TASK, 'the task is passed through unchanged');
    assert.equal(made.auth, `Bearer ${JWT}`);
    assert.equal(made.host, 'localhost', 'with the public host header, as the sandbox sign-in sends');
  } finally { w.close(); }
});

test('each instance has its own account password and volume key, derived from the runner secret and its id', async () => {
  const w = await world();
  try {
    const key = (s) => w.backend.volumeKey(scanSandboxId(s));
    assert.notEqual(key(1), key(2));
    assert.equal(key(1), key(1), 'derived, so removal needs no stored state');
    await w.backend.begin({ ...JOB, scanId: 1 });
    const first = w.panel.password;
    const w2 = await world();
    try {
      await w2.backend.begin({ ...JOB, scanId: 2 });
      assert.notEqual(w2.panel.password, first);
    } finally { w2.close(); }
  } finally { w.close(); }
});

test('begin gives up with a plain message when the panel never answers, and never retries a refused sign-in or puts a response body in the error', async () => {
  const slow = await world({ readyAfter: 1e9 });
  try {
    await assert.rejects(slow.backend.begin(JOB), /did not become ready/);
  } finally { slow.close(); }
  const refusing = await world();
  try {
    refusing.panel.refuseInit = true;
    const before = refusing.panel.statusHits;
    await assert.rejects(refusing.backend.begin(JOB), (e) => { assert.match(e.message, /setup returned 403/); assert.doesNotMatch(e.message, /secret-body/); return true; });
    assert.equal(refusing.panel.statusHits - before, 1, 'a refusal is final, not retried');
  } finally { refusing.close(); }
  const nollm = await world();
  try {
    nollm.backend.llm = null;
    await assert.rejects(nollm.backend.begin(JOB), /llm-proxy is not configured/);
    assert.deepEqual(nollm.runnerCalls, [], 'nothing was made without a model');
  } finally { nollm.close(); }
});

test('poll: no instance is unknown, a stopped container is failed, and the task status maps to running, finished or failed; an unknown word is running', async () => {
  const w = await world();
  try {
    assert.equal(await w.backend.poll(5), 'unknown');
    await w.backend.begin(JOB);
    assert.equal(await w.backend.poll(5), 'running');
    for (const [status, want] of [['created', 'running'], ['running', 'running'], ['paused', 'running'], ['something_new', 'running'], ['done', 'finished'], ['completed', 'finished'], ['model_error', 'failed'], ['failed', 'failed']]) {
      w.panel.tasks[0].status = status;
      assert.equal(await w.backend.poll(5), want, status);
    }
    w.panel.tasks[0] = { id: '1', status: 'weird', completed_unix: 1798000000 };
    assert.equal(await w.backend.poll(5), 'finished', 'a completion time counts');
    w.instances.get(scanSandboxId(5)).running = false;
    assert.equal(await w.backend.poll(5), 'failed');
    assert.equal(mapTaskState(null), 'running');
  } finally { w.close(); }
});

test('collect reads only four whole numbers; stop pauses the task; a 401 is answered with one fresh sign-in', async () => {
  const w = await world();
  try {
    await w.backend.begin(JOB);
    w.panel.tasks[0].findings = { critical: 1, high: 2, medium: '3', low: -1, extra: 99 };
    assert.deepEqual(await w.backend.collect(5), { counts: { critical: 1, high: 2, medium: 0, low: 0 }, findings: [], report: '# Report\n\nWhat was tried.', activity: { tool_calls: 29, wall_seconds: 187, input_tokens: 5 } });
    assert.deepEqual(countsOf(null), { critical: 0, high: 0, medium: 0, low: 0 });
    await w.backend.stop(5);
    assert.ok(w.panel.calls.some((c) => c.url === '/api/tasks/1/control' && c.body.action === 'pause'));
    w.panel.unauthorizedOnce = true;
    const logins = () => w.panel.calls.filter((c) => c.url === '/api/auth/login').length;
    const before = logins();
    assert.deepEqual(await w.backend.collect(5), { counts: { critical: 1, high: 2, medium: 0, low: 0 }, findings: [], report: '# Report\n\nWhat was tried.', activity: { tool_calls: 29, wall_seconds: 187, input_tokens: 5 } });
    assert.equal(logins() - before, 1);
  } finally { w.close(); }
});

test('collect also reads the task\'s findings as parsed JSON, for that task only, and fails when they cannot be read; the report and activity are read for that task too, best effort', async () => {
  const w = await world();
  try {
    await w.backend.begin(JOB);
    w.panel.findings = [{ name: 'Exposed .env', severity: 'high' }];
    const got = await w.backend.collect(5);
    assert.deepEqual(got.findings, [{ name: 'Exposed .env', severity: 'high' }]);
    assert.equal(w.panel.findingsUrl, '/api/exploration/findings?task_id=1');
    assert.equal(w.panel.reportUrl, '/api/report?task_id=1', 'the report of that task, as text');
    assert.equal(got.report, '# Report\n\nWhat was tried.');
    assert.deepEqual(got.activity, { tool_calls: 29, wall_seconds: 187, input_tokens: 5 }, 'passed on as parsed JSON; the gateway keeps only two numbers');
    w.panel.reportStatus = 'drop'; // a connection that dies is not a failed scan either
    assert.equal((await w.backend.collect(5)).report, null);
    w.panel.reportStatus = 500; w.panel.outcomeStatus = 500;
    const noReport = await w.backend.collect(5);
    assert.equal(noReport.report, null, 'a report that cannot be read does not fail the collect');
    assert.equal(noReport.activity, null);
    assert.equal(noReport.findings.length, 1);
    w.panel.findingsStatus = 500;
    await assert.rejects(w.backend.collect(5), /findings returned 500/, 'unreadable findings are a failed collect, not an empty list');
  } finally { w.close(); }
});

test('remove: the model token is revoked, the container, network and volumes go with the derived key; it is safe twice and survives a proxy that is down', async () => {
  const w = await world();
  try {
    await w.backend.begin(JOB);
    w.llm.failRevoke = true;
    await w.backend.remove(5);
    const id = scanSandboxId(5);
    assert.deepEqual(w.llmCalls.at(-1), ['revoke', 7, id]);
    assert.deepEqual(w.runnerCalls.at(-1), ['remove', id, { network: true, volumes: true, volumeKey: w.backend.volumeKey(id) }]);
    assert.equal(w.instances.has(id), false);
    assert.match(w.logs.join('\n'), /could not revoke/);
    await w.backend.remove(5);
    await w.backend.remove(404); // a scan row that is gone: no owner, no token to revoke, still removed
    assert.equal(w.llmCalls.filter(([c, , s]) => c === 'revoke' && s === scanSandboxId(404)).length, 0);
    assert.equal(w.runnerCalls.filter(([c]) => c === 'remove').length, 3);
  } finally { w.close(); }
});

test('sweep removes the instances of scans that are not active and leaves the active ones; one failure does not stop the rest', async () => {
  const w = await world();
  try {
    for (const s of [1, 2, 3]) w.instances.set(scanSandboxId(s), { running: true });
    const realRemove = w.backend.runner.remove;
    w.backend.runner.remove = async (id, o) => { if (id === scanSandboxId(1)) throw new Error('daemon busy'); return realRemove(id, o); };
    const n = await w.backend.sweep((scanId) => scanId === 2);
    assert.equal(n, 1, 'only scan 3 was removed');
    assert.deepEqual([...w.instances.keys()].sort(), [scanSandboxId(1), scanSandboxId(2)], 'the active one stays, the failed one is tried again next time');
    assert.match(w.logs.join('\n'), /could not remove instance/);
  } finally { w.close(); }
});

test('usage: asks the llm-proxy about this scan\'s instance id, and refuses without a proxy', async () => {
  const w = await world();
  try {
    assert.deepEqual(await w.backend.usage(12), { used: 5, budget: 10, exhausted: false });
    assert.deepEqual(w.llmCalls, [['usage', 900_000_012]], 'the instance id, not the scan row id');
    w.backend.llm = null;
    assert.throws(() => w.backend.usage(12), /not configured/);
  } finally { w.close(); }
});

test('begin passes the scan\'s depth to the token, and defaults to standard', async () => {
  const w = await world({ readyAfter: 1 });
  try {
    await w.backend.begin({ ...JOB, depth: 'quick' });
    assert.deepEqual(w.llmCalls[0], ['issue', 7, scanSandboxId(5), true, 'quick']);
  } finally { await w.close(); }
});
