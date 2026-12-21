// Which shared services a sandbox's network gets, by kind (docs/research-artex.md, "Egress policy"): the harness's network gets the gateway, the llm-proxy and the
// open egress proxy; an ARTEX sandbox's network gets the gateway, the llm-proxy and ITS OWN egress proxy container (docs/design-verified-domains.md, stage 2) and the
// open egress proxy is NOT on it at all (the tools inside ARTEX can set any proxy variable, so the network is the boundary, not the environment); and an ARTEX
// proxy is on no other network, not even another ARTEX sandbox's.
// No Docker: an in-memory daemon.
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../../runner/src/config.js';
import { NET_KIND_LABEL, Networks, networkName } from '../../runner/src/network.js';
import { createRunner } from '../../runner/src/server.js';

const SECRET = 'runner-secret-0123456789';
const cfgOf = (extra = {}) => loadConfig({ PUBLIC_URL: 'https://localhost/', RUNNER_SECRET: SECRET, LLM_PROXY_URL: 'http://llm-proxy:8081/', EGRESS_PROXY_URL: 'http://egress-proxy:3128', SHARED_ROLES: 'gateway,llm-proxy,egress-proxy', ARTEX_EGRESS_PROXY_URL: 'http://egress-proxy-artex:3128', EGRESS_PROXY_IMAGE: 'dshcloud-egress-proxy:test', ...extra });
const ROLES = ['gateway', 'llm-proxy', 'egress-proxy'];

function world() {
  const nets = {};
  const containers = Object.fromEntries(ROLES.map((r) => [r, [{ Id: `${r}-1`, State: 'running' }]]));
  const made = [];
  const proxies = {}; // dedicated ARTEX egress proxies by container name
  const docker = {
    nets, containers, made, proxies,
    async inspectNetwork(name) {
      const n = nets[name];
      return n ? { Name: name, Internal: true, Labels: n.Labels, IPAM: { Config: [{ Subnet: '172.30.0.0/24' }] }, Containers: Object.fromEntries(Object.entries(n.Containers).map(([id, c]) => [id, { IPv4Address: `${c.ip}/24` }])) } : null;
    },
    async createInternalNetwork(name, labels) { nets[name] = { Labels: labels, Containers: {} }; },
    async list(label) {
      if (label === 'dsh-cloud.egress-for') return Object.values(proxies).map((p) => ({ Id: p.Id, State: p.running ? 'running' : 'exited', Labels: p.spec.Labels }));
      return label.startsWith('dsh-cloud.role=') ? containers[label.split('=')[1]] ?? [] : [];
    },
    async connect(name, id, { aliases = [], ipv4 } = {}) { nets[name].Containers[id] = { aliases, ip: ipv4 }; },
    async disconnect(name, id) { delete nets[name].Containers[id]; },
    async listNetworks() { return Object.keys(nets).map((Name) => ({ Name })); },
    async inspect(name) {
      if (proxies[name]) return { Id: proxies[name].Id, State: { Running: proxies[name].running }, Config: { Labels: proxies[name].spec.Labels } };
      const c = made.find((m) => m.name === name); return c ? { State: { Running: false }, Config: { Labels: c.spec.Labels }, HostConfig: { Runtime: c.spec.HostConfig.Runtime } } : null;
    },
    async create(name, spec) { if (name.startsWith('dsh-egx-')) proxies[name] = { Id: `${name}-id`, spec, running: false }; else made.push({ name, spec }); },
    async start(name) { if (proxies[name]) proxies[name].running = true; },
    async remove(name) {
      const p = proxies[name];
      if (!p) return;
      for (const n of Object.values(nets)) delete n.Containers[p.Id];
      delete proxies[name];
    },
    async removeNetwork(name) {
      if (Object.keys(nets[name]?.Containers ?? {}).length) throw new Error('network has active endpoints');
      delete nets[name];
    },
  };
  const attached = (name) => Object.keys(nets[name].Containers).sort();
  return { docker, nets, containers, made, proxies, attached };
}

test('an ARTEX network gets the ARTEX egress proxy and NOT the open one; a harness network gets the open one and never the ARTEX one', async () => {
  const w = world();
  const networks = new Networks({ docker: w.docker, cfg: cfgOf(), log: () => {} });
  const dsh = await networks.ensure(1);
  const artex = await networks.ensure(1000001, 'artex');
  assert.deepEqual(Object.keys(dsh), ['gateway', 'llm-proxy', 'egress-proxy']);
  assert.deepEqual(Object.keys(artex), ['gateway', 'llm-proxy', 'egress-proxy-artex'], 'no address for the open proxy in its hosts');
  assert.deepEqual(w.attached(networkName(1)), ['egress-proxy-1', 'gateway-1', 'llm-proxy-1']);
  assert.deepEqual(w.attached(networkName(1000001)), ['dsh-egx-1000001-id', 'gateway-1', 'llm-proxy-1'], 'its own proxy, and the open proxy is not on an ARTEX network');
  assert.equal(new Set(Object.values(artex)).size, 3, 'three different addresses');
  assert.equal(w.nets[networkName(1000001)].Containers['dsh-egx-1000001-id'].ip, artex['egress-proxy-artex'], 'the proxy sits at the address the sandbox is told');
  assert.deepEqual(w.nets[networkName(1000001)].Containers['dsh-egx-1000001-id'].aliases, ['egress-proxy-artex'], 'under the name the sandbox uses');
  assert.deepEqual(Object.keys(w.proxies), ['dsh-egx-1000001'], 'none for the harness sandbox');
  assert.equal(w.nets[networkName(1)].Labels[NET_KIND_LABEL], undefined, 'the harness network carries no kind label');
  assert.equal(w.nets[networkName(1000001)].Labels[NET_KIND_LABEL], 'artex');
});

test('reconcile starts an ARTEX proxy that stopped and puts back one that left its network; the open proxy never joins an ARTEX network, and an ARTEX proxy never joins another', async () => {
  const w = world();
  const networks = new Networks({ docker: w.docker, cfg: cfgOf(), log: () => {} });
  await networks.ensure(1);
  await networks.ensure(1000001, 'artex');
  await networks.ensure(1000002, 'artex');
  w.proxies['dsh-egx-1000001'].running = false; // it crashed
  delete w.nets[networkName(1000002)].Containers['dsh-egx-1000002-id']; // and this one fell off its network
  await networks.reconcile();
  assert.equal(w.proxies['dsh-egx-1000001'].running, true);
  assert.ok(w.attached(networkName(1000002)).includes('dsh-egx-1000002-id'));
  w.containers['egress-proxy'] = [{ Id: 'egress-proxy-2', State: 'running' }]; // compose recreated the open one
  await networks.reconcile();
  assert.equal(w.attached(networkName(1000001)).some((id) => id.startsWith('egress-proxy')), false, 'the open proxy never joins an ARTEX network');
  assert.ok(w.attached(networkName(1)).includes('egress-proxy-2'), 'it does join the harness one');
  assert.equal(w.attached(networkName(1)).some((id) => id.startsWith('dsh-egx')), false, 'no ARTEX proxy on a harness network');
  assert.deepEqual(w.attached(networkName(1000001)).filter((id) => id.startsWith('dsh-egx')), ['dsh-egx-1000001-id'], "an ARTEX network has its own proxy only, not another sandbox's");
  assert.deepEqual(w.attached(networkName(1000002)).filter((id) => id.startsWith('dsh-egx')), ['dsh-egx-1000002-id']);
});

test('a network that predates the kind label gets the ARTEX proxy when the sandbox is started (the container knows its kind); reconcile alone does not guess', async () => {
  const w = world();
  const cfg = cfgOf();
  const networks = new Networks({ docker: w.docker, cfg, log: () => {} });
  await networks.ensure(1000002); // made as if for the harness: no kind label
  await networks.reconcile();
  assert.equal(w.attached(networkName(1000002)).some((id) => id.startsWith('dsh-egx')), false);
  assert.ok(w.attached(networkName(1000002)).includes('egress-proxy-1'), 'it was made with the open proxy, as every network used to be');
  const srv = createRunner({ cfg, docker: w.docker, networks, log: () => {} });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const call = (path, init = {}) => fetch(`http://127.0.0.1:${srv.address().port}${path}`, { ...init, headers: { authorization: `Bearer ${SECRET}`, 'content-type': 'application/json' } });
    // the container exists as an ARTEX sandbox (it was created before the network label existed)
    w.made.push({ name: 'dsh-sbx-1000002', spec: { Labels: { 'dsh-cloud.kind': 'artex' }, HostConfig: { Runtime: 'runsc' } } });
    assert.equal((await call('/v1/sandboxes/1000002/start', { method: 'POST' })).status, 204);
    assert.ok(w.attached(networkName(1000002)).includes('dsh-egx-1000002-id'), 'its own proxy is made and attached at start');
    assert.equal(w.proxies['dsh-egx-1000002'].running, true);
    assert.equal(w.attached(networkName(1000002)).includes('egress-proxy-1'), false, 'and the open proxy is taken away from it');
  } finally { srv.closeAllConnections(); srv.close(); }
});

test('creating an ARTEX sandbox through the runner puts the ARTEX proxy in its hosts and environment, and a harness sandbox gets neither', async () => {
  const w = world();
  const cfg = cfgOf();
  const networks = new Networks({ docker: w.docker, cfg, log: () => {} });
  const srv = createRunner({ cfg, docker: w.docker, networks, log: () => {} });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const call = (path, body) => fetch(`http://127.0.0.1:${srv.address().port}${path}`, { method: 'POST', headers: { authorization: `Bearer ${SECRET}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal((await call('/v1/sandboxes/1000001', { kind: 'artex' })).status, 201);
    assert.equal((await call('/v1/sandboxes/1', {})).status, 201);
    const artex = w.made.find((m) => m.name === 'dsh-sbx-1000001').spec, dsh = w.made.find((m) => m.name === 'dsh-sbx-1').spec;
    assert.ok(artex.HostConfig.ExtraHosts.some((h) => h.startsWith('egress-proxy-artex:')));
    assert.equal(dsh.HostConfig.ExtraHosts.some((h) => h.startsWith('egress-proxy-artex:')), false);
    assert.equal(artex.HostConfig.ExtraHosts.some((h) => h.startsWith('egress-proxy:')), false, 'an ARTEX sandbox is not even told where the open proxy is');
    assert.ok(dsh.HostConfig.ExtraHosts.some((h) => h.startsWith('egress-proxy:')));
    assert.ok(artex.Env.includes('HTTPS_PROXY=http://egress-proxy-artex:3128'));
    assert.ok(dsh.Env.includes('HTTPS_PROXY=http://egress-proxy:3128'));
  } finally { srv.closeAllConnections(); srv.close(); }
});

test('without ARTEX_EGRESS_PROXY_URL an ARTEX network has no web access at all (the open proxy is still kept off it); the harness is as before', async () => {
  const w = world();
  const networks = new Networks({ docker: w.docker, cfg: cfgOf({ ARTEX_EGRESS_PROXY_URL: '' }), log: () => {} });
  assert.deepEqual(Object.keys(await networks.ensure(1000001, 'artex')), ['gateway', 'llm-proxy']);
  assert.deepEqual(Object.keys(await networks.ensure(1)), ['gateway', 'llm-proxy', 'egress-proxy']);
  assert.equal(networks.rolesFor('__proto__').length, 3, 'a kind name is looked up as an own property');
});

test('the rule holds when the open proxy is not configured as a shared role at all, and for the kind id looked up as an own property only', () => {
  const networks = new Networks({ docker: world().docker, cfg: cfgOf({ SHARED_ROLES: 'gateway,llm-proxy', EGRESS_PROXY_URL: '' }), log: () => {} });
  assert.deepEqual(networks.rolesFor('artex'), ['gateway', 'llm-proxy', 'egress-proxy-artex']);
  assert.deepEqual(networks.withoutFor('artex'), [], 'nothing to take away when it is not a shared role');
  assert.deepEqual(networks.withoutFor('constructor'), []);
});
