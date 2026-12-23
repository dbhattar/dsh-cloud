// The sandbox pages are hidden unless SANDBOX_UI=true (docs/design-scan-ui.md, slice P0). Only the PAGES: the sandbox API and manager are not touched.
// Real gateway over a real store; the manager and runner are spies, so "nothing about the sandbox was touched" is checked, not assumed. Each defence has
// a test that fails without it.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { hashPassword } from '../../gateway/src/auth.js';
import { loadConfig } from '../../gateway/src/config.js';
import { Store } from '../../gateway/src/db.js';
import { createGateway } from '../../gateway/src/server.js';

const PW = 'a-long-password-1';
const servers = [];
after(() => servers.forEach((s) => { s.closeAllConnections(); s.close(); }));
const bootOf = (html) => JSON.parse(/<script id="gw-boot" type="application\/json">(.*?)<\/script>/s.exec(html)[1]);

async function world(env = {}) {
  const store = new Store(':memory:');
  const touched = [];
  const manager = { touch: (id) => touched.push(['touch', id]), releaseUserHold: (id) => touched.push(['release', id]), ready: async (id) => { touched.push(['ready', id]); return null; }, ensure: async (id) => { touched.push(['ensure', id]); return {}; }, status: () => ({}), statusOf: () => ({}), stopAndHold: async () => {}, restart: async () => {}, displayState: () => 'stopped' };
  const cfg = loadConfig({ PUBLIC_URL: 'https://localhost/', RUNNER_URL: 'http://r:1', RUNNER_SECRET: 'runner-secret-0123456789', ENABLED_KINDS: 'dsh,artex', ...env });
  const server = createGateway({ cfg, store, manager, log: () => {} });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  servers.push(server);
  const url = `http://127.0.0.1:${server.address().port}`;
  const uid = store.createUser('maya@example.com', hashPassword(PW));
  const cookie = `gw_session=${store.createSession(uid, 600)}`;
  const get = (path, { signedIn = true, headers = {} } = {}) => fetch(url + path, { redirect: 'manual', headers: { ...(signedIn ? { cookie } : {}), ...headers } });
  const post = (path, fields, headers = {}) => fetch(url + path, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'https://localhost', ...headers }, body: new URLSearchParams(fields).toString() });
  return { store, touched, get, post, uid, cfg };
}

test('config: the sandbox pages are off unless SANDBOX_UI is exactly "true"', () => {
  const env = { PUBLIC_URL: 'https://localhost/', RUNNER_URL: 'http://r:1', RUNNER_SECRET: 'runner-secret-0123456789' };
  assert.equal(loadConfig(env).sandboxUi, false, 'off by default');
  for (const v of ['', 'false', '1', 'yes', 'TRUE', ' true']) assert.equal(loadConfig({ ...env, SANDBOX_UI: v }).sandboxUi, false, JSON.stringify(v));
  assert.equal(loadConfig({ ...env, SANDBOX_UI: 'true' }).sandboxUi, true);
});

test('off: signing in lands on the overview, and an already signed-in visitor is sent there too', async () => {
  const w = await world();
  const r = await w.post('/gw/login', { email: 'maya@example.com', password: PW });
  assert.equal(r.status, 303);
  assert.equal(r.headers.get('location'), '/gw/overview');
  const again = await w.get('/gw/login');
  assert.equal(again.headers.get('location'), '/gw/overview');
  const deep = await w.post('/gw/login', { email: 'maya@example.com', password: PW, next: '/gw/domains' });
  assert.equal(deep.headers.get('location'), '/gw/domains', 'a page the person asked for still wins');
});

test('off: the dashboard and the workspace page are not served, and nothing about the sandbox is touched', async () => {
  const w = await world();
  const dash = await w.get('/gw/sandboxes');
  assert.equal(dash.status, 303);
  assert.equal(dash.headers.get('location'), '/gw/overview');
  assert.equal((await w.get('/gw/sandboxes', { signedIn: false })).headers.get('location'), '/gw/login?next=%2Fgw%2Fsandboxes', 'a stranger is still asked to sign in first');
  const doc = await w.get('/', { headers: { 'sec-fetch-dest': 'document', accept: 'text/html' } });
  assert.equal(doc.status, 303, 'a browser page navigation to the workspace goes home');
  assert.equal(doc.headers.get('location'), '/gw/overview');
  const deep = await w.get('/some/deep/link?x=1', { headers: { 'sec-fetch-dest': 'document', accept: 'text/html' } });
  assert.equal(deep.headers.get('location'), '/gw/overview');
  assert.deepEqual(w.touched, [], 'no activity was recorded and nothing was started: the sandbox manager was not called');
});

test('off: the sandbox API is unchanged (it is a page switch, not a permission)', async () => {
  const w = await world();
  const r = await w.get('/gw/api/sandboxes');
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.ok(Array.isArray(j.sandboxes) && j.sandboxes.length >= 1, 'the account still has its sandbox in the API');
});

test('on: today\'s behaviour exactly (login lands on the dashboard, the dashboard and workspace are served)', async () => {
  const w = await world({ SANDBOX_UI: 'true' });
  assert.equal((await w.post('/gw/login', { email: 'maya@example.com', password: PW })).headers.get('location'), '/gw/sandboxes');
  const dash = await w.get('/gw/sandboxes');
  assert.equal(dash.status, 200);
  assert.equal(bootOf(await dash.text()).page, 'sandboxes');
  const doc = await w.get('/', { headers: { 'sec-fetch-dest': 'document', accept: 'text/html' } });
  assert.equal(doc.status, 200);
  assert.equal(bootOf(await doc.text()).page, 'shell');
});

test('the login page says which product it is for', async () => {
  const off = bootOf(await (await (await world()).get('/gw/login', { signedIn: false })).text());
  assert.equal(off.product, 'scans');
  const on = bootOf(await (await (await world({ SANDBOX_UI: 'true' })).get('/gw/login', { signedIn: false })).text());
  assert.equal(on.product, 'workspace');
});

test('the domains and scans pages: off shows a notice to an account without scanning instead of redirecting to a dashboard that is hidden; on redirects as before', async () => {
  const off = await world(); // no ARTEX grant, no scans on the deployment
  for (const path of ['/gw/domains', '/gw/scans']) {
    const r = await off.get(path);
    assert.equal(r.status, 200, `${path} answers`);
    const boot = bootOf(await r.text());
    assert.equal(boot.enabled, false);
    assert.equal(boot.sandboxUi, false);
  }
  const on = await world({ SANDBOX_UI: 'true' });
  for (const path of ['/gw/domains', '/gw/scans']) {
    const r = await on.get(path);
    assert.equal(r.status, 303);
    assert.equal(r.headers.get('location'), '/gw/sandboxes');
  }
  off.store.setKindAccess('maya@example.com', 'artex', true);
  assert.equal(bootOf(await (await off.get('/gw/domains')).text()).enabled, true, 'with the grant the domains page is enabled');
});
