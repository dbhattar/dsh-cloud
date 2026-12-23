// The sandbox API (/gw/api/sandboxes) from the outside in, as someone trying to get in: no session, a page on another site driving a signed-in
// browser, another person's sandbox ids, hostile bodies and ids, and a script that creates and deletes in a loop. Each defence has a test that fails
// without it. (The origin check compares the host only, because TLS ends at the proxy; http://<our host> is not a cross-site vector and HSTS covers it.) No Docker: the real manager over a stub runner.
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
  const removed = [];
  const cfg = loadConfig({ SANDBOX_UI: 'true', PUBLIC_URL: 'https://localhost/', RUNNER_URL: 'http://r:1', RUNNER_SECRET: 'runner-secret-0123456789', MAX_SANDBOXES_PER_USER: '100', ...env });
  const runner = { diskUsage: async () => [], list: async () => [], info: async () => null, remove: async (id) => { removed.push(id); } };
  const manager = new SandboxManager({ runner, cfg, log: () => {}, volumeKeyOf: (id) => store.volumeKeyOfSandbox(id), ownerOf: (id) => store.ownerOfSandbox(id), sandboxIdsOf: (u) => store.sandboxesOf(u).map((s) => s.id) });
  const server = createGateway({ cfg, store, manager, log: () => {} });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const jar = { a: `gw_session=${store.createSession(a, 600)}`, b: `gw_session=${store.createSession(b, 600)}` };
  const call = (method, path, { cookie, body, headers = {}, raw } = {}) => new Promise((resolve, reject) => {
    const payload = raw ?? (body === undefined ? undefined : JSON.stringify(body));
    const req = http.request({ host: '127.0.0.1', port: server.address().port, method, path, headers: { connection: 'close', ...(cookie ? { cookie } : {}), ...(payload === undefined ? {} : { 'content-type': 'application/json' }), ...headers } }, (res) => {
      let text = '';
      res.on('data', (d) => (text += d));
      res.on('end', () => { let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ } resolve({ status: res.statusCode, headers: res.headers, text, json }); });
    });
    req.on('error', (e) => reject(Object.assign(e, { message: `${method} ${path} ${String(payload).slice(0, 60)}: ${e.message}` })));
    req.end(payload);
  });
  const audit = () => store.db.prepare('SELECT event, user_id FROM audit ORDER BY id').all();
  return { store, a, b, jar, call, removed, audit, close: () => { server.closeAllConnections(); server.close(); } };
}
const SAME = { origin: 'https://localhost' };

test('without a session nothing in the API answers: reads, creates, renames, switches and deletes are all refused and change nothing', async () => {
  const w = await world();
  try {
    const made = w.store.createSandbox(w.a, { name: 'Mine' });
    for (const [method, path, body] of [['GET', '/gw/api/sandboxes'], ['POST', '/gw/api/sandboxes', { name: 'x' }], ['PATCH', `/gw/api/sandboxes/${made.id}`, { name: 'x' }], ['POST', `/gw/api/sandboxes/${made.id}/activate`], ['DELETE', `/gw/api/sandboxes/${made.id}`]]) {
      const r = await w.call(method, path, { body, headers: SAME });
      assert.equal(r.status, 401, `${method} ${path}: ${r.text}`);
      assert.doesNotMatch(r.text, /Mine|alice/, 'and it says nothing about the account');
    }
    assert.equal(w.store.sandboxesOf(w.a).length, 2);
    assert.equal(w.store.sandbox(made.id).name, 'Mine');
    const forged = await w.call('GET', '/gw/api/sandboxes', { cookie: 'gw_session=not-a-real-token' });
    assert.equal(forged.status, 401, 'a made-up session is no session');
  } finally { w.close(); }
});

test('a page on another site cannot drive a signed-in browser: a write with a foreign (or null, or missing-but-cookie-bearing browser) origin is refused and changes nothing', async () => {
  const w = await world();
  try {
    const made = w.store.createSandbox(w.a, { name: 'Mine' });
    for (const origin of ['https://evil.example', 'null', 'https://localhost.evil.example', 'https://evil.example:443']) {
      for (const [method, path, body] of [['POST', '/gw/api/sandboxes', { name: 'pwned' }], ['PATCH', `/gw/api/sandboxes/${made.id}`, { name: 'pwned' }], ['POST', `/gw/api/sandboxes/${made.id}/activate`], ['DELETE', `/gw/api/sandboxes/${made.id}`]]) {
        const r = await w.call(method, path, { cookie: w.jar.a, body, headers: { origin } });
        assert.equal(r.status, 403, `${origin} ${method} ${path}: ${r.text}`);
      }
    }
    assert.equal(w.store.sandboxesOf(w.a).length, 2, 'nothing was created or deleted');
    assert.equal(w.store.sandbox(made.id).name, 'Mine', 'nothing was renamed');
    assert.deepEqual(w.removed, [], 'the runner was never asked to remove anything');
    assert.match(w.jar.a, /^gw_session=/);
    const ok = await w.call('PATCH', `/gw/api/sandboxes/${made.id}`, { cookie: w.jar.a, body: { name: 'Fine' }, headers: SAME });
    assert.equal(ok.status, 200, 'the same request from the site itself works');
  } finally { w.close(); }
});

test("another person's sandbox: rename, switch and delete answer exactly as for an id that does not exist, and change nothing (no way to learn which ids are taken)", async () => {
  const w = await world();
  try {
    const theirs = w.store.createSandbox(w.b, { name: 'Bobs' });
    const nowhere = 999_999_999;
    for (const [method, suffix, body] of [['PATCH', '', { name: 'stolen' }], ['POST', '/activate'], ['DELETE', '']]) {
      const x = await w.call(method, `/gw/api/sandboxes/${theirs.id}${suffix}`, { cookie: w.jar.a, body, headers: SAME });
      const y = await w.call(method, `/gw/api/sandboxes/${nowhere}${suffix}`, { cookie: w.jar.a, body, headers: SAME });
      assert.equal(x.status, 404, `${method}: ${x.text}`);
      assert.deepEqual([x.status, x.json], [y.status, y.json], `${method}: indistinguishable from a sandbox that does not exist`);
    }
    assert.equal(w.store.sandbox(theirs.id).name, 'Bobs');
    assert.equal(w.store.sandboxesOf(w.b).length, 2);
    assert.equal(w.store.activeSandboxId(w.a), w.a, "Alice's active sandbox did not change");
    assert.deepEqual(w.removed, [], 'and the runner was not asked to touch it');
    const list = await w.call('GET', '/gw/api/sandboxes', { cookie: w.jar.a });
    assert.doesNotMatch(list.text, /Bobs|bob@/, 'the list never mentions it');
  } finally { w.close(); }
});

test('hostile ids, bodies and names are refused with a plain error and change nothing', async () => {
  const w = await world({ SANDBOX_WRITES_PER_MINUTE: '0' }); // many requests here: the rate limit has its own test
  try {
    const mine = w.store.createSandbox(w.a, { name: 'Mine' });
    for (const id of ['0', '01', '1e3', '-1', '1.5', '%31', '99999999999999999', 'abc']) {
      for (const method of ['PATCH', 'DELETE']) {
        const r = await w.call(method, `/gw/api/sandboxes/${id}`, { cookie: w.jar.a, body: { name: 'x' }, headers: SAME });
        assert.ok(r.status >= 400 && r.status < 500, `${method} ${id}: ${r.status} ${r.text}`);
      }
    }
    assert.equal(w.store.sandboxesOf(w.a).length, 2);
    // Dot segments are resolved before routing, so a path that walks into someone else's id is checked as that id: still not found, still unchanged.
    for (const path of [`/gw/api/sandboxes/${mine.id}/../${w.b}`, `/gw/api/sandboxes/${mine.id}%2f..%2f${w.b}`, `/gw/api/sandboxes/./${w.b}`]) {
      for (const method of ['PATCH', 'DELETE']) {
        const r = await w.call(method, path, { cookie: w.jar.a, body: method === 'PATCH' ? { name: 'stolen' } : undefined, headers: SAME });
        assert.ok(r.status === 404 || r.status === 400, `${method} ${path}: ${r.status}`);
      }
    }
    assert.equal(w.store.sandbox(w.b).name, 'Workspace', "Bob's sandbox was not renamed");
    assert.equal(w.store.sandboxesOf(w.b).length, 1);
    assert.deepEqual(w.removed, []);
    for (const raw of ['{', 'null', '[]', '"x"', '{"name":{"$ne":1}}', '{"name":["a"]}', '{"name":12}']) {
      const r = await w.call('POST', '/gw/api/sandboxes', { cookie: w.jar.a, raw, headers: SAME });
      assert.ok(r.status >= 400 && r.status < 500, `${raw}: ${r.status} ${r.text}`);
      assert.doesNotMatch(r.text, /at .*\.js|node_modules|SyntaxError/, `${raw}: no stack or parser detail in the answer`);
    }
    const names = ['', ' ', 'a'.repeat(61), 'x\u0000y', 'bell\u0007', 'x\u007fy', 'x\u009fy'];
    for (const name of names) {
      const r = await w.call('POST', '/gw/api/sandboxes', { cookie: w.jar.a, body: { name }, headers: SAME });
      assert.equal(r.status, 400, `${JSON.stringify(name)}: ${r.text}`);
    }
    // Line breaks and line separators are whitespace: they are collapsed to a space, so a name can never hold one when it is stored or shown.
    for (const name of ['line\nbreak', 'x\u2028y', 'tab\there', '  padded  ']) {
      const r = await w.call('POST', '/gw/api/sandboxes', { cookie: w.jar.a, body: { name }, headers: SAME });
      assert.equal(r.status, 201, `${JSON.stringify(name)}: ${r.text}`);
    }
    for (const sb of w.store.sandboxesOf(w.a)) assert.doesNotMatch(sb.name, /[\u0000-\u001f\u007f-\u009f\u2028\u2029]|^\s|\s$|\s\s/, `stored name ${JSON.stringify(sb.name)} is clean`);
    for (const sb of w.store.sandboxesOf(w.a).filter((x) => !x.original && x.id !== mine.id)) w.store.deleteSandbox(w.a, sb.id);
    const huge = await w.call('POST', '/gw/api/sandboxes', { cookie: w.jar.a, raw: JSON.stringify({ name: 'a'.repeat(2_000_000) }), headers: SAME }).catch((e) => ({ status: 0, text: String(e) }));
    assert.ok(huge.status === 0 || (huge.status >= 400 && huge.status < 500), `a 2 MB body is refused: ${huge.status}`);
    for (const kind of ['artex', 'nope', '', null, 7, ['dsh'], { a: 1 }, '__proto__', 'constructor']) {
      const r = await w.call('POST', '/gw/api/sandboxes', { cookie: w.jar.a, body: { name: 'k', kind }, headers: SAME });
      assert.equal(r.status, 400, `kind ${JSON.stringify(kind)}: ${r.text}`);
    }
    const off = await w.call('POST', '/gw/api/sandboxes', { cookie: w.jar.a, body: { name: 'k2', kind: 'artex' }, headers: SAME });
    const missing = await w.call('POST', '/gw/api/sandboxes', { cookie: w.jar.a, body: { name: 'k3', kind: 'does-not-exist' }, headers: SAME });
    assert.equal(off.json.error, missing.json.error, 'a kind that is off and one that does not exist get the same answer');
    assert.equal(w.store.sandboxesOf(w.a).length, 2, 'none of that created anything');
  } finally { w.close(); }
});

test('a script that creates, switches and deletes in a loop is stopped: per-account limit on changes (429), reads and other accounts unaffected, one audit row, 0 turns it off', async () => {
  const w = await world({ SANDBOX_WRITES_PER_MINUTE: '5' });
  try {
    const statuses = [];
    for (let i = 0; i < 8; i++) statuses.push((await w.call('POST', '/gw/api/sandboxes', { cookie: w.jar.a, body: { name: `s${i}` }, headers: SAME })).status);
    assert.deepEqual(statuses, [201, 201, 201, 201, 201, 429, 429, 429]);
    const blocked = await w.call('POST', '/gw/api/sandboxes', { cookie: w.jar.a, body: { name: 'more' }, headers: SAME });
    assert.equal(blocked.json.code, 'rate_limited');
    assert.match(blocked.json.error, /Wait a minute/);
    assert.equal(w.store.sandboxesOf(w.a).length, 1 + 5, 'the refused ones created nothing');
    const mine = w.store.sandboxesOf(w.a)[1];
    for (const [method, path, body] of [['PATCH', `/gw/api/sandboxes/${mine.id}`, { name: 'r' }], ['POST', `/gw/api/sandboxes/${mine.id}/activate`], ['DELETE', `/gw/api/sandboxes/${mine.id}`]]) {
      assert.equal((await w.call(method, path, { cookie: w.jar.a, body, headers: SAME })).status, 429, `${method} is counted too`);
    }
    assert.deepEqual(w.removed, [], 'a refused delete never reaches the runner');
    assert.equal((await w.call('GET', '/gw/api/sandboxes', { cookie: w.jar.a })).status, 200, 'reading the list is not limited');
    assert.equal((await w.call('POST', '/gw/api/sandboxes', { cookie: w.jar.b, body: { name: 'bobs' }, headers: SAME })).status, 201, "one account's loop does not block another");
    assert.equal(w.audit().filter((e) => e.event === 'sandbox.rate_limited').length, 1, 'written down once, not once per refused request');
  } finally { w.close(); }
  const off = await world({ SANDBOX_WRITES_PER_MINUTE: '0' });
  try {
    for (let i = 0; i < 40; i++) assert.equal((await off.call('POST', '/gw/api/sandboxes', { cookie: off.jar.a, body: { name: `s${i}` }, headers: SAME })).status, 201);
  } finally { off.close(); }
});

test('a rename is written to the audit trail without the name, and a create and delete with the account and sandbox', async () => {
  const w = await world();
  try {
    const made = (await w.call('POST', '/gw/api/sandboxes', { cookie: w.jar.a, body: { name: 'Secret client project' }, headers: SAME })).json.sandbox;
    assert.equal((await w.call('PATCH', `/gw/api/sandboxes/${made}`, { cookie: w.jar.a, body: { name: 'Another secret name' }, headers: SAME })).status, 200);
    assert.equal((await w.call('DELETE', `/gw/api/sandboxes/${made}`, { cookie: w.jar.a, headers: SAME })).status, 200);
    assert.deepEqual(w.audit().map((e) => e.event).filter((e) => e.startsWith('sandbox.')), ['sandbox.created', 'sandbox.renamed', 'sandbox.deleted']);
    const dump = JSON.stringify(w.store.db.prepare('SELECT * FROM audit').all());
    assert.doesNotMatch(dump, /Secret client|Another secret/, 'names are the person\'s own words and stay out of the audit trail');
  } finally { w.close(); }
});
