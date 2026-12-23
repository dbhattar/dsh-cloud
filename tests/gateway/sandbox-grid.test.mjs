// The all-sandboxes page (/gw/sandboxes): signed out it sends the person to sign in and back; signed in it serves the grid page, and the API it loads
// from names each sandbox's kind in words. No Docker: a stub manager.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { hashPassword } from '../../gateway/src/auth.js';
import { loadConfig } from '../../gateway/src/config.js';
import { Store } from '../../gateway/src/db.js';
import { SandboxManager } from '../../gateway/src/sandbox.js';
import { createGateway } from '../../gateway/src/server.js';

async function world() {
  const store = new Store(':memory:');
  const uid = store.createUser('grid@example.com', hashPassword('a-long-password-1'));
  store.setKindAccess('grid@example.com', 'artex', true);
  const cfg = { ...loadConfig({ SANDBOX_UI: 'true', PUBLIC_URL: 'https://localhost/', RUNNER_URL: 'http://r:1', RUNNER_SECRET: 'runner-secret-0123456789' }), enabledKinds: ['dsh', 'artex'] };
  const manager = new SandboxManager({ runner: { diskUsage: async () => [], list: async () => [], info: async () => null }, cfg, log: () => {} });
  const server = createGateway({ cfg, store, manager, log: () => {} });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const cookie = `gw_session=${store.createSession(uid, 60)}`;
  const get = (path, headers = {}) => new Promise((resolve, reject) => http.get({ host: '127.0.0.1', port: server.address().port, path, headers }, (res) => {
    let text = '';
    res.on('data', (d) => (text += d));
    res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
  }).on('error', reject));
  return { store, uid, cookie, get, close: () => { server.closeAllConnections(); server.close(); } };
}

test('signed out, the page sends the person to sign in and back to it; signed in, it serves the grid page without caching', async () => {
  const w = await world();
  try {
    const out = await w.get('/gw/sandboxes', { accept: 'text/html' });
    assert.equal(out.status, 303);
    assert.equal(out.headers.location, `/gw/login?next=${encodeURIComponent('/gw/sandboxes')}`);
    const inn = await w.get('/gw/sandboxes', { cookie: w.cookie, accept: 'text/html' });
    assert.equal(inn.status, 200);
    assert.match(inn.text, /"page":"sandboxes"/);
    assert.match(inn.text, /grid@example\.com/);
    assert.equal(inn.headers['cache-control'], 'no-store');
  } finally { w.close(); }
});

test('the list gives each sandbox its kind in words, also for a kind the account may no longer create', async () => {
  const w = await world();
  try {
    w.store.createSandbox(w.uid, { name: 'Scan', kind: 'artex' });
    w.store.setKindAccess('grid@example.com', 'artex', false);
    const r = await w.get('/gw/api/sandboxes', { cookie: w.cookie });
    const list = JSON.parse(r.text).sandboxes;
    assert.deepEqual(list.map((s) => [s.name, s.kind, s.kindLabel]), [['Workspace', 'dsh', 'Agent workspace'], ['Scan', 'artex', 'ARTEX']]);
  } finally { w.close(); }
});
