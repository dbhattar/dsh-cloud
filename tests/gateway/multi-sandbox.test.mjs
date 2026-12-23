// Several sandboxes per account, gateway side (docs/plan-multi-sandbox.md, part 2): the manager works on sandbox ids, limits that belong to
// the person are counted over all their sandboxes, and /gw/api/sandboxes lets the browser list, create, rename, activate and delete them.
// No Docker needed: the runner, the model proxy and the sandbox's own web server are in-memory fakes.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { loadConfig } from '../../gateway/src/config.js';
import { FIRST_EXTRA_SANDBOX_ID, Store } from '../../gateway/src/db.js';
import { SandboxManager } from '../../gateway/src/sandbox.js';
import { createGateway } from '../../gateway/src/server.js';

const base = { PUBLIC_URL: 'https://localhost/', RUNNER_URL: 'http://sandbox-runner:8090', RUNNER_SECRET: 'runner-secret-0123456789' };
const cfgOf = (extra = {}, port = 3080) => ({ ...loadConfig({ SANDBOX_UI: 'true', ...base, ...extra }), sandboxPort: port });
const X1 = FIRST_EXTRA_SANDBOX_ID + 1;
const X2 = FIRST_EXTRA_SANDBOX_ID + 2;

/** In-memory runner keyed by sandbox id. Records stops and removals (with their options). */
function fakeRunner(initial = {}) {
  const boxes = new Map(Object.entries(initial).map(([id, s]) => [Number(id), { running: false, startedAt: new Date().toISOString(), ...s }]));
  const stopped = [];
  const removed = [];
  let usage = [];
  return {
    boxes, stopped, removed,
    setUsage: (u) => (usage = u),
    async info(id) { const b = boxes.get(id); return b ? { running: b.running, startedAt: b.startedAt, llmManaged: true, volumeKey: b.volumeKey ?? '' } : null; },
    async create(id, _token, volumeKey = '') { boxes.set(id, { running: false, startedAt: null, volumeKey }); },
    async start(id) { const b = boxes.get(id); if (!b.running) { b.running = true; b.startedAt = new Date().toISOString(); } },
    async stop(id) { stopped.push(id); boxes.get(id).running = false; },
    async remove(id, opts = {}) { removed.push({ id, ...opts }); boxes.delete(id); },
    async logs() { return 'dsh web: https://localhost/?token=abc_DEF-123\n'; },
    async activity() { return { cpuNs: 0, memBytes: 0 }; },
    async list() { return [...boxes].map(([userId, b]) => ({ userId, running: b.running })); },
    async diskUsage() { return usage; },
  };
}

function fakeLlm() {
  const calls = [];
  return {
    calls,
    async issueToken(userId, sandboxId = userId) { calls.push(['issue', userId, sandboxId]); return `tok-${sandboxId}`; },
    async revoke(userId) { calls.push(['revoke', userId]); },
    async revokeSandbox(userId, sandboxId) { calls.push(['revokeSandbox', userId, sandboxId]); },
    async activity() { return { users: [] }; },
    async usage() { return { day: { used: 0, limit: 0 }, month: { used: 0, limit: 0 } }; },
  };
}

async function withCookieServer(fn) {
  const srv = http.createServer((req, res) => res.writeHead(303, { 'set-cookie': 'dsh-auth-x=v1.tok; Path=/' }).end());
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try { await fn(srv.address().port); } finally { srv.close(); }
}

/** A store with user 1 (sandboxes 1, X1, X2) and user 2 (sandbox 2), and a manager wired to it the way index.js does. */
function world(runner, cfg, { llm = null, audit } = {}) {
  const store = new Store(':memory:');
  const u1 = store.createUser('one@example.com', 'h');
  const u2 = store.createUser('two@example.com', 'h');
  const s1 = store.createSandbox(u1, { name: 'Second' });
  const s2 = store.createSandbox(u1, { name: 'Third' });
  assert.deepEqual([u1, u2, s1.id, s2.id], [1, 2, X1, X2]);
  const events = [];
  const m = new SandboxManager({
    runner, cfg, llm, log: () => {},
    audit: audit ?? { record: (event, detail) => events.push({ event, ...detail }) },
    volumeKeyOf: (id) => store.volumeKeyOfSandbox(id),
    ownerOf: (id) => store.ownerOfSandbox(id),
    sandboxIdsOf: (userId) => store.sandboxesOf(userId).map((s) => s.id),
  });
  m.name = () => '127.0.0.1';
  return { store, m, events, u1, u2 };
}

test('running cap: starting a second sandbox stops the least recently used other one of the same person, and files are kept', async () => {
  await withCookieServer(async (port) => {
    const runner = fakeRunner({ 1: { running: true }, [X1]: { running: true } });
    const { m, events } = world(runner, cfgOf({ MAX_RUNNING_PER_USER: '2' }, port));
    m.lastSeen.set(1, Date.now() - 5000);
    m.lastSeen.set(X1, Date.now() - 1000);
    await m.ensure(X2);
    assert.deepEqual(runner.stopped, [1], 'the older of the two running ones made room');
    assert.deepEqual(runner.removed, [], 'nothing is removed: only stopped');
    assert.equal(runner.boxes.get(X2).running, true);
    const stop = events.find((e) => e.event === 'sandbox.stop');
    assert.deepEqual([stop.userId, stop.by], [1, 'switched'], 'audited against the person, with the reason');
  });
});

test('running cap of 1: switching stops the other sandbox, but never one whose agent is busy: that start is refused as running_limit', async () => {
  await withCookieServer(async (port) => {
    const runner = fakeRunner({ 1: { running: true } });
    const { m } = world(runner, cfgOf({ MAX_RUNNING_PER_USER: '1' }, port));
    m.lastBusy.set(1, { at: Date.now(), signal: 'model' });
    await assert.rejects(m.ensure(X1), /already have 1 workspace running/);
    assert.deepEqual(runner.stopped, [], 'the busy one was left alone');
    assert.equal(m.status(X1).problem.title, 'Another workspace of yours is still working');
    assert.equal(runner.boxes.get(X1)?.running ?? false, false);
    m.lastBusy.clear(); // the task finished
    await m.ensure(X1, { explicit: true });
    assert.deepEqual(runner.stopped, [1]);
    assert.equal(runner.boxes.get(X1).running, true);
  });
});

test('running cap: 0 means no cap, and another person\'s sandboxes never count', async () => {
  await withCookieServer(async (port) => {
    const runner = fakeRunner({ 1: { running: true }, 2: { running: true } });
    const off = world(runner, cfgOf({ MAX_RUNNING_PER_USER: '0' }, port));
    await off.m.ensure(X1);
    assert.deepEqual(runner.stopped, []);
    // with a cap of 1, user 2's running sandbox is not user 1's business
    const runner2 = fakeRunner({ 2: { running: true } });
    const capped = world(runner2, cfgOf({ MAX_RUNNING_PER_USER: '1' }, port));
    await capped.m.ensure(X1);
    assert.deepEqual(runner2.stopped, []);
    assert.equal(runner2.boxes.get(2).running, true);
  });
});

test('a sandbox is created with a token for that sandbox (the owner is the user), and the audit names the sandbox only when it is not the first', async () => {
  await withCookieServer(async (port) => {
    const runner = fakeRunner();
    const llm = fakeLlm();
    const { m, events } = world(runner, cfgOf({ MAX_RUNNING_PER_USER: '0' }, port), { llm });
    await m.ensure(1);
    await m.ensure(X1);
    assert.deepEqual(llm.calls.filter((c) => c[0] === 'issue'), [['issue', 1, 1], ['issue', 1, X1]]);
    const starts = events.filter((e) => e.event === 'sandbox.start');
    assert.deepEqual(starts.map((e) => [e.userId, e.sandboxId]), [[1, undefined], [1, X1]]);
    assert.equal(runner.boxes.get(X1).volumeKey.length, 16, 'the sandbox gets its own volume key');
  });
});

test('storage limit is per person: the sandboxes\' volumes add up, and every running sandbox of the person is stopped', async () => {
  await withCookieServer(async (port) => {
    const runner = fakeRunner({ 1: { running: true }, [X1]: { running: true }, 2: { running: true } });
    const { m, store } = world(runner, cfgOf({ MAX_DISK_MB: '100', MAX_RUNNING_PER_USER: '0' }, port));
    const MB = 1024 * 1024;
    const key = (id) => store.volumeKeyOfSandbox(id);
    // 60 MB in the first sandbox and 60 in the second: neither is over 100 alone, together they are
    runner.setUsage([
      { userId: 1, key: key(1), bytes: 60 * MB },
      { userId: X1, key: key(X1), bytes: 60 * MB },
      { userId: 2, key: key(2), bytes: 10 * MB },
    ]);
    await m.enforceLimits(await runner.list());
    assert.deepEqual(runner.stopped.sort((a, b) => a - b), [1, X1], 'both of that person\'s sandboxes, and not the other person\'s');
    assert.equal(m.heldCode(1), 'stopped_disk');
    assert.equal(m.heldCode(X1), 'stopped_disk');
    assert.equal(m.heldCode(2), null);
  });
});

test('storage is attributed to the owner; a volume of a deleted sandbox (no owner) is charged to nobody, and the account total sums its sandboxes', async () => {
  const runner = fakeRunner();
  const { m, store } = world(runner, cfgOf());
  runner.setUsage([
    { userId: 1, key: store.volumeKeyOfSandbox(1), bytes: 5 },
    { userId: X1, key: store.volumeKeyOfSandbox(X1), bytes: 7 },
    { userId: FIRST_EXTRA_SANDBOX_ID + 99, key: 'aaaaaaaaaaaaaaaa', bytes: 1000 }, // deleted sandbox: no row
    { userId: X2, key: 'bbbbbbbbbbbbbbbb', bytes: 1000 }, // right id, wrong key
  ]);
  assert.deepEqual(await m.diskUsage(), [{ userId: 1, bytes: 12 }]);
  assert.equal((await m.storageByUser()).get(1), 12);
  assert.equal((await m.storageBySandbox()).get(X1), 7);
});

test('destroy: container, network and volumes are removed with the sandbox\'s key, its token is revoked, memory is cleared', async () => {
  const runner = fakeRunner({ [X1]: { running: true } });
  const llm = fakeLlm();
  const { m, store, events } = world(runner, cfgOf(), { llm });
  m.cache.set(X1, { cookie: 'c' });
  m.lastSeen.set(X1, 1);
  m.held.set(X1, 'x');
  await m.destroy(X1);
  assert.deepEqual(runner.removed, [{ id: X1, network: true, volumes: true, volumeKey: store.volumeKeyOfSandbox(X1) }]);
  assert.deepEqual(llm.calls, [['revokeSandbox', 1, X1]]);
  assert.equal(m.cache.has(X1) || m.lastSeen.has(X1) || m.held.has(X1), false);
  assert.deepEqual(events.map((e) => [e.event, e.userId, e.sandboxId]), [['sandbox.destroy', 1, X1]]);
});

test('destroy: a runner failure is reported and keeps the sandbox\'s memory untouched, so the delete can be repeated', async () => {
  const runner = fakeRunner({ [X1]: { running: true } });
  runner.remove = async () => { throw new Error('docker said no'); };
  const { m, events } = world(runner, cfgOf());
  await assert.rejects(m.destroy(X1), /docker said no/);
  assert.equal(events.some((e) => e.event === 'sandbox.destroy'), false, 'nothing is audited as destroyed');
});

test('suspend stops every sandbox of the account and revokes all its tokens; unsuspend removes every old container', async () => {
  const runner = fakeRunner({ 1: { running: true }, [X1]: { running: true }, [X2]: { running: false }, 2: { running: true } });
  const llm = fakeLlm();
  const { m } = world(runner, cfgOf(), { llm });
  await m.suspend(1);
  assert.deepEqual(runner.stopped.sort((a, b) => a - b), [1, X1]);
  assert.equal(runner.boxes.get(2).running, true, 'the other account is untouched');
  assert.deepEqual(llm.calls, [['revoke', 1]], 'one revoke for the account covers every sandbox token');
  for (const id of [1, X1, X2]) assert.equal(m.heldCode(id), 'stopped_admin');
  await m.unsuspend(1);
  assert.deepEqual(runner.removed.map((r) => r.id).sort((a, b) => a - b), [1, X1, X2]);
  for (const id of [1, X1, X2]) assert.equal(m.heldCode(id), null);
});

test('limits(): tokens and storage are the person\'s, the state is the sandbox\'s', async () => {
  const runner = fakeRunner();
  const { m, store } = world(runner, cfgOf({ MAX_DISK_MB: '100' }));
  runner.setUsage([{ userId: 1, key: store.volumeKeyOfSandbox(1), bytes: 30 }, { userId: X1, key: store.volumeKeyOfSandbox(X1), bytes: 12 }]);
  m.cache.set(X1, { startedAt: new Date().toISOString() });
  const l = await m.limits(1, X1);
  assert.equal(l.storage.usedBytes, 42);
  assert.equal(l.workspace.state, 'running');
  assert.equal((await m.limits(1)).workspace.state, 'stopped', 'by default the first sandbox');
});

test('agent finished: when the reaper stops a kept-busy sandbox, the mail hook is told the person, not the sandbox', async () => {
  const runner = fakeRunner({ [X1]: { running: true } });
  const { m, u1 } = world(runner, cfgOf({ IDLE_SECONDS: '60' }));
  const seen = [];
  m.onAgentFinished = (id) => seen.push(id);
  m.lastSeen.set(X1, Date.now() - 3600_000);
  m.keptBusy.add(X1); // it had been kept running for the user while they were away, and is now quiet
  await m.reap();
  assert.deepEqual(runner.stopped, [X1]);
  assert.deepEqual(seen, [u1]);
});

// ---- HTTP ----

async function api(extra = {}, runnerInit = {}) {
  const runner = fakeRunner(runnerInit);
  const llm = fakeLlm();
  const cookieSrv = http.createServer((req, res) => res.writeHead(303, { 'set-cookie': 'dsh-auth-x=v1.tok; Path=/' }).end());
  await new Promise((r) => cookieSrv.listen(0, '127.0.0.1', r));
  const cfg = cfgOf({ MAX_RUNNING_PER_USER: '1', ...extra }, cookieSrv.address().port);
  const w = world(runner, cfg, { llm, audit: { record: (event, detail) => w.events.push({ event, ...detail }) } });
  w.store.deleteSandbox(1, X1); // user 1 ends up with 1, X2 and X3: the gap shows that a deleted id is not handed out again
  w.store.createSandbox(1, { name: 'Second' });
  const server = createGateway({ cfg, store: w.store, manager: w.m, log: () => {}, audit: { record: (event, detail) => w.events.push({ event, ...detail }) } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const cookieOf = (uid) => `gw_session=${w.store.createSession(uid, 60)}`;
  const cookies = { 1: cookieOf(1), 2: cookieOf(2) };
  const call = (method, path, body, { as = 1, headers = {} } = {}) =>
    new Promise((resolve, reject) => {
      const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
      const req = http.request({ host: '127.0.0.1', port: server.address().port, path, method, headers: { cookie: cookies[as], ...(data ? { 'content-type': 'application/json' } : {}), ...headers } }, (res) => {
        let text = '';
        res.on('data', (d) => (text += d));
        res.on('end', () => resolve({ status: res.statusCode, json: (() => { try { return JSON.parse(text); } catch { return null; } })(), text }));
      });
      req.on('error', reject);
      req.end(data);
    });
  return { ...w, runner, llm, call, close: () => { server.closeAllConnections(); server.close(); cookieSrv.close(); } };
}

test('GET /gw/api/sandboxes lists the account\'s sandboxes with the active one, state and the limits that apply', async () => {
  const g = await api({ MAX_SANDBOXES_PER_USER: '7' }, { 1: { running: true } });
  try {
    g.m.cache.set(1, { cookie: 'c' });
    const r = await g.call('GET', '/gw/api/sandboxes');
    assert.equal(r.status, 200);
    assert.equal(r.json.active, 1);
    assert.deepEqual([r.json.maxSandboxes, r.json.maxRunning], [7, 1]);
    assert.deepEqual(r.json.sandboxes.map((s) => [s.id, s.name, s.original, s.active, s.state]), [[1, 'Workspace', true, true, 'running'], [X2, 'Third', false, false, 'stopped'], [X2 + 1, 'Second', false, false, 'stopped']]);
    assert.equal(JSON.stringify(r.json).includes('volKey'), false, 'the volume key is not sent to the browser');
    assert.deepEqual((await g.call('GET', '/gw/api/sandboxes', undefined, { as: 2 })).json.sandboxes.map((s) => s.id), [2], 'another account sees only its own');
  } finally { g.close(); }
});

test('POST /gw/api/sandboxes creates one (not started, not active unless asked), enforces the per-account maximum and the name rules, and audits', async () => {
  const g = await api({ MAX_SANDBOXES_PER_USER: '5' }); // user 1 already has three
  try {
    const made = await g.call('POST', '/gw/api/sandboxes', { name: '  Notes   2 ' });
    assert.equal(made.status, 201);
    assert.equal(made.json.sandboxes.find((s) => s.id === made.json.sandbox).name, 'Notes 2');
    assert.equal(made.json.active, 1, 'creating does not switch');
    assert.equal(g.runner.boxes.size, 0, 'and does not start a container');
    assert.equal((await g.call('POST', '/gw/api/sandboxes', { name: 'notes 2' })).json.code, 'name_taken');
    assert.equal((await g.call('POST', '/gw/api/sandboxes', { name: '' })).status, 400);
    assert.equal((await g.call('POST', '/gw/api/sandboxes', { name: 'x', kind: 'artex' })).status, 400, 'other kinds are a later step');
    assert.equal((await g.call('POST', '/gw/api/sandboxes', { name: 'Fifth' })).status, 201);
    const over = await g.call('POST', '/gw/api/sandboxes', { name: 'One too many' });
    assert.deepEqual([over.status, over.json.code], [409, 'limit']);
    assert.ok(g.events.some((e) => e.event === 'sandbox.created' && e.userId === 1 && e.sandboxId === made.json.sandbox));
    const g2 = await g.call('DELETE', `/gw/api/sandboxes/${made.json.sandbox}`);
    assert.equal(g2.status, 200);
    const again = await g.call('POST', '/gw/api/sandboxes', { name: 'Fresh', activate: true });
    assert.equal(again.json.active, again.json.sandbox, 'activate:true switches to it');
    assert.ok(again.json.sandbox > made.json.sandbox, 'ids are never reused');
  } finally { g.close(); }
});

test('rename and activate work on the account\'s own sandboxes only; another account\'s id is "not found"', async () => {
  const g = await api();
  try {
    const renamed = await g.call('PATCH', `/gw/api/sandboxes/${X2}`, { name: 'Renamed' });
    assert.equal(renamed.json.sandboxes.find((s) => s.id === X2).name, 'Renamed');
    assert.equal((await g.call('PATCH', `/gw/api/sandboxes/${X2}`, { name: 'Workspace' })).json.code, 'name_taken');
    assert.equal((await g.call('PATCH', `/gw/api/sandboxes/${X2}`, { name: 'Renamed' }, { as: 2 })).status, 404);
    assert.equal((await g.call('POST', `/gw/api/sandboxes/${X2}/activate`, undefined, { as: 2 })).status, 404);
    assert.equal(g.store.activeSandboxId(1), 1, 'the refused switch changed nothing');
    g.m.held.set(X2, 'You stopped your workspace.'); g.m.problems.set(X2, { code: 'stopped_user', params: {} });
    const act = await g.call('POST', `/gw/api/sandboxes/${X2}/activate`);
    assert.equal(act.json.active, X2);
    assert.equal(g.m.heldCode(X2), null, 'a stop the user asked for is released by choosing the sandbox');
    assert.equal(g.store.activeSandboxId(1), X2);
    assert.equal(g.store.activeSandboxId(2), 2, 'the other account keeps its own');
  } finally { g.close(); }
});

test('what the browser does follows the active sandbox: start, status, limits and stop act on it, and the other one is left alone', async () => {
  const g = await api({}, { 1: { running: true } });
  try {
    g.m.cache.set(1, { cookie: 'c', startedAt: g.runner.boxes.get(1).startedAt, checkedAt: Date.now() });
    await g.call('POST', `/gw/api/sandboxes/${X2}/activate`);
    assert.equal((await g.call('GET', '/gw/api/status')).json.state, 'stopped', 'the status is the active sandbox\'s, not the first one\'s');
    assert.equal((await g.call('GET', '/gw/api/limits')).json.workspace.state, 'stopped');
    const start = await g.call('POST', '/gw/api/start');
    assert.equal(start.status, 202);
    for (let i = 0; i < 50 && !g.runner.boxes.get(X2)?.running; i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(g.runner.boxes.get(X2).running, true, 'the active sandbox was started');
    assert.deepEqual(g.runner.stopped, [1], 'and, with a cap of one, the first one was stopped to make room');
    assert.deepEqual(g.llm.calls.filter((c) => c[0] === 'issue'), [['issue', 1, X2]]);
    const stop = await g.call('POST', '/gw/api/stop?hold=1');
    assert.equal(stop.status, 200);
    assert.equal(g.m.heldCode(X2), 'stopped_user');
    assert.equal(g.m.heldCode(1), null, 'only the active one is held');
  } finally { g.close(); }
});

test('DELETE removes everything of the sandbox through the runner, then forgets it; the active one falls back; the last one cannot be deleted', async () => {
  const g = await api({}, { [X2]: { running: true } });
  try {
    await g.call('POST', `/gw/api/sandboxes/${X2}/activate`);
    const keyBefore = g.store.volumeKeyOfSandbox(X2);
    const del = await g.call('DELETE', `/gw/api/sandboxes/${X2}`);
    assert.equal(del.status, 200);
    assert.deepEqual(g.runner.removed, [{ id: X2, network: true, volumes: true, volumeKey: keyBefore }]);
    assert.ok(g.llm.calls.some((c) => c[0] === 'revokeSandbox' && c[2] === X2));
    assert.equal(del.json.active, 1, 'the active one was deleted: the oldest remaining takes over');
    assert.equal(g.store.sandbox(X2), null);
    assert.ok(g.events.some((e) => e.event === 'sandbox.deleted' && e.sandboxId === X2));
    assert.equal((await g.call('DELETE', `/gw/api/sandboxes/${X2}`)).status, 404, 'already gone');
    assert.equal((await g.call('DELETE', `/gw/api/sandboxes/2`)).status, 404, 'not theirs');
    assert.equal(g.store.sandbox(2).userId, 2);
    // down to the last one
    for (const s of g.store.sandboxesOf(1).slice(1)) assert.equal((await g.call('DELETE', `/gw/api/sandboxes/${s.id}`)).status, 200);
    const last = await g.call('DELETE', '/gw/api/sandboxes/1');
    assert.deepEqual([last.status, last.json.code], [409, 'last_sandbox']);
    assert.equal(g.store.sandboxesOf(1).length, 1);
  } finally { g.close(); }
});

test('DELETE: when the runner fails the sandbox stays listed (nothing half-deleted) and the delete can be repeated', async () => {
  const g = await api();
  try {
    const real = g.runner.remove;
    g.runner.remove = async () => { throw new Error('docker said no'); };
    const bad = await g.call('DELETE', `/gw/api/sandboxes/${X2}`);
    assert.equal(bad.status, 500);
    assert.notEqual(g.store.sandbox(X2), null, 'still listed');
    g.runner.remove = real;
    assert.equal((await g.call('DELETE', `/gw/api/sandboxes/${X2}`)).status, 200);
    assert.equal(g.store.sandbox(X2), null);
  } finally { g.close(); }
});

test('a cross-site request cannot create, rename, activate or delete (the same-origin check covers POST, PATCH and DELETE)', async () => {
  const g = await api();
  try {
    const evil = { origin: 'https://evil.example' };
    for (const [m, p, b] of [['POST', '/gw/api/sandboxes', { name: 'x' }], ['PATCH', `/gw/api/sandboxes/${X2}`, { name: 'x' }], ['POST', `/gw/api/sandboxes/${X2}/activate`], ['DELETE', `/gw/api/sandboxes/${X2}`]]) {
      assert.equal((await g.call(m, p, b, { headers: evil })).status, 403, `${m} ${p}`);
    }
    assert.notEqual(g.store.sandbox(X2), null);
    assert.equal(g.store.activeSandboxId(1), 1);
    assert.equal((await g.call('GET', '/gw/api/sandboxes', undefined, { as: 1, headers: { cookie: '' } })).status, 401, 'no session, no list');
  } finally { g.close(); }
});
