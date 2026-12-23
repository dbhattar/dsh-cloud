// Kinds of sandbox in the gateway (docs/plan-multi-sandbox.md, part 4, step 1: the registry). No Docker: in-memory runner and sandbox servers.
// The create API only offers kinds the operator enabled; the manager passes the kind to the runner, reaches the sandbox on its kind's port,
// and never runs one kind's container for another kind.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { loadConfig } from '../../gateway/src/config.js';
import { Store } from '../../gateway/src/db.js';
import { SandboxManager } from '../../gateway/src/sandbox.js';
import { createGateway } from '../../gateway/src/server.js';
import { KINDS } from '../../common/kinds.js';

const base = { PUBLIC_URL: 'https://localhost/', RUNNER_URL: 'http://sandbox-runner:8090', RUNNER_SECRET: 'runner-secret-0123456789' };
const DEMO = Object.freeze({ id: 'demo', label: 'Demo', description: 'A second kind, for tests.', connect: 'harness-token', port: 0, browserState: { localStorage: { demo_key: 'v' } } });

test('ENABLED_KINDS: the harness kind is always on, unknown names refuse to start, the default is the harness only', () => {
  assert.deepEqual(loadConfig(base).enabledKinds, ['dsh']);
  assert.deepEqual(loadConfig({ SANDBOX_UI: 'true', ...base, ENABLED_KINDS: '' }).enabledKinds, ['dsh']);
  assert.deepEqual(loadConfig({ SANDBOX_UI: 'true', ...base, ENABLED_KINDS: ' dsh , dsh' }).enabledKinds, ['dsh']);
  for (const bad of ['nope', 'dsh,nope', '__proto__', 'DSH']) assert.throws(() => loadConfig({ SANDBOX_UI: 'true', ...base, ENABLED_KINDS: bad }), /ENABLED_KINDS names .* not a sandbox kind/, bad);
});

function fakeRunner() {
  const boxes = new Map();
  const created = [];
  const removed = [];
  return {
    boxes, created, removed,
    async info(id) { const b = boxes.get(id); return b ? { running: b.running, startedAt: b.startedAt, llmManaged: true, volumeKey: b.volumeKey, kind: b.kind, imageCurrent: b.imageCurrent, targetsCurrent: b.targetsCurrent } : null; },
    async create(id, _token, volumeKey = '', kind = 'dsh') { created.push({ id, volumeKey, kind }); boxes.set(id, { running: false, startedAt: null, volumeKey, kind }); },
    async start(id) { const b = boxes.get(id); b.running = true; b.startedAt = new Date().toISOString(); },
    async stop(id) { boxes.get(id).running = false; },
    async remove(id) { removed.push(id); boxes.delete(id); },
    async logs() { return 'dsh web: https://localhost/?token=abc_DEF-123\n'; },
    async activity() { return { cpuNs: 0, memBytes: 0 }; },
    async list() { return [...boxes].map(([userId, b]) => ({ userId, running: b.running, kind: b.kind })); },
    async diskUsage() { return []; },
  };
}

/** A sandbox web server that sets a cookie naming itself, so a test can see which port the gateway signed in on. */
async function sandboxWeb(name) {
  const srv = http.createServer((req, res) => res.writeHead(303, { 'set-cookie': `dsh-auth-x=${name}; Path=/` }).end());
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return srv;
}

async function setup({ enabled = ['dsh'], ...extra } = {}) {
  const harnessWeb = await sandboxWeb('harness');
  const demoWeb = await sandboxWeb('demo');
  const kinds = { ...KINDS, demo: { ...DEMO, port: demoWeb.address().port } };
  // enabledKinds is set directly: loadConfig only knows the real registry, which has no second kind.
  const cfg = { ...loadConfig({ SANDBOX_UI: 'true', ...base, ...extra }), sandboxPort: harnessWeb.address().port, enabledKinds: enabled };
  const store = new Store(':memory:');
  const uid = store.createUser('one@example.com', 'h');
  const runner = fakeRunner();
  const m = new SandboxManager({
    runner, cfg, kinds, log: () => {}, audit: { record() {} },
    volumeKeyOf: (id) => store.volumeKeyOfSandbox(id), kindOf: (id) => store.kindOfSandbox(id) ?? 'dsh',
    ownerOf: (id) => store.ownerOfSandbox(id), sandboxIdsOf: (u) => store.sandboxesOf(u).map((s) => s.id),
  });
  m.name = () => '127.0.0.1';
  const server = createGateway({ cfg, store, manager: m, kinds, log: () => {}, audit: { record() {} } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const cookie = `gw_session=${store.createSession(uid, 60)}`;
  const call = (method, path, body) => new Promise((resolve, reject) => {
    const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const req = http.request({ host: '127.0.0.1', port: server.address().port, path, method, headers: { cookie, ...(data ? { 'content-type': 'application/json' } : {}) } }, (res) => {
      let text = '';
      res.on('data', (d) => (text += d));
      res.on('end', () => resolve({ status: res.statusCode, json: (() => { try { return JSON.parse(text); } catch { return null; } })(), text }));
    });
    req.on('error', reject);
    req.end(data);
  });
  return { store, uid, runner, m, call, close: () => { server.closeAllConnections(); server.close(); harnessWeb.close(); demoWeb.close(); } };
}

test('create: the harness kind by default; another kind only when the operator enabled it; unknown ones never; the list names the kinds on offer', async () => {
  const off = await setup(); // demo is registered but not enabled
  try {
    assert.deepEqual((await off.call('GET', '/gw/api/sandboxes')).json.kinds.map((k) => k.id), ['dsh']);
    for (const bad of ['demo', 'nope', '__proto__', 'DSH', 7, null, {}]) {
      const r = await off.call('POST', '/gw/api/sandboxes', { name: 'X', kind: bad });
      assert.equal(r.status, 400, JSON.stringify(bad));
    }
    assert.equal(off.store.sandboxesOf(off.uid).length, 1, 'nothing was created');
    const ok = await off.call('POST', '/gw/api/sandboxes', { name: 'Plain' });
    assert.equal(ok.status, 201);
    assert.equal(off.store.sandbox(ok.json.sandbox).kind, 'dsh');
    assert.equal((await off.call('POST', '/gw/api/sandboxes', { name: 'Explicit', kind: 'dsh' })).status, 201);
  } finally { off.close(); }

  const on = await setup({ enabled: ['dsh', 'demo'] });
  try {
    on.store.setKindAccess('one@example.com', 'demo', true); // enabled by the operator AND granted to the account
    assert.deepEqual((await on.call('GET', '/gw/api/sandboxes')).json.kinds, [
      { id: 'dsh', label: KINDS.dsh.label, description: KINDS.dsh.description },
      { id: 'demo', label: 'Demo', description: 'A second kind, for tests.' },
    ]);
    const made = await on.call('POST', '/gw/api/sandboxes', { name: 'Other', kind: 'demo' });
    assert.equal(made.status, 201);
    assert.equal(on.store.sandbox(made.json.sandbox).kind, 'demo');
    assert.equal(made.json.sandboxes.find((x) => x.id === made.json.sandbox).kind, 'demo', 'the list shows each sandbox\'s kind');
    assert.equal((await on.call('POST', '/gw/api/sandboxes', { name: 'Bad', kind: 'nope' })).status, 400, 'still unknown');
  } finally { on.close(); }
});

test('the manager creates a sandbox with its kind and signs in on that kind\'s port', async () => {
  const g = await setup({ enabled: ['dsh', 'demo'] });
  try {
    const demo = g.store.createSandbox(g.uid, { name: 'Other', kind: 'demo' });
    assert.equal(g.m.portOf(demo.id), g.m.kinds.demo.port);
    assert.equal(g.m.portOf(g.uid), g.m.cfg.sandboxPort, 'the harness kind uses the gateway\'s sandboxPort setting');
    const a = await g.m.ensure(demo.id);
    assert.equal(a.cookie, 'dsh-auth-x=demo', 'signed in on the demo kind\'s port');
    assert.equal(a.port, g.m.kinds.demo.port);
    assert.deepEqual(g.runner.created, [{ id: demo.id, volumeKey: demo.volKey, kind: 'demo' }]);
    g.m.cache.clear();
    const b = await g.m.ensure(g.uid);
    assert.equal(b.cookie, 'dsh-auth-x=harness');
    assert.deepEqual(g.runner.created.at(-1), { id: g.uid, volumeKey: g.store.volumeKeyOfSandbox(g.uid), kind: 'dsh' });
  } finally { g.close(); }
});

test('a container of another kind than the sandbox\'s is removed and recreated, never reused', async () => {
  const g = await setup({ enabled: ['dsh', 'demo'] });
  try {
    const demo = g.store.createSandbox(g.uid, { name: 'Other', kind: 'demo' });
    g.runner.boxes.set(demo.id, { running: false, startedAt: null, volumeKey: demo.volKey, kind: 'dsh' }); // left over from a reused id
    await g.m.ensure(demo.id);
    assert.deepEqual(g.runner.removed, [demo.id]);
    assert.equal(g.runner.boxes.get(demo.id).kind, 'demo');
    // a container with no kind at all (made before kinds existed) is the harness kind
    g.m.cache.clear();
    g.runner.boxes.set(g.uid, { running: false, startedAt: null, volumeKey: g.store.volumeKeyOfSandbox(g.uid), kind: undefined });
    g.runner.removed.length = 0;
    await g.m.ensure(g.uid);
    assert.deepEqual(g.runner.removed, [], 'kept: an unlabelled container is the harness');
  } finally { g.close(); }
});

test('a stopped container the runner says lacks the configured scan targets is recreated (volumes kept); a running one is never removed under its user', async () => {
  const g = await setup({ enabled: ['dsh', 'demo'] });
  try {
    const demo = g.store.createSandbox(g.uid, { name: 'Other', kind: 'demo' });
    g.runner.boxes.set(demo.id, { running: false, startedAt: null, volumeKey: demo.volKey, kind: 'demo', targetsCurrent: false });
    await g.m.ensure(demo.id);
    assert.deepEqual(g.runner.removed, [demo.id], 'removed, then made again with the current list');
    assert.equal(g.runner.created.length, 1);
    // running (a scan may be in progress, and a sign-in renewal comes through the same path): left alone
    g.m.cache.clear(); g.runner.removed.length = 0; g.runner.created.length = 0;
    g.runner.boxes.set(demo.id, { running: true, startedAt: 't0', volumeKey: demo.volKey, kind: 'demo', targetsCurrent: false });
    await g.m.ensure(demo.id);
    assert.deepEqual(g.runner.removed, [], 'a running container is not removed');
    assert.deepEqual(g.runner.created, []);
    // current, or no answer from an older runner: untouched
    for (const targetsCurrent of [true, undefined]) {
      g.m.cache.clear(); g.runner.boxes.set(demo.id, { running: false, startedAt: null, volumeKey: demo.volKey, kind: 'demo', targetsCurrent });
      await g.m.ensure(demo.id);
      assert.deepEqual(g.runner.removed, [], String(targetsCurrent));
    }
  } finally { g.close(); }
});

test('a stopped container the runner says was made from an older image is recreated (volumes kept); a running one is never removed, and no answer from an older runner changes nothing', async () => {
  const g = await setup({ enabled: ['dsh', 'demo'] });
  try {
    const demo = g.store.createSandbox(g.uid, { name: 'Other', kind: 'demo' });
    g.runner.boxes.set(demo.id, { running: false, startedAt: null, volumeKey: demo.volKey, kind: 'demo', imageCurrent: false });
    await g.m.ensure(demo.id);
    assert.deepEqual(g.runner.removed, [demo.id], 'removed, then made again from the current image');
    assert.equal(g.runner.created.length, 1);
    // running: a scan or a session may be in progress, and a sign-in renewal comes through the same path
    g.m.cache.clear(); g.runner.removed.length = 0; g.runner.created.length = 0;
    g.runner.boxes.set(demo.id, { running: true, startedAt: 't0', volumeKey: demo.volKey, kind: 'demo', imageCurrent: false });
    await g.m.ensure(demo.id);
    assert.deepEqual(g.runner.removed, [], 'a running container is not removed');
    assert.deepEqual(g.runner.created, []);
    // current, or no answer from an older runner: untouched
    for (const imageCurrent of [true, undefined]) {
      g.m.cache.clear(); g.runner.boxes.set(demo.id, { running: false, startedAt: null, volumeKey: demo.volKey, kind: 'demo', imageCurrent });
      await g.m.ensure(demo.id);
      assert.deepEqual(g.runner.removed, [], String(imageCurrent));
    }
  } finally { g.close(); }
});

test('a sandbox whose kind is not in the registry fails to start with a clear error instead of guessing', async () => {
  const g = await setup();
  try {
    const odd = g.store.createSandbox(g.uid, { name: 'Odd', kind: 'gone' }); // a kind that was removed from the code
    await assert.rejects(g.m.ensure(odd.id), /unknown kind: gone/);
    g.m.kindOf = () => '__proto__';
    await assert.rejects(g.m.ensure(g.uid), /unknown kind: __proto__/);
  } finally { g.close(); }
});

test('gating per account (Q7): an enabled kind is offered and created only for accounts it was granted to; revoking stops new ones, keeps existing', async () => {
  const g = await setup({ enabled: ['dsh', 'demo'] });
  try {
    const ids = async () => (await g.call('GET', '/gw/api/sandboxes')).json.kinds.map((k) => k.id);
    assert.deepEqual(await ids(), ['dsh'], 'enabled but not granted: not offered');
    const refused = await g.call('POST', '/gw/api/sandboxes', { name: 'No', kind: 'demo' });
    assert.equal(refused.status, 400);
    assert.equal(g.store.sandboxesOf(g.uid).length, 1, 'nothing was created');
    assert.equal(refused.json.error, (await g.call('POST', '/gw/api/sandboxes', { name: 'No', kind: 'nope' })).json.error, 'a kind that is off answers like one that does not exist');

    const r = g.store.setKindAccess('one@example.com', 'demo', true);
    assert.deepEqual([r.kinds, r.changed], [['demo'], true]);
    assert.equal(g.store.setKindAccess('one@example.com', 'demo', true).changed, false, 'granting twice changes nothing');
    assert.deepEqual(await ids(), ['dsh', 'demo']);
    const made = await g.call('POST', '/gw/api/sandboxes', { name: 'Yes', kind: 'demo' });
    assert.equal(made.status, 201);

    // another account is not affected by this one's grant
    const other = g.store.createUser('other@example.com', 'x');
    assert.deepEqual(g.store.allowedKinds(other), []);

    g.store.setKindAccess('one@example.com', 'demo', false);
    assert.deepEqual(await ids(), ['dsh']);
    assert.equal((await g.call('POST', '/gw/api/sandboxes', { name: 'Again', kind: 'demo' })).status, 400);
    assert.equal(g.store.sandbox(made.json.sandbox).kind, 'demo', 'the sandbox already made is kept');
    assert.equal(g.store.setKindAccess('nobody@example.com', 'demo', true), null, 'no such account');
  } finally { g.close(); }
});

test('a grant alone offers nothing while the operator has the kind off', async () => {
  const g = await setup({ enabled: ['dsh'] });
  try {
    g.store.setKindAccess('one@example.com', 'demo', true);
    assert.deepEqual((await g.call('GET', '/gw/api/sandboxes')).json.kinds.map((k) => k.id), ['dsh'], 'not enabled: the grant alone offers nothing');
    assert.equal((await g.call('POST', '/gw/api/sandboxes', { name: 'X', kind: 'demo' })).status, 400);
  } finally { g.close(); }
});

test('the list names the browser state the ACTIVE sandbox\'s kind needs, and null for a kind that needs none', async () => {
  const g = await setup({ enabled: ['dsh', 'demo'] });
  try {
    g.store.setKindAccess('one@example.com', 'demo', true);
    assert.equal((await g.call('GET', '/gw/api/sandboxes')).json.browserState, null, 'the harness sandbox is active');
    const made = await g.call('POST', '/gw/api/sandboxes', { name: 'Other', kind: 'demo', activate: true });
    assert.deepEqual(made.json.browserState, { localStorage: { demo_key: 'v' } });
    const back = await g.call('POST', `/gw/api/sandboxes/${g.uid}/activate`);
    assert.equal(back.json.browserState, null, 'switching back drops it');
  } finally { g.close(); }
});
