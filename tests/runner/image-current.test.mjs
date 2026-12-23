// The runner says whether a sandbox container runs the image it would use for a new one (`imageCurrent` in the status), so the gateway can recreate
// a stopped container, volumes kept, after a new sandbox image is released (for ARTEX, a new ARTEX_SANDBOX_IMAGE). No Docker: an in-memory daemon that
// knows image ids, and the real Docker client's request for an image id against a stub socket.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../../runner/src/config.js';
import { createRunner } from '../../runner/src/server.js';
import { Docker } from '../../runner/src/docker.js';

const SECRET = 'runner-secret-0123456789';
const cfg = loadConfig({ PUBLIC_URL: 'https://localhost/', RUNNER_SECRET: SECRET, LLM_PROXY_URL: 'http://llm-proxy:8081/', EGRESS_PROXY_URL: 'http://egress-proxy:3128', SANDBOX_IMAGE: 'dsh-sandbox:latest', ARTEX_SANDBOX_IMAGE: 'artex-new:1' });

/** An in-memory daemon: containers record the image id they were made from; `ids` maps an image reference to the id the daemon has for it. */
function world(ids) {
  const made = new Map();
  const asked = [];
  const docker = {
    async inspect(name) { const c = made.get(name); return c ? { State: { Running: false }, Image: c.image, Config: { Labels: c.spec.Labels }, HostConfig: { Runtime: c.spec.HostConfig.Runtime } } : null; },
    async create(name, spec) { made.set(name, { spec, image: ids[spec.Image] }); },
    async imageId(ref) { asked.push(ref); if (ref === 'boom:1') throw new Error('daemon down'); return ids[ref] ?? null; },
  };
  return { docker, made, asked, ids };
}
async function withRunner(w, fn, config = cfg) {
  const logs = [];
  const srv = createRunner({ cfg: config, docker: w.docker, log: (m) => logs.push(m), resolve: async () => '93.184.216.34', networks: { ensure: async () => ({ gateway: '172.30.0.2', 'llm-proxy': '172.30.0.3', 'egress-proxy': '172.30.0.4', 'egress-proxy-artex': '172.30.0.5' }) } });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const call = (method, path, body) => fetch(`http://127.0.0.1:${srv.address().port}${path}`, { method, headers: { authorization: `Bearer ${SECRET}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  try { await fn({ call, logs }); } finally { srv.closeAllConnections(); srv.close(); }
}
const status = async (call, id) => (await (await call('GET', `/v1/sandboxes/${id}`)).json()).imageCurrent;

test('imageCurrent: true while the container runs the configured image, false once that reference names another image, per kind', async () => {
  const w = world({ 'dsh-sandbox:latest': 'sha256:h1', 'artex-new:1': 'sha256:a1' });
  await withRunner(w, async ({ call }) => {
    assert.equal((await call('POST', '/v1/sandboxes/1', {})).status, 201);
    assert.equal((await call('POST', '/v1/sandboxes/1000001', { kind: 'artex' })).status, 201);
    assert.equal(await status(call, 1), true);
    assert.equal(await status(call, 1000001), true);
    w.ids['artex-new:1'] = 'sha256:a2'; // a new ARTEX image was pulled or built under the configured reference
    assert.equal(await status(call, 1000001), false, 'the ARTEX container is stale');
    assert.equal(await status(call, 1), true, 'a harness container is judged against the harness image only');
    w.ids['dsh-sandbox:latest'] = 'sha256:h2'; // a tag that was rebuilt names a new id although its name did not change
    assert.equal(await status(call, 1), false);
  });
});

test('imageCurrent: when it cannot tell it says true, so a status call never fails and nothing is recreated on a guess', async () => {
  const w = world({ 'dsh-sandbox:latest': 'sha256:h1' });
  await withRunner(w, async ({ call, logs }) => {
    await call('POST', '/v1/sandboxes/1', {});
    delete w.ids['dsh-sandbox:latest'];
    assert.equal(await status(call, 1), true, 'the daemon does not have the configured image (not pulled yet)');
    w.made.get('dsh-sbx-1').image = undefined;
    w.ids['dsh-sandbox:latest'] = 'sha256:other';
    assert.equal(await status(call, 1), true, 'the container record has no image id');
    w.made.get('dsh-sbx-1').image = 'sha256:h1';
    w.docker.imageId = async () => { throw new Error('daemon down'); };
    assert.equal((await call('GET', '/v1/sandboxes/1')).status, 200, 'a failed lookup does not fail the status');
    assert.equal(await status(call, 1), true);
    assert.ok(logs.some((m) => /could not read the configured image: daemon down/.test(m)));
  });
});

test('the Docker client asks for an image id by its own name and refuses anything that is not an image reference before any request', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'imgid-'));
  const sock = join(dir, 'd.sock');
  const seen = [];
  const srv = http.createServer((req, res) => {
    seen.push(req.url);
    if (req.url === '/images/ghcr.io/own/dsh-cloud-sandbox-artex@sha256:' + 'a'.repeat(64) + '/json') return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ Id: 'sha256:abc' }));
    if (req.url === '/images/gone:1/json') return res.writeHead(404).end('{}');
    res.writeHead(500).end('{}');
  });
  await new Promise((r) => srv.listen(sock, r));
  try {
    const d = new Docker(sock);
    assert.equal(await d.imageId(`ghcr.io/own/dsh-cloud-sandbox-artex@sha256:${'a'.repeat(64)}`), 'sha256:abc');
    assert.equal(await d.imageId('gone:1'), null);
    for (const bad of ['', '../etc/passwd', 'a/../b', 'x y', 'x?y=1', 'x#y', '-rf', 'a%2Fb', 'x\n', 'a'.repeat(300)]) await assert.rejects(d.imageId(bad), /invalid image reference/, JSON.stringify(bad));
    assert.equal(seen.length, 2, 'the refused ones made no request');
    await assert.rejects(d.imageId('boom:1'), /docker image inspect -> 500/);
  } finally { srv.close(); rmSync(dir, { recursive: true, force: true }); }
});
