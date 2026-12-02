// The Tailscale test app (scripts/tailscale-hello-server.mjs) and its script (scripts/tailscale-hello.sh): the real server and the real
// script, with a stub `tailscale` CLI that records its calls. No Tailscale account, no network exposure.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import os from 'node:os';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHelloServer, HEALTH_BODY } from '../../scripts/tailscale-hello-server.mjs';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const SCRIPT = join(ROOT, 'scripts', 'tailscale-hello.sh');
const worlds = [];
after(() => { for (const w of worlds) { spawnSync(SCRIPT, ['down'], { env: w.env }); rmSync(w.dir, { recursive: true, force: true }); } });

const freePort = () => new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
const get = (port, path = '/', opts = {}) => fetch(`http://127.0.0.1:${port}${path}`, { signal: AbortSignal.timeout(3000), ...opts });
const up = (port) => get(port, '/healthz').then((r) => r.ok, () => false);

const STUB = `#!/bin/sh
echo "$*" >> "$STUB_CALLS"
case "$1" in
  status) printf '{\\n "BackendState": "%s",\\n "Self": {\\n  "DNSName": "test-node.tail1234.ts.net.",\\n  "TailscaleIPs": ["100.101.102.103"]\\n },\\n "Peer": {"x": {"DNSName": "other.tail1234.ts.net."}}\\n}\\n' "\${STUB_BACKEND:-Running}" ;;
  serve) case "$2" in
    status) echo "\${STUB_SERVE_STATUS:-No serve config}" ;;
    reset) ;;
    *) if [ "\${STUB_FAIL:-}" = serve ]; then echo "serve is broken"; exit 1; fi; echo "Available within your tailnet:" ;;
  esac ;;
  funnel) case "$2" in
    status|reset) ;;
    *) if [ "\${STUB_FAIL:-}" = funnel ]; then echo "Funnel is not enabled on your tailnet. To enable, visit: https://login.tailscale.com/f/funnel?node=abc"; exit 1; fi; echo "Available on the internet:" ;;
  esac ;;
esac
`;

async function world(extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ts-hello-'));
  writeFileSync(join(dir, 'tailscale'), STUB); chmodSync(join(dir, 'tailscale'), 0o755);
  const port = await freePort();
  const env = { ...process.env, TAILSCALE_BIN: join(dir, 'tailscale'), TAILSCALE_HELLO_DIR: join(dir, 'state'), TAILSCALE_HELLO_PORT: String(port), STUB_CALLS: join(dir, 'calls'), ...extra };
  const w = { dir, port, env, run: (...args) => spawnSync(SCRIPT, args, { encoding: 'utf8', env, timeout: 30000 }), calls: () => (existsSync(join(dir, 'calls')) ? readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n') : []) };
  worlds.push(w);
  return w;
}

test('the app answers fixed text on / and /healthz, 404 elsewhere, 405 for other methods, and echoes nothing from the request', async () => {
  const log = [];
  const server = createHelloServer({ runId: 'abcd1234', startedAt: 'T', log: (l) => log.push(l) });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const { port } = server.address();
    const root = await get(port, '/', { headers: { 'x-canary': 'CANARY-VALUE', cookie: 'CANARY-COOKIE' } });
    assert.equal(root.status, 200);
    assert.equal(await root.text(), 'tailscale test ok\nrun id: abcd1234\nstarted: T\n');
    assert.equal(root.headers.get('cache-control'), 'no-store');
    assert.equal(await (await get(port, '/healthz')).text(), HEALTH_BODY);
    assert.equal((await get(port, '/anything?x=1')).status, 404);
    assert.equal((await get(port, '/', { method: 'POST', body: 'x' })).status, 405);
    assert.equal((await get(port, '/', { method: 'HEAD' })).status, 200);
    assert.ok(!log.join('\n').includes('CANARY'), 'the log holds the method, path and status only');
  } finally { server.close(); }
});

test('up refuses, and starts nothing, when Tailscale is not connected, already publishes something, or the CLI is missing', async () => {
  const stopped = await world({ STUB_BACKEND: 'NeedsLogin' });
  const r1 = stopped.run('up');
  assert.notEqual(r1.status, 0); assert.match(r1.stderr, /not connected \(BackendState: NeedsLogin\)/);
  const busy = await world({ STUB_SERVE_STATUS: 'https://test-node.tail1234.ts.net (tailnet only)\n|-- / proxy http://127.0.0.1:3000' });
  const r2 = busy.run('up');
  assert.notEqual(r2.status, 0); assert.match(r2.stderr, /already publishes something/);
  const missing = await world({ TAILSCALE_BIN: '/nonexistent/tailscale' });
  const r3 = missing.run('up');
  assert.notEqual(r3.status, 0); assert.match(r3.stderr, /tailscale CLI was not found/);
  for (const w of [stopped, busy, missing]) {
    assert.equal(await up(w.port), false, 'the app was not started');
    assert.ok(!w.calls().some((c) => /^(serve|funnel) --bg/.test(c)), 'nothing was published');
  }
  assert.ok(!existsSync(join(busy.dir, 'state', 'pid')));
});

test('up (tailnet only) starts the app on loopback, publishes it with serve, prints the address; down resets and stops it', async () => {
  const w = await world();
  const r = w.run('up');
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /published with tailscale serve/);
  assert.match(r.stdout, /address: https:\/\/test-node\.tail1234\.ts\.net\//, 'the name is Self\'s, without the trailing dot, not a peer\'s');
  assert.match(r.stdout, /tailnet only/);
  assert.ok(w.calls().includes(`serve --bg ${w.port}`)); assert.ok(!w.calls().some((c) => c.startsWith('funnel --bg')));
  assert.equal(await up(w.port), true);
  const body = await (await get(w.port, '/')).text();
  assert.match(body, /^tailscale test ok\nrun id: [0-9a-f]{8}\n/);
  // Loopback only: from this machine's own non-loopback address the port is closed.
  const ext = Object.values(os.networkInterfaces()).flat().find((i) => i && i.family === 'IPv4' && !i.internal);
  if (ext) {
    const reachable = await new Promise((resolve) => { const s = net.connect({ host: ext.address, port: w.port, timeout: 1500 }); s.on('connect', () => { s.destroy(); resolve(true); }); s.on('error', () => resolve(false)); s.on('timeout', () => { s.destroy(); resolve(false); }); });
    assert.equal(reachable, false, 'the app must not listen on the machine\'s other addresses');
  }
  const again = w.run('status'); assert.match(again.stdout, /app: running on 127\.0\.0\.1/);
  const d = w.run('down');
  assert.equal(d.status, 0, d.stderr);
  assert.ok(w.calls().includes('serve reset') && w.calls().includes('funnel reset'));
  assert.equal(await up(w.port), false, 'the app is stopped');
});

test('up --funnel publishes with funnel and says it is open to the internet', async () => {
  const w = await world();
  const r = w.run('up', '--funnel');
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.ok(w.calls().includes(`funnel --bg ${w.port}`)); assert.ok(!w.calls().some((c) => c.startsWith('serve --bg')));
  assert.match(r.stdout, /whole internet/); assert.match(r.stdout, /NOT on your tailnet/);
  assert.equal(await up(w.port), true);
  assert.equal(w.run('down').status, 0);
  assert.equal(await up(w.port), false);
});

test('a failing funnel command stops the app again and shows the message, which holds the link that enables Funnel', async () => {
  const w = await world({ STUB_FAIL: 'funnel' });
  const r = w.run('up', '--funnel');
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /Funnel is not enabled on your tailnet/);
  assert.match(r.stderr, /tailscale funnel failed/);
  assert.equal(await up(w.port), false, 'the app was stopped again');
  assert.ok(!existsSync(join(w.dir, 'state', 'mode')), 'no state says it is published');
});

test('down leaves a node alone that this script did not publish for, unless --force; usage errors exit 2', async () => {
  const w = await world();
  const d = w.run('down');
  assert.equal(d.status, 0);
  assert.match(d.stdout, /left alone/);
  assert.ok(!w.calls().some((c) => /reset/.test(c)), 'no reset without our own state');
  assert.ok(w.run('down', '--force').status === 0 && w.calls().includes('serve reset'));
  assert.equal(w.run('frobnicate').status, 2);
  assert.equal(w.run('up', '--bogus').status, 2);
  assert.match(w.run('--help').stdout, /Usage: scripts\/tailscale-hello\.sh up/);
});
