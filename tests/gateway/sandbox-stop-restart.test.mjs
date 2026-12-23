// Stop and Restart for one sandbox of the account (POST /gw/api/sandboxes/:id/stop and /restart), the buttons on the sandbox cards. From the outside in:
// no session, a foreign origin, another person's id (the same answer as an id that does not exist), a script in a loop, and what each action does to the
// runner. No Docker: the real manager over a stub runner.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { hashPassword } from '../../gateway/src/auth.js';
import { loadConfig } from '../../gateway/src/config.js';
import { Store } from '../../gateway/src/db.js';
import { SandboxManager } from '../../gateway/src/sandbox.js';
import { createGateway } from '../../gateway/src/server.js';

async function world(env = {}) {
  const store = new Store(':memory:');
  const a = store.createUser('alice@example.com', hashPassword('a-long-password-1'));
  const b = store.createUser('bob@example.com', hashPassword('a-long-password-1'));
  const running = new Set();
  const stopped = [];
  const cfg = loadConfig({ SANDBOX_UI: 'true', PUBLIC_URL: 'https://localhost/', RUNNER_URL: 'http://r:1', RUNNER_SECRET: 'runner-secret-0123456789', MAX_SANDBOXES_PER_USER: '100', ...env });
  const runner = {
    diskUsage: async () => [], list: async () => [], remove: async () => {},
    info: async (id) => (running.has(id) ? { running: true } : null),
    stop: async (id) => { stopped.push(id); running.delete(id); },
  };
  const manager = new SandboxManager({ runner, cfg, log: () => {}, volumeKeyOf: (id) => store.volumeKeyOfSandbox(id), ownerOf: (id) => store.ownerOfSandbox(id), sandboxIdsOf: (u) => store.sandboxesOf(u).map((s) => s.id) });
  const restarted = [];
  const realRestart = manager.restart.bind(manager);
  manager.restart = async (id) => { restarted.push(id); return realRestart(id); };
  const server = createGateway({ cfg, store, manager, log: () => {} });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const jar = { a: `gw_session=${store.createSession(a, 600)}`, b: `gw_session=${store.createSession(b, 600)}` };
  const call = (method, path, { cookie, headers = {} } = {}) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: server.address().port, method, path, headers: { connection: 'close', ...(cookie ? { cookie } : {}), ...headers } }, (res) => {
      let text = '';
      res.on('data', (d) => (text += d));
      res.on('end', () => { let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ } resolve({ status: res.statusCode, text, json }); });
    });
    req.on('error', reject);
    req.end();
  });
  return { store, a, b, jar, call, running, stopped, restarted, manager, close: () => { server.closeAllConnections(); server.close(); } };
}
const SAME = { origin: 'https://localhost' };

test('stop on a running sandbox stops it and holds it stopped; it works for a sandbox that is not the active one', async () => {
  const w = await world();
  try {
    const other = w.store.createSandbox(w.a, { name: 'Other' });
    w.running.add(other.id);
    const r = await w.call('POST', `/gw/api/sandboxes/${other.id}/stop`, { cookie: w.jar.a, headers: SAME });
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(w.stopped, [other.id], 'the runner stopped that sandbox and no other');
    assert.equal(w.manager.state(other.id), 'error', 'held, not left to start again on its own');
    assert.equal(r.json.sandboxes.find((s) => s.id === other.id).state, 'stopped', 'and shown as stopped, not as something needing attention');
    assert.equal(r.json.active, w.a, 'the active sandbox did not change');
    const again = await w.call('POST', `/gw/api/sandboxes/${other.id}/stop`, { cookie: w.jar.a, headers: SAME });
    assert.equal(again.status, 200, 'stopping a stopped one is not an error');
    assert.deepEqual(w.stopped, [other.id], 'and stops nothing twice');
  } finally { w.close(); }
});

test('restart restarts a running sandbox, and refuses one that is not running without starting it', async () => {
  const w = await world();
  try {
    w.running.add(w.a);
    const r = await w.call('POST', `/gw/api/sandboxes/${w.a}/restart`, { cookie: w.jar.a, headers: SAME });
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(w.restarted, [w.a]);
    assert.deepEqual(w.stopped, [w.a], 'the old container was stopped first');
    const other = w.store.createSandbox(w.a, { name: 'Other' });
    const no = await w.call('POST', `/gw/api/sandboxes/${other.id}/restart`, { cookie: w.jar.a, headers: SAME });
    assert.equal(no.status, 409);
    assert.equal(no.json.code, 'not_running');
    assert.deepEqual(w.restarted, [w.a], 'a sandbox that was not running was not started');
  } finally { w.close(); }
});

test("another person's sandbox: stop and restart answer exactly as for an id that does not exist, and touch nothing", async () => {
  const w = await world();
  try {
    const theirs = w.store.createSandbox(w.b, { name: 'Bobs' });
    w.running.add(theirs.id);
    for (const action of ['stop', 'restart']) {
      const x = await w.call('POST', `/gw/api/sandboxes/${theirs.id}/${action}`, { cookie: w.jar.a, headers: SAME });
      const y = await w.call('POST', `/gw/api/sandboxes/999999999/${action}`, { cookie: w.jar.a, headers: SAME });
      assert.equal(x.status, 404, action);
      assert.deepEqual(x.json, y.json, `${action}: same body as a missing id`);
    }
    assert.deepEqual(w.stopped, []);
    assert.deepEqual(w.restarted, []);
    assert.ok(w.running.has(theirs.id), 'still running');
  } finally { w.close(); }
});

test('no session and a foreign origin are refused before anything reaches the runner; hostile ids are a plain 404', async () => {
  const w = await world();
  try {
    w.running.add(w.a);
    for (const action of ['stop', 'restart']) {
      assert.equal((await w.call('POST', `/gw/api/sandboxes/${w.a}/${action}`, { headers: SAME })).status, 401);
      for (const origin of ['https://evil.example', 'null', 'https://localhost.evil.example']) {
        assert.equal((await w.call('POST', `/gw/api/sandboxes/${w.a}/${action}`, { cookie: w.jar.a, headers: { origin } })).status, 403, `${origin} ${action}`);
      }
      for (const id of ['0', '-1', '01', '1e3', '..%2f1', '99999999999999999999']) {
        const r = await w.call('POST', `/gw/api/sandboxes/${id}/${action}`, { cookie: w.jar.a, headers: SAME });
        assert.equal(r.status, 404, `${id}: ${r.text}`);
      }
      assert.equal((await w.call('GET', `/gw/api/sandboxes/${w.a}/${action}`, { cookie: w.jar.a })).status, 404, 'only POST');
    }
    assert.deepEqual(w.stopped, []);
    assert.deepEqual(w.restarted, []);
  } finally { w.close(); }
});

test('stop and restart are counted by the per-account write limit: a loop is refused with 429 and never reaches the runner', async () => {
  const w = await world({ SANDBOX_WRITES_PER_MINUTE: '3' });
  try {
    w.running.add(w.a);
    const statuses = [];
    const touched = () => w.stopped.length + w.restarted.length;
    let after3 = 0;
    for (let i = 0; i < 6; i++) {
      statuses.push((await w.call('POST', `/gw/api/sandboxes/${w.a}/${i % 2 ? 'stop' : 'restart'}`, { cookie: w.jar.a, headers: SAME })).status);
      if (i === 2) after3 = touched();
    }
    assert.ok(statuses.slice(0, 3).every((s) => s !== 429), 'the first three are allowed');
    assert.deepEqual(statuses.slice(3), [429, 429, 429]);
    assert.ok(after3 > 0);
    assert.equal(touched(), after3, 'the refused ones did nothing');
  } finally { w.close(); }
});
