// Stage 3, runner side (docs/design-verified-domains.md): an account's own hosts (its verified domains, sent by the gateway) are added to ITS sandbox's
// proxy only, replace that proxy when they change, survive reconcile rounds, are scan targets too, and are checked as exact host names before they get
// anywhere. In-memory daemon, no Docker.
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../../runner/src/config.js';
import { EGRESS_EXTRA_LABEL, buildProxySpec, proxyName } from '../../runner/src/egress.js';
import { Networks, networkName } from '../../runner/src/network.js';
import { createRunner } from '../../runner/src/server.js';
import { TARGETS_LABEL } from '../../runner/src/spec.js';

const SECRET = 'runner-secret-0123456789';
const cfgOf = (extra = {}) => loadConfig({ PUBLIC_URL: 'https://localhost/', RUNNER_SECRET: SECRET, LLM_PROXY_URL: 'http://llm-proxy:8081/', EGRESS_PROXY_URL: 'http://egress-proxy:3128', SHARED_ROLES: 'gateway,llm-proxy,egress-proxy', ARTEX_EGRESS_PROXY_URL: 'http://egress-proxy-artex:3128', EGRESS_PROXY_IMAGE: 'dshcloud-egress-proxy:test', ...extra });
const allowOf = (proxy) => (proxy.spec.Env.find((e) => e.startsWith('EGRESS_ALLOW_HOSTS=')) ?? '').replace('EGRESS_ALLOW_HOSTS=', '');

function world() {
  const nets = {}, proxies = {}, sandboxes = {};
  const created = [];
  const shared = { gateway: [{ Id: 'gateway-1', State: 'running' }], 'llm-proxy': [{ Id: 'llm-proxy-1', State: 'running' }], 'egress-proxy': [{ Id: 'egress-proxy-1', State: 'running' }] };
  const docker = {
    nets, proxies, sandboxes, created,
    async inspectNetwork(name) { const n = nets[name]; return n ? { Name: name, Internal: true, Labels: n.Labels, IPAM: { Config: [{ Subnet: '172.30.0.0/24' }] }, Containers: Object.fromEntries(Object.entries(n.Containers).map(([id, c]) => [id, { IPv4Address: `${c.ip}/24` }])) } : null; },
    async createInternalNetwork(name, labels) { nets[name] = { Labels: labels, Containers: {} }; },
    async list(label) { if (label === 'dsh-cloud.egress-for') return Object.values(proxies).map((p) => ({ Id: p.Id, State: 'running', Labels: p.spec.Labels })); return label.startsWith('dsh-cloud.role=') ? shared[label.split('=')[1]] ?? [] : []; },
    async connect(name, id, { aliases = [], ipv4 } = {}) { if (ipv4 && Object.values(nets[name].Containers).some((c) => c.ip === ipv4)) throw new Error('docker network connect -> 403: Address already in use'); nets[name].Containers[id] = { aliases, ip: ipv4 }; },
    async disconnect(name, id) { delete nets[name].Containers[id]; },
    async listNetworks() { return Object.keys(nets).map((Name) => ({ Name })); },
    async inspect(name) {
      if (proxies[name]) return { Id: proxies[name].Id, State: { Running: proxies[name].running }, Config: { Labels: proxies[name].spec.Labels } };
      const c = sandboxes[name];
      return c ? { Id: `${name}-id`, State: { Running: false }, Config: { Labels: c.Labels }, HostConfig: { Runtime: c.HostConfig.Runtime } } : null;
    },
    async create(name, spec) { created.push(name); if (name.startsWith('dsh-egx-')) proxies[name] = { Id: `${name}-${created.length}`, spec, running: false }; else sandboxes[name] = spec; },
    async start(name) { if (proxies[name]) proxies[name].running = true; },
    async remove(name) { const p = proxies[name]; if (p) { for (const n of Object.values(nets)) delete n.Containers[p.Id]; delete proxies[name]; } delete sandboxes[name]; },
    async removeNetwork(name) { delete nets[name]; },
  };
  return { docker, nets, proxies, sandboxes, created };
}

test('the proxy spec adds the account\'s hosts to the operator\'s scope: a union, no duplicates, any order the same, recorded in a label, and the hash tells them apart', () => {
  const cfg = cfgOf({ ARTEX_EGRESS_ALLOW_HOSTS: 'op.example.org' });
  const none = buildProxySpec(cfg, 1000001);
  const one = buildProxySpec(cfg, 1000001, ['b.example.org']);
  const two = buildProxySpec(cfg, 1000001, ['b.example.org', 'a.example.org', 'op.example.org', 'a.example.org']);
  assert.match(one.spec.Env.join(' '), /EGRESS_ALLOW_HOSTS=op\.example\.org,b\.example\.org/);
  assert.match(two.spec.Env.join(' '), /EGRESS_ALLOW_HOSTS=op\.example\.org,a\.example\.org,b\.example\.org(?!,)/);
  assert.equal(two.spec.Labels[EGRESS_EXTRA_LABEL], 'a.example.org,b.example.org,op.example.org');
  assert.equal(buildProxySpec(cfg, 5, ['a.example.org', 'b.example.org']).hash, buildProxySpec(cfg, 6, ['b.example.org', 'a.example.org']).hash, 'order and whose it is do not matter');
  assert.equal(new Set([none.hash, one.hash, two.hash]).size, 3);
  assert.equal(buildProxySpec(cfgOf(), 1, ['a.example.org']).spec.Env.some((e) => e.startsWith('EGRESS_ALLOW_HOSTS=a.example.org')), true, 'with no operator list the account\'s hosts are the whole scope beyond the base list');
});

test('Networks: an account\'s hosts go to its own proxy only; a reconcile round keeps them; setProxyHosts replaces the proxy on the same address and only when the list changed', async () => {
  const w = world();
  const networks = new Networks({ docker: w.docker, cfg: cfgOf(), log: () => {} });
  const addr = (await networks.ensure(1000001, 'artex', ['mine.example.org']))['egress-proxy-artex'];
  await networks.ensure(1000002, 'artex', ['yours.example.org']);
  assert.equal(allowOf(w.proxies['dsh-egx-1000001']), 'mine.example.org');
  assert.equal(allowOf(w.proxies['dsh-egx-1000002']), 'yours.example.org', "one account's domain is not in the other's proxy");
  const first = w.proxies['dsh-egx-1000001'].Id;
  await networks.reconcile();
  await networks.attachShared(networkName(1000001), 'artex'); // what a sandbox start does: it does not know the list
  assert.equal(w.proxies['dsh-egx-1000001'].Id, first, 'nothing replaced');
  assert.equal(allowOf(w.proxies['dsh-egx-1000001']), 'mine.example.org', 'and the list is not lost');
  assert.equal(await networks.setProxyHosts(1000001, ['mine.example.org']), true);
  assert.equal(w.proxies['dsh-egx-1000001'].Id, first, 'the same list leaves the proxy alone');
  assert.equal(await networks.setProxyHosts(1000001, ['mine.example.org', 'more.example.org']), true);
  assert.notEqual(w.proxies['dsh-egx-1000001'].Id, first);
  assert.equal(allowOf(w.proxies['dsh-egx-1000001']), 'mine.example.org,more.example.org');
  assert.equal(w.nets[networkName(1000001)].Containers[w.proxies['dsh-egx-1000001'].Id].ip, addr, 'same address');
  await networks.setProxyHosts(1000001, []); // a revoked domain leaves at once
  assert.equal(allowOf(w.proxies['dsh-egx-1000001']), '');
  assert.equal(allowOf(w.proxies['dsh-egx-1000002']), 'yours.example.org', 'the other account is untouched');
  assert.equal(await networks.setProxyHosts(1000009, ['x.example.org']), false, 'no network, nothing to set');
});

test('a proxy made by stage 2 (no label) is not replaced when the runner starts without knowing the list', async () => {
  const w = world();
  const networks = new Networks({ docker: w.docker, cfg: cfgOf({ ARTEX_EGRESS_ALLOW_HOSTS: 'op.example.org' }), log: () => {} });
  await networks.ensure(1000001, 'artex');
  const id = w.proxies['dsh-egx-1000001'].Id;
  delete w.proxies['dsh-egx-1000001'].spec.Labels[EGRESS_EXTRA_LABEL]; // as stage 2 made it
  await networks.reconcile();
  assert.equal(w.proxies['dsh-egx-1000001'].Id, id);
});

async function withServer(fn) {
  const w = world();
  const cfg = cfgOf({ ARTEX_TARGET_HOSTS: 'preprod.example.org' });
  const networks = new Networks({ docker: w.docker, cfg, log: () => {} });
  const resolved = [];
  const srv = createRunner({ cfg, docker: w.docker, networks, log: () => {}, resolve: async (name) => { resolved.push(name); return '93.184.216.34'; } });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const call = (method, path, body) => fetch(`http://127.0.0.1:${srv.address().port}${path}`, { method, headers: { authorization: `Bearer ${SECRET}`, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  try { await fn({ w, call, resolved }); } finally { srv.closeAllConnections(); srv.close(); }
}

test('creating an ARTEX sandbox with the account\'s hosts: they are on its proxy, resolved into its /etc/hosts, and in its targets label beside the operator\'s', async () => {
  await withServer(async ({ w, call, resolved }) => {
    assert.equal((await call('POST', '/v1/sandboxes/1000001', { kind: 'artex', egressHosts: ['mine.example.org', 'mine.example.org'] })).status, 201);
    assert.equal(allowOf(w.proxies['dsh-egx-1000001']), 'mine.example.org');
    assert.deepEqual(resolved.sort(), ['mine.example.org', 'preprod.example.org']);
    const spec = w.sandboxes['dsh-sbx-1000001'];
    assert.equal(spec.Labels[TARGETS_LABEL], 'mine.example.org,preprod.example.org');
    assert.ok(spec.HostConfig.ExtraHosts.some((h) => h.startsWith('mine.example.org:93.184.216.34')));
    assert.equal((await call('POST', '/v1/sandboxes/1', { egressHosts: ['mine.example.org'] })).status, 400, 'a harness sandbox takes none');
    assert.equal(w.sandboxes['dsh-sbx-1'], undefined, 'and nothing was made');
  });
});

test('status says whether the container carries the targets INCLUDING the account\'s own hosts the gateway names', async () => {
  await withServer(async ({ call }) => {
    await call('POST', '/v1/sandboxes/1000001', { kind: 'artex' });
    const get = async (q) => (await (await call('GET', `/v1/sandboxes/1000001${q}`)).json()).targetsCurrent;
    assert.equal(await get(''), true);
    assert.equal(await get('?egressHosts=new.example.org'), false, 'a domain verified since the container was made');
    assert.equal((await call('POST', '/v1/sandboxes/1000002', { kind: 'artex', egressHosts: ['new.example.org'] })).status, 201);
    assert.equal((await (await call('GET', '/v1/sandboxes/1000002?egressHosts=new.example.org')).json()).targetsCurrent, true);
    assert.equal((await (await call('GET', '/v1/sandboxes/1000002')).json()).targetsCurrent, false, 'asked without it, the container carries more than is wanted: stale the other way too');
  });
});

test('PUT egress: the account\'s hosts replace the proxy\'s now, without touching the sandbox; hostile input is a 400 before anything changes', async () => {
  await withServer(async ({ w, call }) => {
    await call('POST', '/v1/sandboxes/1000001', { kind: 'artex' });
    await call('POST', '/v1/sandboxes/1', {});
    const sandboxBefore = w.sandboxes['dsh-sbx-1000001'];
    assert.equal((await call('PUT', '/v1/sandboxes/1000001/egress', { hosts: ['mine.example.org'] })).status, 204);
    assert.equal(allowOf(w.proxies['dsh-egx-1000001']), 'mine.example.org');
    assert.equal(w.sandboxes['dsh-sbx-1000001'], sandboxBefore, 'the sandbox container was not recreated');
    const before = w.proxies['dsh-egx-1000001'].Id;
    for (const bad of [['*.example.org'], ['Mine.example.org'], ['mine.example.org '], ['10.0.0.1'], ['localhost'], ['a.example.org:443'], ['https://a.example.org'], [''], [5], [null], ['a'.repeat(300) + '.org'], Array.from({ length: 11 }, (_, i) => `h${i}.example.org`), 'a.example.org', { 0: 'a.example.org' }, null, undefined, ['__proto__.example.org\n']]) {
      const r = await call('PUT', '/v1/sandboxes/1000001/egress', { hosts: bad });
      assert.equal(r.status, 400, JSON.stringify(bad));
    }
    assert.equal(w.proxies['dsh-egx-1000001'].Id, before, 'nothing changed');
    assert.equal((await call('PUT', '/v1/sandboxes/1/egress', { hosts: [] })).status, 400, 'a harness sandbox has no proxy of its own');
    assert.equal((await call('PUT', '/v1/sandboxes/777/egress', { hosts: [] })).status, 404);
    assert.equal((await call('PUT', '/v1/sandboxes/0/egress', { hosts: [] })).status, 400);
    assert.equal((await fetch(`http://x`, { method: 'GET' }).catch(() => ({ status: 0 }))).status, 0);
  });
});

test('PUT egress and the new create field need the runner secret', async () => {
  await withServer(async ({ w }) => {
    // reuse the same server with no credentials: a second request without the header
    const cfg = cfgOf();
    const srv = createRunner({ cfg, docker: w.docker, networks: new Networks({ docker: w.docker, cfg, log: () => {} }), log: () => {} });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    try {
      const url = `http://127.0.0.1:${srv.address().port}/v1/sandboxes/1000001`;
      assert.equal((await fetch(`${url}/egress`, { method: 'PUT', body: '{"hosts":["a.example.org"]}' })).status, 401);
      assert.equal((await fetch(url, { method: 'POST', body: '{"kind":"artex","egressHosts":["a.example.org"]}' })).status, 401);
    } finally { srv.closeAllConnections(); srv.close(); }
    assert.equal(w.created.length, 0);
  });
});

test('PUT egress on a network that predates kinds: the open proxy holding the dedicated proxy\'s address is taken off first (the failure seen on the first deploy: Address already in use)', async () => {
  const w = world();
  const cfg = cfgOf();
  const networks = new Networks({ docker: w.docker, cfg, log: () => {} });
  const name = networkName(1000001);
  w.nets[name] = { Labels: { 'dsh-cloud.user': '1000001' }, Containers: {} }; // no kind label: made before kinds
  const net = await w.docker.inspectNetwork(name);
  const want = networks.addresses(net, 'artex')[cfg.artexEgressRole];
  w.nets[name].Containers['egress-proxy-1'] = { aliases: ['egress-proxy'], ip: want }; // the open proxy sits on that address, as on the server
  await assert.doesNotReject(networks.setProxyHosts(1000001, ['mine.example.org']));
  assert.equal(w.nets[name].Containers['egress-proxy-1'], undefined, 'the open proxy is detached');
  assert.equal(w.nets[name].Containers[w.proxies['dsh-egx-1000001'].Id].ip, want);
  assert.equal(allowOf(w.proxies['dsh-egx-1000001']), 'mine.example.org');
});
