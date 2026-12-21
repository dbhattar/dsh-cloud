// Kinds of sandbox in the runner (docs/plan-multi-sandbox.md, part 4, step 1: the registry). No Docker.
// The harness kind must build exactly the container it built before kinds existed; a second kind changes only what the registry lets it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { loadConfig } from '../../runner/src/config.js';
import { createRunner } from '../../runner/src/server.js';
import { buildSpec } from '../../runner/src/spec.js';
import { SPEC_KINDS } from '../../runner/src/kinds.js';
import { DEFAULT_KIND, KINDS, isKind } from '../../common/kinds.js';

const SECRET = 'runner-secret-0123456789';
const cfg = loadConfig({ PUBLIC_URL: 'https://localhost/', RUNNER_SECRET: SECRET, LLM_PROXY_URL: 'http://llm-proxy:8081/' });
const fixture = JSON.parse(readFileSync(new URL('./fixtures/dsh-spec.json', import.meta.url), 'utf8'));
const clone = (x) => JSON.parse(JSON.stringify(x));

/** A second kind, for tests only: another image, environment, mount points and limits. It also carries fields no kind may use. */
const DEMO_SPEC = Object.freeze({
  image: () => 'demo-sandbox:1',
  env: (c, { llmToken }) => ['DEMO=1', ...(llmToken ? [`OPENAI_API_KEY=${llmToken}`] : [])],
  mounts: Object.freeze({ data: '/var/demo', ws: '/srv/demo' }),
  limits: () => ({ memoryMb: 2048, cpus: 2, pids: 512, tmpMb: 64, nofile: 1024 }),
  Privileged: true, CapAdd: ['SYS_ADMIN'], Binds: ['/:/host'], NetworkMode: 'host',
});
const KINDS_WITH_DEMO = { ...SPEC_KINDS, demo: DEMO_SPEC };

test('the harness kind builds the same container spec as before kinds existed (recorded fixture)', () => {
  const c = loadConfig(fixture.base);
  const hosts = { 'egress-proxy': '172.19.255.252', gateway: '172.19.255.250' };
  assert.deepEqual(clone(buildSpec(c, 7, 'dshu_tok', hosts, 'a1b2c3d4e5f60718')), fixture.cases.original);
  assert.deepEqual(clone(buildSpec(c, 1000003, 'dshu_tok2', hosts, '0011223344556677')), fixture.cases.extra);
  assert.deepEqual(clone(buildSpec(loadConfig({ ...fixture.base, EGRESS_PROXY_URL: '' }), 3)), fixture.cases.legacy_no_key_no_token);
  assert.equal(buildSpec(c, 7).Labels['dsh-cloud.kind'], undefined, 'no kind label on the default kind: containers made before kinds existed already match');
});

test('the registry: the harness kind exists and ids are checked', () => {
  assert.equal(DEFAULT_KIND, 'dsh');
  assert.ok(KINDS.dsh && SPEC_KINDS.dsh, 'every kind has a shared entry and a runner entry');
  assert.deepEqual(Object.keys(KINDS).sort(), Object.keys(SPEC_KINDS).sort(), 'the two registries list the same kinds');
  for (const bad of ['', 'DSH', '../x', 'a b', 'x'.repeat(30), 42, null, undefined, '__proto__', 'constructor', 'toString']) assert.equal(isKind(bad), false, String(bad));
  assert.equal(isKind('demo', { demo: {} }), true);
});

test('another kind chooses image, environment, mounts and limits, and is labelled with its kind', () => {
  const s = buildSpec(cfg, 5, 'tok', {}, '0123456789abcdef', 'demo', KINDS_WITH_DEMO);
  assert.equal(s.Image, 'demo-sandbox:1');
  assert.deepEqual(s.Env, ['DEMO=1', 'OPENAI_API_KEY=tok']);
  assert.deepEqual(s.HostConfig.Binds, ['dsh-data-5-0123456789abcdef:/var/demo', 'dsh-ws-5-0123456789abcdef:/srv/demo']);
  assert.equal(s.HostConfig.Memory, 2048 * 1024 * 1024);
  assert.equal(s.HostConfig.MemorySwap, s.HostConfig.Memory);
  assert.equal(s.HostConfig.NanoCpus, 2e9);
  assert.equal(s.HostConfig.PidsLimit, 512);
  assert.deepEqual(s.HostConfig.Ulimits, [{ Name: 'nofile', Soft: 1024, Hard: 1024 }]);
  assert.match(s.HostConfig.Tmpfs['/tmp'], /size=64m/);
  assert.equal(s.Labels['dsh-cloud.kind'], 'demo');
  assert.equal(s.Labels['dsh-cloud.user'], '5');
});

test('no kind can weaken the hardening: it is the same for every kind, and fields a kind adds are ignored', () => {
  const dsh = buildSpec(cfg, 5, 'tok');
  const demo = buildSpec(cfg, 5, 'tok', {}, '', 'demo', KINDS_WITH_DEMO);
  for (const f of ['ReadonlyRootfs', 'CapDrop', 'SecurityOpt', 'RestartPolicy', 'LogConfig', 'NetworkMode', 'ExtraHosts', 'Runtime']) {
    assert.deepEqual(demo.HostConfig[f], dsh.HostConfig[f], f);
  }
  assert.equal(demo.HostConfig.Privileged, undefined);
  assert.equal(demo.HostConfig.CapAdd, undefined);
  assert.equal(demo.HostConfig.NetworkMode, 'dsh-net-5', 'its own internal network, never the host');
  assert.ok(!demo.HostConfig.Binds.some((b) => b.startsWith('/')), 'only named volumes, never a host path');
  assert.equal(JSON.stringify(demo).includes('SYS_ADMIN'), false);
  assert.throws(() => buildSpec(cfg, 5, 'tok', {}, '', 'nope', KINDS_WITH_DEMO), /unknown sandbox kind/);
  assert.throws(() => buildSpec(cfg, 5, 'tok', {}, '', '__proto__', KINDS_WITH_DEMO), /unknown sandbox kind/);
});

function fakeDocker() {
  const created = [];
  return {
    created,
    async inspect() { return created.length ? { State: { Running: false }, Config: { Labels: created.at(-1).spec.Labels }, HostConfig: { Runtime: created.at(-1).spec.HostConfig.Runtime } } : null; },
    async create(name, spec) { created.push({ name, spec }); },
    async list() { return created.length ? [{ Labels: created.at(-1).spec.Labels, State: 'running' }] : []; },
    async volumes() { return []; },
  };
}

async function withRunner(kinds, fn) {
  const docker = fakeDocker();
  const server = createRunner({ cfg, docker, kinds, log: () => {}, networks: { ensure: async () => ({}), attachShared: async () => {}, remove: async () => {} } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const call = (path, init = {}) => fetch(`http://127.0.0.1:${server.address().port}${path}`, { ...init, headers: { authorization: `Bearer ${SECRET}`, ...(init.body ? { 'content-type': 'application/json' } : {}) } });
  try { await fn(call, docker); } finally { server.closeAllConnections(); server.close(); }
}

test('create takes a kind (default dsh), refuses an unknown one before creating anything, and info and list report it', async () => {
  await withRunner(KINDS_WITH_DEMO, async (call, docker) => {
    for (const bad of ['nope', 'DSH', '', '../x', '__proto__', 'constructor', 7, ['demo'], {}]) {
      const r = await call('/v1/sandboxes/1', { method: 'POST', body: JSON.stringify({ kind: bad }) });
      assert.equal(r.status, 400, JSON.stringify(bad));
    }
    assert.equal(docker.created.length, 0, 'nothing was created for a bad kind');
    assert.equal((await call('/v1/sandboxes/1', { method: 'POST', body: JSON.stringify({ kind: 'demo' }) })).status, 201);
    assert.equal(docker.created[0].spec.Image, 'demo-sandbox:1');
    assert.equal((await (await call('/v1/sandboxes/1')).json()).kind, 'demo');
    assert.equal((await (await call('/v1/sandboxes')).json())[0].kind, 'demo');
  });
  await withRunner(KINDS_WITH_DEMO, async (call, docker) => {
    assert.equal((await call('/v1/sandboxes/1', { method: 'POST', body: JSON.stringify({}) })).status, 201, 'no kind: the harness');
    assert.equal(docker.created[0].spec.Image, cfg.sandboxImage);
    assert.equal((await (await call('/v1/sandboxes/1')).json()).kind, 'dsh');
  });
  await withRunner(SPEC_KINDS, async (call, docker) => {
    assert.equal((await call('/v1/sandboxes/1', { method: 'POST', body: JSON.stringify({ kind: 'demo' }) })).status, 400, 'a kind the runner does not have is refused');
    assert.equal(docker.created.length, 0);
  });
});

test('the ARTEX kind: its own image, mounts and limits, the llm-proxy as its model, and the same hardening as the harness', () => {
  const c = loadConfig({ PUBLIC_URL: 'https://localhost/', RUNNER_SECRET: SECRET, LLM_PROXY_URL: 'http://llm-proxy:8081/', EGRESS_PROXY_URL: 'http://egress-proxy:3128', ARTEX_EGRESS_PROXY_URL: 'http://egress-proxy-artex:3128', EGRESS_PROXY_IMAGE: 'dshcloud-egress-proxy:test' });
  const a = buildSpec(c, 1000005, 'tok', { 'llm-proxy': '10.0.0.2' }, '0123456789abcdef', 'artex');
  const d = buildSpec(c, 1000005, 'tok', { 'llm-proxy': '10.0.0.2' }, '0123456789abcdef', 'dsh');
  assert.equal(a.Image, 'dsh-artex:latest');
  assert.equal(buildSpec(loadConfig({ PUBLIC_URL: 'https://localhost/', RUNNER_SECRET: SECRET, ARTEX_SANDBOX_IMAGE: 'reg.example/artex@sha256:abc' }), 1, undefined, {}, '', 'artex').Image, 'reg.example/artex@sha256:abc');
  assert.deepEqual(a.HostConfig.Binds, ['dsh-data-1000005-0123456789abcdef:/data/artex', 'dsh-ws-1000005-0123456789abcdef:/app/data']);
  assert.equal(a.Labels['dsh-cloud.kind'], 'artex');
  for (const e of ['ARTEX_LLM_PROVIDER=openai', 'ARTEX_LLM_BASE_URL=http://llm-proxy:8081/v1', 'OPENAI_API_KEY=tok', 'ARTEX_LLM_MODEL=openrouter/free', 'ARTEX_LLM_PRIVATE_ENDPOINTS=llm-proxy:8081', 'HTTP_PROXY=http://egress-proxy-artex:3128']) assert.ok(a.Env.includes(e), e);
  assert.ok(a.Env.some((e) => e.startsWith('NO_PROXY=') && e.includes('llm-proxy')), 'model traffic does not detour through the egress proxy');
  assert.equal(a.HostConfig.Memory, 2048 * 1024 * 1024, 'its own, larger default');
  assert.equal(a.HostConfig.NanoCpus, 2e9);
  assert.equal(a.HostConfig.PidsLimit, 512);
  assert.equal(buildSpec(loadConfig({ PUBLIC_URL: 'https://localhost/', RUNNER_SECRET: SECRET, ARTEX_MEMORY_MB: '3072', ARTEX_CPUS: '1.5', ARTEX_PIDS: '300' }), 1, undefined, {}, '', 'artex').HostConfig.Memory, 3072 * 1024 * 1024);
  for (const f of ['ReadonlyRootfs', 'CapDrop', 'SecurityOpt', 'RestartPolicy', 'LogConfig', 'NetworkMode', 'ExtraHosts', 'Runtime', 'Tmpfs', 'Ulimits']) assert.deepEqual(a.HostConfig[f], d.HostConfig[f], f);
  const noToken = buildSpec(c, 1, undefined, {}, '', 'artex');
  assert.equal(noToken.Env.some((e) => /OPENAI_API_KEY|ARTEX_LLM/.test(e)), false, 'no model settings without a proxy token');
  assert.deepEqual(Object.keys(KINDS).sort(), Object.keys(SPEC_KINDS).sort());
});

// ---- egress for the ARTEX kind (docs/research-artex.md, "Egress policy") ----
const proxyVars = (spec) => spec.Env.filter((e) => /^(HTTPS?_PROXY|https?_proxy)=/.test(e));
const base = { PUBLIC_URL: 'https://localhost/', RUNNER_SECRET: SECRET, LLM_PROXY_URL: 'http://llm-proxy:8081/', EGRESS_PROXY_URL: 'http://egress-proxy:3128', SHARED_ROLES: 'gateway,llm-proxy,egress-proxy' };

test('an ARTEX sandbox uses ONLY the ARTEX egress proxy, never the harness\'s; the harness kind is unchanged', () => {
  const c = loadConfig({ ...base, ARTEX_EGRESS_PROXY_URL: 'http://egress-proxy-artex:3128/', EGRESS_PROXY_IMAGE: 'dshcloud-egress-proxy:test' });
  const a = buildSpec(c, 1000001, 'tok', {}, '', 'artex');
  assert.deepEqual(proxyVars(a).sort(), ['HTTPS_PROXY=http://egress-proxy-artex:3128', 'HTTP_PROXY=http://egress-proxy-artex:3128', 'http_proxy=http://egress-proxy-artex:3128', 'https_proxy=http://egress-proxy-artex:3128']);
  assert.equal(JSON.stringify(a.Env).includes('http://egress-proxy:3128'), false, 'the open proxy is not named anywhere in its environment');
  const noProxy = a.Env.find((e) => e.startsWith('NO_PROXY=')).slice('NO_PROXY='.length).split(',');
  assert.deepEqual(noProxy, ['localhost', '127.0.0.1', 'gateway', 'llm-proxy'], 'model traffic stays direct; the proxy itself is not on the list');
  assert.deepEqual(proxyVars(buildSpec(c, 7, 'tok')).sort(), ['HTTPS_PROXY=http://egress-proxy:3128', 'HTTP_PROXY=http://egress-proxy:3128', 'http_proxy=http://egress-proxy:3128', 'https_proxy=http://egress-proxy:3128']);
});

test('with no ARTEX egress proxy configured an ARTEX sandbox has no web access at all, even when the harness has one', () => {
  const a = buildSpec(loadConfig(base), 1000001, 'tok', {}, '', 'artex');
  assert.deepEqual(proxyVars(a), []);
  assert.equal(a.Env.some((e) => /NODE_USE_ENV_PROXY|NO_PROXY/.test(e)), false);
  assert.ok(proxyVars(buildSpec(loadConfig(base), 7, 'tok')).length > 0, 'the harness still has its own');
});

test('ARTEX_EGRESS_PROXY_URL is checked: plain http and a service name only', () => {
  for (const bad of ['egress-proxy-artex:3128', 'https://egress-proxy-artex:3128', 'http://10.0.0.5:3128', 'http://Egress.Proxy:3128', 'http://evil.example.com:3128', 'ftp://x:1', 'not a url']) {
    assert.throws(() => loadConfig({ ...base, ARTEX_EGRESS_PROXY_URL: bad }), /ARTEX_EGRESS_PROXY_URL/, bad);
  }
  assert.equal(loadConfig({ ...base, ARTEX_EGRESS_PROXY_URL: 'http://egress-proxy-artex:3128', EGRESS_PROXY_IMAGE: 'dshcloud-egress-proxy:test' }).artexEgressRole, 'egress-proxy-artex');
  assert.deepEqual(loadConfig(base).kindRoles, {});
});
