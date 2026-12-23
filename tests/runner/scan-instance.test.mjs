// Slice S2, runner side (docs/design-scan-service.md): a scan instance (an id in the scan range, common/scan-ids.js) is an ARTEX sandbox that reaches exactly
// its one verified host: none of the operator's allowed hosts or targets, and no other kind, host count or id shape. In-memory daemon, no Docker.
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

async function withServer(fn) {
  const w = world();
  const cfg = cfgOf({ ARTEX_TARGET_HOSTS: 'preprod.example.org', ARTEX_EGRESS_ALLOW_HOSTS: 'op.example.org', PENTEST_TARGET_HOST: 'pentest.example.org' });
  const networks = new Networks({ docker: w.docker, cfg, log: () => {} });
  const resolved = [];
  const srv = createRunner({ cfg, docker: w.docker, networks, log: () => {}, resolve: async (name) => { resolved.push(name); return '93.184.216.34'; } });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const call = (method, path, body) => fetch(`http://127.0.0.1:${srv.address().port}${path}`, { method, headers: { authorization: `Bearer ${SECRET}`, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  try { await fn({ w, call, resolved }); } finally { srv.closeAllConnections(); srv.close(); }
}


const SCAN = 900000007;

test('a scan instance reaches exactly its one host: the operator\'s allowed hosts and targets are not on its proxy, in its /etc/hosts or in its targets label', async () => {
  await withServer(async ({ w, call, resolved }) => {
    assert.equal((await call('POST', `/v1/sandboxes/${SCAN}`, { kind: 'artex', egressHosts: ['client.example.org'] })).status, 201);
    assert.equal(allowOf(w.proxies[`dsh-egx-${SCAN}`]), 'client.example.org');
    assert.deepEqual(resolved, ['client.example.org'], 'only that name is resolved');
    const spec = w.sandboxes[`dsh-sbx-${SCAN}`];
    assert.equal(spec.Labels[TARGETS_LABEL], 'client.example.org');
    assert.equal(spec.HostConfig.ExtraHosts.some((h) => /preprod|pentest|op\.example/.test(h)), false);
  });
});

test('an ordinary sandbox id is unchanged by the scan rule: it still gets the operator\'s hosts and targets beside its own', async () => {
  await withServer(async ({ w, call, resolved }) => {
    assert.equal((await call('POST', '/v1/sandboxes/1000001', { kind: 'artex', egressHosts: ['mine.example.org'] })).status, 201);
    assert.equal(allowOf(w.proxies['dsh-egx-1000001']), 'pentest.example.org,op.example.org,mine.example.org');
    assert.deepEqual(resolved.sort(), ['mine.example.org', 'preprod.example.org']);
    assert.equal(w.sandboxes['dsh-sbx-1000001'].Labels[TARGETS_LABEL].includes('preprod.example.org'), true);
    // the edge of the range: the last id below the scan range is an ordinary one
    assert.equal((await call('POST', '/v1/sandboxes/899999999', { kind: 'artex' })).status, 201);
    assert.match(allowOf(w.proxies['dsh-egx-899999999']), /op\.example\.org/);
  });
});

test('an id in the scan range is refused unless it is an ARTEX sandbox with exactly one host, and nothing is made', async () => {
  await withServer(async ({ w, call }) => {
    for (const [body, why] of [[{}, 'harness kind, no host'], [{ kind: 'artex' }, 'no host'], [{ kind: 'artex', egressHosts: [] }, 'empty list'], [{ kind: 'artex', egressHosts: ['a.example.org', 'b.example.org'] }, 'two hosts']]) {
      const r = await call('POST', `/v1/sandboxes/${SCAN}`, body);
      assert.equal(r.status, 400, why);
    }
    assert.deepEqual(w.created, [], 'no container, no proxy, no network');
    assert.deepEqual(Object.keys(w.nets), []);
  });
});

test('the one-host rule survives a reconcile round, a start, and a PUT of the same host; a PUT of none or two is refused', async () => {
  await withServer(async ({ w, call }) => {
    await call('POST', `/v1/sandboxes/${SCAN}`, { kind: 'artex', egressHosts: ['client.example.org'] });
    const before = w.proxies[`dsh-egx-${SCAN}`].Id;
    const networks = new Networks({ docker: w.docker, cfg: cfgOf({ ARTEX_EGRESS_ALLOW_HOSTS: 'op.example.org' }), log: () => {} });
    await networks.reconcile();
    await networks.attachShared(networkName(SCAN), 'artex');
    assert.equal(w.proxies[`dsh-egx-${SCAN}`].Id, before, 'not replaced');
    assert.equal(allowOf(w.proxies[`dsh-egx-${SCAN}`]), 'client.example.org');
    assert.equal((await call('PUT', `/v1/sandboxes/${SCAN}/egress`, { hosts: ['client.example.org'] })).status, 204);
    assert.equal(allowOf(w.proxies[`dsh-egx-${SCAN}`]), 'client.example.org');
    for (const hosts of [[], ['a.example.org', 'b.example.org']]) assert.equal((await call('PUT', `/v1/sandboxes/${SCAN}/egress`, { hosts })).status, 400, JSON.stringify(hosts));
    assert.equal(allowOf(w.proxies[`dsh-egx-${SCAN}`]), 'client.example.org', 'unchanged after the refusals');
  });
});

test('status of a scan instance: its targets are current with its own host, and not with another', async () => {
  await withServer(async ({ call }) => {
    await call('POST', `/v1/sandboxes/${SCAN}`, { kind: 'artex', egressHosts: ['client.example.org'] });
    const get = async (q) => (await (await call('GET', `/v1/sandboxes/${SCAN}${q}`)).json()).targetsCurrent;
    assert.equal(await get('?egressHosts=client.example.org'), true);
    assert.equal(await get('?egressHosts=other.example.org'), false);
  });
});
