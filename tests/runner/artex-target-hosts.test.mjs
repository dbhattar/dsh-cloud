// An ARTEX sandbox sits on an internal network with no resolver, but ARTEX checks that a scan target resolves before it will use any tool
// (found on the first automatic scan, 2026-12-19: "read udp 127.0.0.11:53: connection refused"). The runner therefore puts the configured targets'
// names, resolved on the host side, into the sandbox's /etc/hosts when it makes it. This must not become a way to reach anything else.
// No Docker: an in-memory daemon and a fake resolver.
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../../runner/src/config.js';
import { createRunner, isPublicV4 } from '../../runner/src/server.js';

const SECRET = 'runner-secret-0123456789';
const cfgOf = (extra = {}) => loadConfig({ PUBLIC_URL: 'https://localhost/', RUNNER_SECRET: SECRET, LLM_PROXY_URL: 'http://llm-proxy:8081/', EGRESS_PROXY_URL: 'http://egress-proxy:3128', ARTEX_EGRESS_PROXY_URL: 'http://egress-proxy-artex:3128', EGRESS_PROXY_IMAGE: 'dshcloud-egress-proxy:test', ...extra });

test('isPublicV4: only a routable public IPv4 address qualifies; loopback, private, link-local, shared, multicast and junk do not', () => {
  for (const ok of ['93.184.216.34', '8.8.8.8', '172.32.0.1', '172.15.255.255', '100.63.0.1', '100.128.0.1', '11.0.0.1']) assert.equal(isPublicV4(ok), true, ok);
  for (const no of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '100.127.255.255', '0.0.0.0', '224.0.0.1', '255.255.255.255', '192.0.0.1', '198.18.0.1', '256.1.1.1', '1.2.3', '::1', '', undefined, '1.2.3.4.5', '1.2.3.4\n10.0.0.1']) assert.equal(isPublicV4(no), false, String(no));
});

test('ARTEX_TARGET_HOSTS keeps only exact lower-case DNS names: no wildcards, addresses, paths or junk; duplicates and case folded, sorted, at most 20', () => {
  assert.deepEqual(cfgOf({ ARTEX_TARGET_HOSTS: 'App.Example.com, *.example.org, 10.0.0.1, example.net/path, b.example.com,app.example.com,,not a host,localhost,a.b' }).artexTargetHosts, ['app.example.com', 'b.example.com']);
  assert.deepEqual(cfgOf().artexTargetHosts, []);
  assert.deepEqual(cfgOf({ ARTEX_TARGET_HOSTS: ',*.example.org,' }).artexTargetHosts, [], 'what compose builds when PENTEST_TARGET_HOST is unset and the allowlist has only a wildcard');
  assert.deepEqual(cfgOf({ ARTEX_TARGET_HOSTS: 'app.example.com,*.example.org,b.example.com' }).artexTargetHosts, ['app.example.com', 'b.example.com'], 'and when both are set');
  assert.equal(cfgOf({ ARTEX_TARGET_HOSTS: Array.from({ length: 40 }, (_, i) => `h${String(i).padStart(2, '0')}.example.com`).join(',') }).artexTargetHosts.length, 20);
});

function world() {
  const made = [];
  const docker = {
    made,
    async inspect(name) { const c = made.find((m) => m.name === name); return c ? { State: { Running: false }, Config: { Labels: c.spec.Labels }, HostConfig: { Runtime: c.spec.HostConfig.Runtime } } : null; },
    async create(name, spec) { made.push({ name, spec }); },
  };
  return { docker, made };
}
async function withRunner(cfg, resolve, fn, w = world()) {
  const logs = [];
  const srv = createRunner({ cfg, docker: w.docker, log: (m) => logs.push(m), resolve, networks: { ensure: async () => ({ gateway: '172.30.0.2', 'llm-proxy': '172.30.0.3', 'egress-proxy-artex': '172.30.0.4' }), attachShared: async () => {}, remove: async () => {} } });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const call = (method, path, body) => fetch(`http://127.0.0.1:${srv.address().port}${path}`, { method, headers: { authorization: `Bearer ${SECRET}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  try { await fn({ call, w, logs }); } finally { srv.closeAllConnections(); srv.close(); }
}
const hostsOf = (w, id) => w.made.find((m) => m.name === `dsh-sbx-${id}`).spec.HostConfig.ExtraHosts;

test('creating an ARTEX sandbox puts each target\'s resolved public address in its /etc/hosts; a private or unresolvable name is left out and logged; a harness sandbox gets none', async () => {
  const cfg = cfgOf({ ARTEX_TARGET_HOSTS: 'app.example.com,internal.example.com,gone.example.com,dns-trick.example.com' });
  const answers = { 'app.example.com': '93.184.216.34', 'internal.example.com': '10.0.0.5', 'dns-trick.example.com': '127.0.0.1' };
  const resolve = async (n) => { if (answers[n]) return answers[n]; throw Object.assign(new Error('nx'), { code: 'ENOTFOUND' }); };
  await withRunner(cfg, resolve, async ({ call, w, logs }) => {
    assert.equal((await call('POST', '/v1/sandboxes/1000001', { kind: 'artex' })).status, 201);
    assert.equal((await call('POST', '/v1/sandboxes/1', {})).status, 201);
    const a = hostsOf(w, 1000001);
    assert.ok(a.includes('app.example.com:93.184.216.34'));
    assert.equal(a.some((h) => /^(internal|gone|dns-trick)\./.test(h)), false, 'private, loopback and unresolvable answers are not pinned');
    assert.ok(a.some((h) => h.startsWith('gateway:')) && a.some((h) => h.startsWith('egress-proxy-artex:')), 'the shared services are still there');
    assert.equal(hostsOf(w, 1).some((h) => h.includes('example.com')), false, 'only the ARTEX kind');
    assert.ok(logs.some((m) => /internal\.example\.com resolved to 10\.0\.0\.5/.test(m)) && logs.some((m) => /gone\.example\.com did not resolve \(ENOTFOUND\)/.test(m)));
    assert.equal(w.made.find((m) => m.name === 'dsh-sbx-1000001').spec.Labels['dsh-cloud.targets'], 'app.example.com,dns-trick.example.com,gone.example.com,internal.example.com', 'the label records what was configured, resolved or not');
    assert.equal(w.made.find((m) => m.name === 'dsh-sbx-1').spec.Labels['dsh-cloud.targets'], undefined);
  });
});

test('no targets configured: nothing is resolved and no label is set', async () => {
  let asked = 0;
  await withRunner(cfgOf(), async () => { asked++; return '93.184.216.34'; }, async ({ call, w }) => {
    assert.equal((await call('POST', '/v1/sandboxes/1000001', { kind: 'artex' })).status, 201);
    assert.equal(asked, 0);
    assert.equal(w.made[0].spec.Labels['dsh-cloud.targets'], undefined);
  });
});

test('status says whether an ARTEX container carries the configured targets: yes when made with them, no when made before or with others, always yes for other kinds', async () => {
  const withTargets = cfgOf({ ARTEX_TARGET_HOSTS: 'app.example.com' });
  const w = world();
  await withRunner(withTargets, async () => '93.184.216.34', async ({ call }) => {
    await call('POST', '/v1/sandboxes/1000001', { kind: 'artex' });
    await call('POST', '/v1/sandboxes/1', {});
    assert.equal((await (await call('GET', '/v1/sandboxes/1000001')).json()).targetsCurrent, true);
    assert.equal((await (await call('GET', '/v1/sandboxes/1')).json()).targetsCurrent, true, 'a harness container never needs them');
  }, w);
  await withRunner(cfgOf({ ARTEX_TARGET_HOSTS: 'app.example.com,other.example.com' }), async () => '93.184.216.34', async ({ call }) => {
    assert.equal((await (await call('GET', '/v1/sandboxes/1000001')).json()).targetsCurrent, false, 'the list changed since it was made');
    assert.equal((await (await call('GET', '/v1/sandboxes/1')).json()).targetsCurrent, true);
  }, w);
  const old = world(); old.made.push({ name: 'dsh-sbx-1000002', spec: { Labels: { 'dsh-cloud.kind': 'artex' }, HostConfig: { Runtime: 'runsc' } } }); // made before this existed
  await withRunner(withTargets, async () => '93.184.216.34', async ({ call }) => {
    assert.equal((await (await call('GET', '/v1/sandboxes/1000002')).json()).targetsCurrent, false);
  }, old);
  await withRunner(cfgOf(), async () => '93.184.216.34', async ({ call }) => {
    assert.equal((await (await call('GET', '/v1/sandboxes/1000002')).json()).targetsCurrent, true, 'nothing configured, nothing missing');
  }, old);
});
