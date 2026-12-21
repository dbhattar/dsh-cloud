// Stage 2 of docs/design-verified-domains.md against a REAL Docker daemon: each ARTEX sandbox network gets an egress proxy of its own, made by the
// runner's own Networks code. Needs Docker (Linux, Lima or Docker Desktop) and builds ./egress-proxy. It does NOT use the compose stack and touches
// nothing that exists: it makes networks dsh-net-9000001/2 and containers dsh-egx-9000001/2 and a throwaway uplink network, and removes them.
// Skipped when the daemon is not reachable over a unix socket. Probes run inside a container on the sandbox network, as a tool in a sandbox would.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { loadConfig } from '../../runner/src/config.js';
import { Docker } from '../../runner/src/docker.js';
import { Networks, networkName } from '../../runner/src/network.js';
import { proxyName } from '../../runner/src/egress.js';
import { ROOT, sh } from '../lib/helpers.mjs';

const A = 9000001, B = 9000002;
const run = randomBytes(3).toString('hex');
const IMAGE = `dsh-egx-test-${run}`;
const UPLINK = `dsh-egx-test-uplink-${run}`;
const PROBE_IMAGE = 'node:24.24.0-slim'; // the base of the proxy's own image: already pulled by the build above
const docker = (...a) => sh('docker', a).trim();
const tryDocker = (...a) => { try { return docker(...a); } catch { return ''; } };

let socket = null;
try {
  const host = docker('context', 'inspect', '-f', '{{.Endpoints.docker.Host}}', docker('context', 'show'));
  if (host.startsWith('unix://')) socket = host.slice('unix://'.length);
} catch { /* no docker */ }

const envFor = (allow) => ({ PUBLIC_URL: 'https://localhost/', RUNNER_SECRET: 'runner-secret-0123456789', SHARED_ROLES: `dsh-test-none-${run}`, ARTEX_EGRESS_PROXY_URL: 'http://egress-proxy-artex:3128', EGRESS_PROXY_IMAGE: IMAGE, EGRESS_UPLINK_NETWORK: UPLINK, ARTEX_EGRESS_ALLOW_HOSTS: allow, ARTEX_EGRESS_BASE_HOSTS: 'none', SANDBOX_RUNTIME: 'runc', ALLOW_INSECURE_RUNTIME: 'true' });
const networksFor = (allow) => new Networks({ docker: new Docker(socket), cfg: loadConfig(envFor(allow)), log: () => {} });
const containerNets = (name) => docker('inspect', '-f', '{{range $k,$v := .NetworkSettings.Networks}}{{$k}} {{end}}', name).split(' ').filter(Boolean).sort();
const ipOn = (name, net) => docker('inspect', '-f', `{{(index .NetworkSettings.Networks "${net}").IPAddress}}`, name);

/** What the proxy answers, from a container on `net`, to a plain-HTTP request for `target`: the status code, or 'blocked' when it cannot connect at all. */
function viaProxy(net, proxyIp, target) {
  const script = `
    const req = require('http').request({ host: process.argv[1], port: 3128, method: 'GET', path: process.argv[2], headers: { host: new URL(process.argv[2]).host }, timeout: 4000 }, (res) => { console.log(res.statusCode); process.exit(); });
    req.on('timeout', () => { console.log('blocked'); process.exit(); });
    req.on('error', () => { console.log('blocked'); process.exit(); });
    req.end();`;
  return docker('run', '--rm', '--network', net, '--entrypoint', 'node', PROBE_IMAGE, '-e', script, proxyIp, target);
}

before(() => {
  if (!socket) return;
  docker('build', '-q', '-t', IMAGE, `${ROOT}/egress-proxy`);
  docker('network', 'create', UPLINK);
});
after(async () => {
  if (!socket) return;
  const n = networksFor('');
  for (const id of [A, B]) { try { await n.remove(id); } catch { /* already gone */ } }
  tryDocker('rm', '-f', proxyName(A), proxyName(B));
  tryDocker('network', 'rm', networkName(A), networkName(B), UPLINK);
  tryDocker('rmi', IMAGE);
});

test('each ARTEX network gets its own running proxy, on that network and the uplink and no other, strict, and one account\'s proxy cannot be reached from another\'s network', async (t) => {
  if (!socket) return t.skip('Docker is not reachable over a unix socket');
  const n = networksFor('allowed.example.org');
  const a = await n.ensure(A, 'artex');
  const b = await n.ensure(B, 'artex');
  assert.equal(docker('inspect', '-f', '{{.State.Running}}', proxyName(A)), 'true');
  assert.deepEqual(containerNets(proxyName(A)), [UPLINK, networkName(A)].sort(), 'its own network and the uplink, not the other sandbox\'s');
  assert.deepEqual(containerNets(proxyName(B)), [UPLINK, networkName(B)].sort());
  const ipA = ipOn(proxyName(A), networkName(A));
  assert.equal(ipA, a['egress-proxy-artex'], 'at the address the sandbox is told in /etc/hosts');
  assert.equal(docker('inspect', '-f', '{{.HostConfig.ReadonlyRootfs}} {{.HostConfig.CapDrop}} {{.HostConfig.SecurityOpt}}', proxyName(A)), 'true [ALL] [no-new-privileges]');
  // From inside A's network: an allowed name is let through to be resolved (the name does not exist, so 502, not 403); everything else is refused.
  assert.equal(viaProxy(networkName(A), ipA, 'http://allowed.example.org/'), '502', 'in scope: the proxy tries and the name does not resolve');
  assert.equal(viaProxy(networkName(A), ipA, 'http://other.example.net/'), '403', 'out of scope');
  assert.equal(viaProxy(networkName(A), ipA, 'http://169.254.169.254/'), '403', 'cloud metadata is out of scope and blocked');
  // Another account's proxy is on another network: no route from here.
  const ipB = ipOn(proxyName(B), networkName(B));
  assert.equal(viaProxy(networkName(A), ipB, 'http://allowed.example.org/'), 'blocked', "no route to another sandbox's proxy");
  assert.ok(b['egress-proxy-artex']);
});

test('a changed scope replaces every proxy: same name, same address, the new list in force, the old one gone', async (t) => {
  if (!socket) return t.skip('Docker is not reachable over a unix socket');
  const idBefore = docker('inspect', '-f', '{{.Id}}', proxyName(A));
  const ipBefore = ipOn(proxyName(A), networkName(A));
  const n = networksFor('new.example.org');
  await n.reconcile();
  assert.notEqual(docker('inspect', '-f', '{{.Id}}', proxyName(A)), idBefore, 'replaced');
  assert.equal(ipOn(proxyName(A), networkName(A)), ipBefore, 'back on the same address');
  assert.equal(viaProxy(networkName(A), ipBefore, 'http://new.example.org/'), '502', 'the new host is in scope');
  assert.equal(viaProxy(networkName(A), ipBefore, 'http://allowed.example.org/'), '403', 'the old one no longer is');
  const again = docker('inspect', '-f', '{{.Id}}', proxyName(A));
  await n.reconcile();
  assert.equal(docker('inspect', '-f', '{{.Id}}', proxyName(A)), again, 'a second round with nothing changed leaves it alone');
});

test('a proxy that was stopped is started again by reconcile; removing a sandbox\'s network removes its proxy and only its own', async (t) => {
  if (!socket) return t.skip('Docker is not reachable over a unix socket');
  const n = networksFor('new.example.org');
  docker('stop', '-t', '1', proxyName(B));
  await n.reconcile();
  assert.equal(docker('inspect', '-f', '{{.State.Running}}', proxyName(B)), 'true');
  await n.remove(A);
  assert.equal(tryDocker('inspect', proxyName(A)), '', 'its proxy is gone');
  assert.equal(tryDocker('network', 'inspect', networkName(A)), '', 'and so is its network, which could only be removed once the proxy left it');
  assert.equal(docker('inspect', '-f', '{{.State.Running}}', proxyName(B)), 'true', "the other sandbox's proxy is untouched");
});
