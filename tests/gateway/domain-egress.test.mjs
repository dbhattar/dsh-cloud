// Stage 3, gateway side (docs/design-verified-domains.md): an account's verified domains reach ITS ARTEX sandbox's own egress proxy by themselves: at once when
// one is verified or removed (no restart, no .env), and again whenever the sandbox starts. A running sandbox that is idle is restarted (volumes kept) so the
// new name is in its /etc/hosts; a busy one is left alone. Fakes for the runner and for ARTEX's panel. No Docker.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { KINDS } from '../../common/kinds.js';
import { hashPassword } from '../../gateway/src/auth.js';
import { loadConfig } from '../../gateway/src/config.js';
import { Store } from '../../gateway/src/db.js';
import { RunnerClient } from '../../gateway/src/runner.js';
import { SandboxManager } from '../../gateway/src/sandbox.js';
import { createGateway } from '../../gateway/src/server.js';

const base = { PUBLIC_URL: 'https://localhost/', RUNNER_URL: 'http://sandbox-runner:8090', RUNNER_SECRET: 'runner-secret-0123456789' };
const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJBUlRFWCJ9.c2lnbmF0dXJl';
const TOKEN = '61ea763ba0e9ab3bf0ca734bd04cf721';

async function fakeArtex() {
  const srv = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const send = (obj) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(obj));
      send(req.url === '/api/auth/status' ? { initialized: true } : { token: JWT });
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return { srv, port: srv.address().port };
}

/** A runner that keeps, per sandbox, the hosts its container was made with (for targetsCurrent) and the list its proxy holds. */
function fakeRunner() {
  const boxes = new Map();
  const proxy = new Map();
  const calls = [];
  const same = (a, b) => [...a].sort().join() === [...b].sort().join();
  return {
    boxes, proxy, calls,
    failSetEgress: false,
    async info(id, hosts) { const b = boxes.get(id); return b ? { running: b.running, startedAt: b.startedAt, llmManaged: true, volumeKey: b.volumeKey, kind: b.kind, targetsCurrent: same(b.hosts, hosts ?? []) } : null; },
    async create(id, _t, volumeKey = '', kind = 'dsh', egressHosts) { calls.push(['create', id, egressHosts]); boxes.set(id, { running: false, startedAt: null, volumeKey, kind, hosts: egressHosts ?? [] }); proxy.set(id, egressHosts ?? []); },
    async setEgress(id, hosts) { calls.push(['setEgress', id, hosts]); if (this.failSetEgress) throw new Error('runner PUT -> 500'); if (!boxes.has(id)) return false; proxy.set(id, hosts); return true; },
    async start(id) { calls.push(['start', id]); const b = boxes.get(id); b.running = true; b.startedAt = new Date().toISOString(); },
    async stop(id) { calls.push(['stop', id]); boxes.get(id).running = false; },
    async remove(id) { calls.push(['remove', id]); boxes.delete(id); },
    async logs() { return `Setup token for the /setup page: ${TOKEN}\n`; },
    async activity() { return { cpuNs: 0, memBytes: 0 }; },
    async list() { return []; },
    async diskUsage() { return []; },
  };
}

async function setup({ resolver } = {}) {
  const art = await fakeArtex();
  const kinds = { ...KINDS, artex: { ...KINDS.artex, port: art.port } };
  const cfg = loadConfig({ SANDBOX_UI: 'true', ...base, ENABLED_KINDS: 'dsh,artex' });
  const store = new Store(':memory:');
  const uid = store.createUser('alice@example.com', hashPassword('a-long-password-1'));
  const other = store.createUser('bob@example.com', hashPassword('a-long-password-1'));
  store.setKindAccess('alice@example.com', 'artex', true);
  store.setKindAccess('bob@example.com', 'artex', true);
  const sb = store.createSandbox(uid, { name: 'Tests', kind: 'artex' });
  const mine = store.createSandbox(uid, { name: 'Plain' });
  const theirs = store.createSandbox(other, { name: 'Theirs', kind: 'artex' });
  const runner = fakeRunner();
  const events = [];
  const m = new SandboxManager({
    runner, cfg, kinds, log: () => {}, audit: { record: (event, detail) => events.push({ event, ...detail }) },
    volumeKeyOf: (id) => store.volumeKeyOfSandbox(id), kindOf: (id) => store.kindOfSandbox(id) ?? 'dsh',
    ownerOf: (id) => store.ownerOfSandbox(id), sandboxIdsOf: (u) => store.sandboxesOf(u).map((s) => s.id),
    egressHostsOf: (id) => (store.kindOfSandbox(id) === 'artex' ? store.verifiedDomainsOf(store.ownerOfSandbox(id)) : undefined),
  });
  m.name = () => '127.0.0.1';
  const verify = (userId, domain) => { const d = store.declareDomain(userId, domain); store.markDomainChecked(userId, d.id, true); return d; };
  return { art, m, runner, store, uid, other, sb, mine, theirs, events, verify, cfg, close: () => art.srv.close() };
}

test('a sandbox that is created or started gets its account\'s verified domains on its own proxy before it runs, and only its own account\'s', async () => {
  const w = await setup();
  try {
    w.verify(w.uid, 'mine.example.org');
    w.verify(w.other, 'theirs.example.org');
    await w.m.ensure(w.sb.id);
    assert.deepEqual(w.runner.calls.filter((c) => c[0] === 'create'), [['create', w.sb.id, ['mine.example.org']]]);
    const order = w.runner.calls.map((c) => c[0]);
    assert.ok(order.indexOf('setEgress') < order.indexOf('start'), 'the proxy is ready before the sandbox starts');
    assert.deepEqual(w.runner.proxy.get(w.sb.id), ['mine.example.org']);
    await w.m.ensure(w.theirs.id);
    assert.deepEqual(w.runner.proxy.get(w.theirs.id), ['theirs.example.org']);
    // a domain removed while the sandbox was stopped is gone from the proxy at the next start
    w.runner.boxes.get(w.sb.id).running = false; w.m.cache.clear();
    w.store.removeDomain(w.uid, w.store.domainsOf(w.uid)[0].id);
    await w.m.ensure(w.sb.id);
    assert.deepEqual(w.runner.proxy.get(w.sb.id), []);
  } finally { w.close(); }
});

test('a start that cannot update the proxy fails instead of running with a stale list, and a plain sandbox is never reached', async () => {
  const w = await setup();
  try {
    w.verify(w.uid, 'mine.example.org');
    w.runner.failSetEgress = true;
    await assert.rejects(w.m.ensure(w.sb.id), /runner PUT/);
    assert.equal(w.runner.boxes.get(w.sb.id).running, false);
    w.runner.failSetEgress = false;
    assert.equal(w.m.egressHostsOf(w.mine.id), undefined, 'a dsh sandbox has no list');
    await w.runner.create(w.mine.id, undefined, w.store.volumeKeyOfSandbox(w.mine.id), 'dsh');
    w.runner.calls.length = 0;
    await w.m.syncEgress(w.uid);
    assert.equal(w.runner.calls.some((c) => c[1] === w.mine.id), false, 'and a sync never reaches it');
  } finally { w.close(); }
});

test('syncEgress: updates the proxy of a running sandbox at once and restarts it (volumes kept) so the name resolves; the account\'s other sandboxes and other accounts are untouched', async () => {
  const w = await setup();
  try {
    await w.m.ensure(w.sb.id); await w.m.ensure(w.theirs.id);
    await w.runner.create(w.mine.id, undefined, w.store.volumeKeyOfSandbox(w.mine.id), 'dsh'); // a dsh container exists too; it must be left alone
    w.runner.calls.length = 0;
    w.verify(w.uid, 'new.example.org');
    const r = await w.m.syncEgress(w.uid);
    assert.deepEqual(r, { restarted: [w.sb.id], deferred: [] });
    assert.deepEqual(w.runner.proxy.get(w.sb.id), ['new.example.org']);
    await w.m.inflight.get(w.sb.id); // the restart's start is under way when syncEgress returns
    assert.deepEqual(w.runner.calls.filter((c) => c[0] === 'create'), [['create', w.sb.id, ['new.example.org']]], 'the new container is made with the name');
    assert.ok(w.runner.calls.some((c) => c[0] === 'remove' && c[1] === w.sb.id));
    assert.equal(w.runner.calls.some((c) => c[1] === w.theirs.id || c[1] === w.mine.id), false, 'nobody else was touched');
    assert.equal(w.runner.boxes.get(w.sb.id).running, true, 'and it is running again with no one doing anything');
  } finally { w.close(); }
});

test('syncEgress: a busy sandbox is not restarted (the proxy is updated, the name follows at its next start); a stopped one is not started; a removal never restarts', async () => {
  const w = await setup();
  try {
    await w.m.ensure(w.sb.id);
    w.verify(w.uid, 'new.example.org');
    w.m.lastBusy.set(w.sb.id, { at: Date.now() });
    w.runner.calls.length = 0;
    assert.deepEqual(await w.m.syncEgress(w.uid), { restarted: [], deferred: [w.sb.id] });
    assert.deepEqual(w.runner.proxy.get(w.sb.id), ['new.example.org'], 'allowed at the proxy straight away');
    assert.equal(w.runner.calls.some((c) => c[0] === 'remove' || c[0] === 'stop'), false);
    // later, stopped: the next ordinary start recreates it with the name
    w.m.lastBusy.clear(); w.runner.boxes.get(w.sb.id).running = false; w.m.cache.clear();
    assert.deepEqual(await w.m.syncEgress(w.uid), { restarted: [], deferred: [] }, 'not started by a sync');
    assert.equal(w.runner.boxes.get(w.sb.id).running, false);
    await w.m.ensure(w.sb.id);
    assert.deepEqual(w.runner.boxes.get(w.sb.id).hosts, ['new.example.org']);
    // a removal: the proxy at once, no restart
    w.store.removeDomain(w.uid, w.store.domainsOf(w.uid)[0].id);
    w.runner.calls.length = 0;
    assert.deepEqual(await w.m.syncEgress(w.uid, { recreate: false }), { restarted: [], deferred: [] });
    assert.deepEqual(w.runner.proxy.get(w.sb.id), []);
    assert.equal(w.runner.calls.some((c) => c[0] === 'remove'), false);
  } finally { w.close(); }
});

test('syncEgress skips an account with no container yet (the create carries the list) and one with no ARTEX sandbox', async () => {
  const w = await setup();
  try {
    assert.deepEqual(await w.m.syncEgress(w.uid), { restarted: [], deferred: [] });
    assert.deepEqual(w.runner.calls, []);
    const plain = w.store.createUser('carol@example.com', 'h');
    assert.deepEqual(await w.m.syncEgress(plain), { restarted: [], deferred: [] });
  } finally { w.close(); }
});

test('RunnerClient: the account\'s hosts go in the create body, the status query and the PUT; a 404 on PUT is false', async () => {
  const seen = [];
  const fetchImpl = async (url, init) => { seen.push({ url, method: init.method, body: init.body }); return url.endsWith('/egress') && url.includes('/9/') ? new Response('{}', { status: 404 }) : new Response(url.endsWith('/egress') ? null : '{}', { status: url.endsWith('/egress') ? 204 : 200 }); };
  const c = new RunnerClient({ url: 'http://r:1', secret: 's', fetchImpl });
  await c.create(5, 'tok', 'k', 'artex', ['a.example.org']);
  assert.deepEqual(JSON.parse(seen[0].body), { llmToken: 'tok', volumeKey: 'k', kind: 'artex', egressHosts: ['a.example.org'] });
  await c.create(6, undefined, '', 'dsh');
  assert.equal(JSON.parse(seen[1].body ?? 'null')?.egressHosts, undefined);
  await c.info(5, ['a.example.org', 'b.example.org']);
  assert.match(seen[2].url, /\/5\?egressHosts=a\.example\.org%2Cb\.example\.org$/);
  assert.equal(await c.setEgress(5, ['a.example.org']), true);
  assert.deepEqual(JSON.parse(seen[3].body), { hosts: ['a.example.org'] });
  assert.equal(seen[3].method, 'PUT');
  assert.equal(await c.setEgress(9, []), false);
});

async function apiWorld({ failSync = false } = {}) {
  const store = new Store(':memory:');
  const a = store.createUser('alice@example.com', hashPassword('a-long-password-1'));
  store.setKindAccess('alice@example.com', 'artex', true);
  const cfg = loadConfig({ SANDBOX_UI: 'true', ...base, ENABLED_KINDS: 'dsh,artex' });
  const synced = [];
  const manager = new SandboxManager({ runner: { diskUsage: async () => [], list: async () => [], info: async () => null }, cfg, log: () => {}, volumeKeyOf: () => '', ownerOf: (id) => id, sandboxIdsOf: (u) => [u] });
  manager.syncEgress = async (owner, opts) => { synced.push([owner, opts]); if (failSync) throw new Error('runner unreachable'); return { restarted: [owner], deferred: [] }; };
  let published = [];
  const server = createGateway({ cfg, store, manager, log: () => {}, domainResolver: async () => published });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const cookie = `gw_session=${store.createSession(a, 600)}`;
  const call = (method, path, body) => new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request({ host: '127.0.0.1', port: server.address().port, method, path, headers: { connection: 'close', cookie, origin: 'https://localhost', ...(payload ? { 'content-type': 'application/json' } : {}) } }, (res) => { let t = ''; res.on('data', (d) => (t += d)); res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(t || 'null') })); });
    req.on('error', reject); req.end(payload);
  });
  return { store, a, synced, call, publish: (v) => (published = v), events: () => store.db.prepare('SELECT event, detail FROM audit ORDER BY id').all(), close: () => { server.closeAllConnections(); server.close(); } };
}

test('verifying a domain pushes it to the sandbox at once, a failed check does not, and removing one pushes the removal without a restart', async () => {
  const w = await apiWorld();
  try {
    const made = await w.call('POST', '/gw/api/domains', { domain: 'app.example.org' });
    const item = made.json.domains[0];
    assert.deepEqual(w.synced, [], 'declaring changes nothing');
    await w.call('POST', `/gw/api/domains/${item.id}/verify`);
    assert.deepEqual(w.synced, [], 'a failed check changes nothing');
    w.publish([[item.txtValue]]);
    assert.equal((await w.call('POST', `/gw/api/domains/${item.id}/verify`)).json.domains[0].status, 'verified');
    assert.deepEqual(w.synced, [[w.a, { recreate: true }]]);
    await w.call('POST', `/gw/api/domains/${item.id}/verify`);
    assert.equal(w.synced.length, 1, 'a verified domain checked again is not pushed again');
    await w.call('DELETE', `/gw/api/domains/${item.id}`);
    assert.deepEqual(w.synced[1], [w.a, { recreate: false }]);
    assert.ok(w.events().some((e) => e.event === 'domain.egress_sync'));
  } finally { w.close(); }
});

test('if the runner cannot be reached the person still gets their answer, the failure is audited, and the error text is not shown to them', async () => {
  const w = await apiWorld({ failSync: true });
  try {
    const item = (await w.call('POST', '/gw/api/domains', { domain: 'app.example.org' })).json.domains[0];
    w.publish([[item.txtValue]]);
    const r = await w.call('POST', `/gw/api/domains/${item.id}/verify`);
    assert.equal(r.status, 200);
    assert.equal(r.json.domains[0].status, 'verified');
    assert.equal(JSON.stringify(r.json).includes('unreachable'), false);
    assert.ok(w.events().some((e) => e.event === 'domain.egress_sync_failed'));
  } finally { w.close(); }
});

test('CLI domains revoke: removes the domain, then tries the account\'s proxy and, when the runner cannot be reached, says so and exits non-zero', () => {
  const dir = mkdtempSync(join(tmpdir(), 'domain-egress-cli-'));
  const store = new Store(join(dir, 'gateway.db'));
  const uid = store.createUser('alice@example.com', 'x');
  store.createSandbox(uid, { name: 'T', kind: 'artex' });
  const d = store.declareDomain(uid, 'app.example.org');
  store.markDomainChecked(uid, d.id, true);
  try {
    const r = spawnSync(process.execPath, [fileURLToPath(new URL('../../gateway/src/cli.js', import.meta.url)), 'domains', 'revoke', 'alice@example.com', 'app.example.org'], { env: { ...process.env, DATA_DIR: dir, RUNNER_URL: 'http://127.0.0.1:1', RUNNER_SECRET: 'runner-secret-0123456789', PUBLIC_URL: 'https://localhost/' }, encoding: 'utf8' });
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, /WARNING: could not update the account's egress proxy/);
    assert.deepEqual(store.verifiedDomainsOf(uid), [], 'it is removed from the account either way');
  } finally { store.db.close(); rmSync(dir, { recursive: true, force: true }); }
});
