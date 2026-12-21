// One egress proxy container per ARTEX sandbox (docs/design-verified-domains.md, stage 2): what it is made from, that it is hardened like the compose
// services, that a changed setting replaces it, that it goes with its network, and that it can never end up on, or be listed as, anything else.
// No Docker: an in-memory daemon.
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../../runner/src/config.js';
import { EGRESS_EXTRA_LABEL, EGRESS_FOR_LABEL, EGRESS_HASH_LABEL, buildProxySpec, proxyName } from '../../runner/src/egress.js';
import { Networks, networkName } from '../../runner/src/network.js';
import { createRunner } from '../../runner/src/server.js';

const SECRET = 'runner-secret-0123456789';
const envOf = (extra = {}) => ({ PUBLIC_URL: 'https://localhost/', RUNNER_SECRET: SECRET, LLM_PROXY_URL: 'http://llm-proxy:8081/', EGRESS_PROXY_URL: 'http://egress-proxy:3128', SHARED_ROLES: 'gateway,llm-proxy,egress-proxy', ARTEX_EGRESS_PROXY_URL: 'http://egress-proxy-artex:3128', EGRESS_PROXY_IMAGE: 'dshcloud-egress-proxy@sha256:abc123', ...extra });
const cfgOf = (extra) => loadConfig(envOf(extra));

function world() {
  const nets = {};
  const shared = { gateway: [{ Id: 'gateway-1', State: 'running' }], 'llm-proxy': [{ Id: 'llm-proxy-1', State: 'running' }], 'egress-proxy': [{ Id: 'egress-proxy-1', State: 'running' }] };
  const proxies = {};
  const created = [];
  const sandboxes = [];
  const docker = {
    nets, proxies, created, shared,
    async inspectNetwork(name) {
      const n = nets[name];
      return n ? { Name: name, Internal: true, Labels: n.Labels, IPAM: { Config: [{ Subnet: '172.30.0.0/24' }] }, Containers: Object.fromEntries(Object.entries(n.Containers).map(([id, c]) => [id, { IPv4Address: `${c.ip}/24` }])) } : null;
    },
    async createInternalNetwork(name, labels) { nets[name] = { Labels: labels, Containers: {} }; },
    async list(label) {
      if (label === 'dsh-cloud.egress-for') return Object.values(proxies).map((p) => ({ Id: p.Id, State: p.running ? 'running' : 'exited', Labels: p.spec.Labels }));
      if (label === 'dsh-cloud.user') return sandboxes; // what the runner lists as sandboxes
      return label.startsWith('dsh-cloud.role=') ? shared[label.split('=')[1]] ?? [] : [];
    },
    async connect(name, id, { aliases = [], ipv4 } = {}) { nets[name].Containers[id] = { aliases, ip: ipv4 }; },
    async disconnect(name, id) { delete nets[name].Containers[id]; },
    async listNetworks() { return Object.keys(nets).map((Name) => ({ Name })); },
    async inspect(name) { const p = proxies[name]; return p ? { Id: p.Id, State: { Running: p.running }, Config: { Labels: p.spec.Labels } } : null; },
    async create(name, spec) { created.push(name); proxies[name] = { Id: `${name}-${created.length}`, spec, running: false }; },
    async start(name) { proxies[name].running = true; },
    async remove(name) { const p = proxies[name]; if (!p) return; for (const n of Object.values(nets)) delete n.Containers[p.Id]; delete proxies[name]; },
    async removeNetwork(name) { if (Object.keys(nets[name]?.Containers ?? {}).length) throw new Error('network has active endpoints'); delete nets[name]; },
  };
  return { docker, nets, proxies, created, shared, attached: (name) => Object.keys(nets[name].Containers).sort() };
}

test('the proxy spec: strict scope, the operator\'s list, the uplink network first, hardened, and nothing from a request', () => {
  const cfg = cfgOf({ PENTEST_TARGET_HOST: 'preprod.example.org', ARTEX_EGRESS_ALLOW_HOSTS: 'a.example.org, preprod.example.org,*.b.example.org', ARTEX_EGRESS_BASE_HOSTS: 'registry.npmjs.org', ARTEX_EGRESS_ALLOWED_PORTS: '80, 443,8443', EGRESS_RATE_PER_SOURCE: '50', EGRESS_LIMIT_WAIT_SECONDS: '' });
  const { spec, hash } = buildProxySpec(cfg, 1000001);
  assert.equal(spec.Image, 'dshcloud-egress-proxy@sha256:abc123');
  assert.deepEqual(spec.Env, ['ALLOWED_PORTS=80,443,8443', 'EGRESS_ALLOW_HOSTS=preprod.example.org,a.example.org,*.b.example.org', 'EGRESS_BASE_HOSTS=registry.npmjs.org', 'EGRESS_SCOPE_STRICT=1', 'RATE_PER_SOURCE=50']);
  assert.equal(spec.HostConfig.NetworkMode, 'dsh-sandboxes', 'it starts on the network that has internet; the sandbox network is added after');
  assert.deepEqual(spec.HostConfig.CapDrop, ['ALL']);
  assert.deepEqual(spec.HostConfig.SecurityOpt, ['no-new-privileges']);
  assert.equal(spec.HostConfig.ReadonlyRootfs, true);
  assert.equal(spec.HostConfig.PidsLimit, 512);
  for (const forbidden of ['Binds', 'Privileged', 'Devices', 'PortBindings', 'CapAdd', 'PidMode', 'IpcMode', 'UsernsMode']) assert.equal(spec.HostConfig[forbidden], undefined, forbidden);
  assert.deepEqual(Object.keys(spec.Labels).sort(), [EGRESS_HASH_LABEL, EGRESS_FOR_LABEL, EGRESS_EXTRA_LABEL].sort(), 'no role label (every network would attach it) and no user label (it would be listed as a sandbox)');
  assert.equal(spec.Labels[EGRESS_HASH_LABEL], hash);
  assert.equal(buildProxySpec(cfg, 1000002).hash, hash, 'the hash is of the settings, not of whose proxy it is');
  assert.notEqual(buildProxySpec(cfgOf({ ARTEX_EGRESS_ALLOW_HOSTS: 'other.example.org' }), 1000001).hash, hash);
  assert.deepEqual(buildProxySpec(cfgOf(), 1).spec.Env, ['ALLOWED_PORTS=80,443', 'EGRESS_SCOPE_STRICT=1'], 'with nothing named, strict scope with the built-in base list: nothing beyond it is reachable');
});

test('the configuration is checked: the image is required with the ARTEX proxy, and a hostile value never reaches the container environment', () => {
  assert.throws(() => cfgOf({ EGRESS_PROXY_IMAGE: '' }), /EGRESS_PROXY_IMAGE/);
  assert.throws(() => cfgOf({ EGRESS_PROXY_IMAGE: 'img; rm -rf /' }), /EGRESS_PROXY_IMAGE/);
  assert.equal(loadConfig(envOf({ ARTEX_EGRESS_PROXY_URL: '', EGRESS_PROXY_IMAGE: '' })).artexProxy, null, 'no ARTEX proxy configured: no image needed, no proxy made');
  for (const [k, v] of [['ARTEX_EGRESS_ALLOW_HOSTS', 'a.example.org\nEGRESS_SCOPE_STRICT=0'], ['ARTEX_EGRESS_ALLOW_HOSTS', 'a.example.org;x'], ['ARTEX_EGRESS_ALLOW_HOSTS', 'a b'], ['PENTEST_TARGET_HOST', 'x=y'], ['ARTEX_EGRESS_BASE_HOSTS', '$(id)'], ['ARTEX_EGRESS_ALLOWED_PORTS', '80;443'], ['ARTEX_EGRESS_ALLOWED_PORTS', 'x'], ['EGRESS_RATE_PER_SOURCE', '1e3'], ['EGRESS_RATE_PER_SOURCE', '-1'], ['EGRESS_UPLINK_NETWORK', 'a b']]) {
    assert.throws(() => cfgOf({ [k]: v }), new RegExp(k), `${k}=${JSON.stringify(v)}`);
  }
  assert.equal(cfgOf({ EGRESS_UPLINK_NETWORK: 'my-net' }).artexProxy.uplink, 'my-net');
});

test('an ARTEX network gets its own proxy: made once, running, on the network at the pinned address; a harness network makes none; two sandboxes get two proxies', async () => {
  const w = world();
  const networks = new Networks({ docker: w.docker, cfg: cfgOf(), log: () => {} });
  await networks.ensure(1);
  assert.deepEqual(w.created, [], 'a harness sandbox makes no proxy');
  const a = await networks.ensure(1000001, 'artex');
  await networks.ensure(1000001, 'artex'); // again: nothing new
  await networks.ensure(1000002, 'artex');
  assert.deepEqual(w.created, ['dsh-egx-1000001', 'dsh-egx-1000002']);
  assert.equal(w.proxies['dsh-egx-1000001'].running, true);
  const mine = w.nets[networkName(1000001)].Containers[w.proxies['dsh-egx-1000001'].Id];
  assert.equal(mine.ip, a['egress-proxy-artex']);
  assert.equal(w.attached(networkName(1000001)).includes(w.proxies['dsh-egx-1000002'].Id), false, "one sandbox's network does not hold another's proxy");
  assert.equal(w.attached(networkName(1000002)).includes(w.proxies['dsh-egx-1000001'].Id), false);
});

test('a changed setting replaces every proxy (same address, same name); an unchanged one is left alone', async () => {
  const w = world();
  const before = new Networks({ docker: w.docker, cfg: cfgOf({ ARTEX_EGRESS_ALLOW_HOSTS: 'a.example.org' }), log: () => {} });
  const addr = (await before.ensure(1000001, 'artex'))['egress-proxy-artex'];
  await before.ensure(1000002, 'artex');
  const firstId = w.proxies['dsh-egx-1000001'].Id;
  await before.reconcile();
  assert.equal(w.proxies['dsh-egx-1000001'].Id, firstId, 'nothing changed, nothing replaced');
  const after = new Networks({ docker: w.docker, cfg: cfgOf({ ARTEX_EGRESS_ALLOW_HOSTS: 'a.example.org,b.example.org' }), log: () => {} });
  await after.reconcile();
  assert.notEqual(w.proxies['dsh-egx-1000001'].Id, firstId);
  assert.match(w.proxies['dsh-egx-1000001'].spec.Env.join(' '), /EGRESS_ALLOW_HOSTS=a\.example\.org,b\.example\.org/);
  assert.equal(w.nets[networkName(1000001)].Containers[w.proxies['dsh-egx-1000001'].Id].ip, addr, 'back on the same address, so the sandbox\'s /etc/hosts stays valid');
  assert.equal(w.proxies['dsh-egx-1000002'].running, true);
  assert.equal(Object.keys(w.proxies).length, 2);
});

test('the proxy goes with its network, and only its own; a plain sandbox removal keeps both', async () => {
  const w = world();
  const cfg = cfgOf();
  const networks = new Networks({ docker: w.docker, cfg, log: () => {} });
  await networks.ensure(1000001, 'artex');
  await networks.ensure(1000002, 'artex');
  await networks.remove(1000001);
  assert.deepEqual(Object.keys(w.proxies), ['dsh-egx-1000002']);
  assert.equal(w.nets[networkName(1000001)], undefined, 'the network could be removed: nothing was left on it');
  assert.ok(w.nets[networkName(1000002)]);
  const srv = createRunner({ cfg, docker: { ...w.docker, remove: w.docker.remove }, networks, log: () => {} });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const del = (q) => fetch(`http://127.0.0.1:${srv.address().port}/v1/sandboxes/1000002${q}`, { method: 'DELETE', headers: { authorization: `Bearer ${SECRET}` } });
    assert.equal((await del('')).status, 204);
    assert.ok(w.proxies['dsh-egx-1000002'], 'deleting the container alone keeps the network and its proxy');
    assert.equal((await del('?network=1')).status, 204);
    assert.deepEqual(Object.keys(w.proxies), []);
  } finally { srv.closeAllConnections(); srv.close(); }
});

test('a proxy whose network is gone is removed by the next reconcile; one whose network exists is kept', async () => {
  const w = world();
  const networks = new Networks({ docker: w.docker, cfg: cfgOf(), log: () => {} });
  await networks.ensure(1000001, 'artex');
  await networks.ensure(1000002, 'artex');
  w.proxies['dsh-egx-1000003'] = { Id: 'orphan', running: true, spec: { Labels: { [EGRESS_FOR_LABEL]: '1000003' } } };
  w.proxies['dsh-egx-weird'] = { Id: 'weird', running: true, spec: { Labels: { [EGRESS_FOR_LABEL]: '../x' } } };
  await networks.reconcile();
  assert.deepEqual(Object.keys(w.proxies).sort(), ['dsh-egx-1000001', 'dsh-egx-1000002', 'dsh-egx-weird'], 'the orphan is gone; a label that is not a sandbox id is not acted on');
});

test('the shared ARTEX proxy of earlier releases is taken off an ARTEX network and never trusted again', async () => {
  const w = world();
  w.shared['egress-proxy-artex'] = [{ Id: 'egress-proxy-artex-1', State: 'running' }];
  const networks = new Networks({ docker: w.docker, cfg: cfgOf(), log: () => {} });
  await networks.ensure(1000001, 'artex');
  w.nets[networkName(1000001)].Containers['egress-proxy-artex-1'] = { aliases: ['egress-proxy-artex'], ip: '172.30.0.9' }; // attached by the old release
  await networks.reconcile();
  assert.deepEqual(w.attached(networkName(1000001)).filter((id) => id.startsWith('egress-proxy')), []);
  assert.ok(w.attached(networkName(1000001)).includes(w.proxies['dsh-egx-1000001'].Id));
  await networks.ensure(1, 'dsh');
  assert.equal(w.attached(networkName(1)).includes('egress-proxy-artex-1'), false, 'and it never joins a harness network');
});

test('a start and a reconcile at the same moment make one proxy, not two', async () => {
  const w = world();
  const networks = new Networks({ docker: w.docker, cfg: cfgOf(), log: () => {} });
  await networks.ensure(1000001, 'artex');
  await Promise.all([networks.reconcile(), networks.reconcile(), networks.attachShared(networkName(1000001), 'artex'), networks.ensureProxy(networkName(1000001), 1000001, '172.30.0.254')]);
  assert.deepEqual(w.created, ['dsh-egx-1000001'], 'created once');
});

test('proxies are not sandboxes: the runner never lists them, and their names cannot be reached through the sandbox routes', async () => {
  const w = world();
  const cfg = cfgOf();
  const networks = new Networks({ docker: w.docker, cfg, log: () => {} });
  await networks.ensure(1000001, 'artex');
  const srv = createRunner({ cfg, docker: w.docker, networks, log: () => {} });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const get = (path) => fetch(`http://127.0.0.1:${srv.address().port}${path}`, { headers: { authorization: `Bearer ${SECRET}` } });
    assert.deepEqual(await (await get('/v1/sandboxes')).json(), [], 'the listing asks for the sandbox label, which a proxy does not carry');
    for (const id of ['egx-1000001', '..%2Fdsh-egx-1000001']) assert.ok([400, 404].includes((await get(`/v1/sandboxes/${id}`)).status), id);
  } finally { srv.closeAllConnections(); srv.close(); }
});
