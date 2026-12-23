// Test accounts for authenticated scans (docs/design-scan-ui.md, P3), from the outside in: the validator, the vault, the Store and the API.
// The password must never come back out of any route, the audit trail or the database in plain form. No Docker, no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { hashPassword } from '../../gateway/src/auth.js';
import { loadConfig } from '../../gateway/src/config.js';
import { Store } from '../../gateway/src/db.js';
import { SandboxManager } from '../../gateway/src/sandbox.js';
import { CredentialError, MAX_PER_ACCOUNT, MAX_PER_DOMAIN, cleanCredential, createVault } from '../../gateway/src/scan-credentials.js';
import { createGateway } from '../../gateway/src/server.js';

const PW = 'Sup3r-secret-Pa55 word!';
const SAME = { origin: 'https://localhost' };

test('cleanCredential: trims label and username, keeps the password exactly, refuses everything else', () => {
  assert.deepEqual(cleanCredential({ label: '  Admin ', username: ' bob@x.org ', password: ' p w ' }), { label: 'Admin', username: 'bob@x.org', password: ' p w ' });
  const ok = { label: 'a', username: 'u', password: 'p' };
  for (const bad of [null, [], 'x', 5, {}, { ...ok, label: '' }, { ...ok, label: '   ' }, { ...ok, label: 5 }, { ...ok, username: null }, { ...ok, password: '' }, { ...ok, password: ['x'] },
    { ...ok, label: 'a'.repeat(41) }, { ...ok, username: 'u'.repeat(121) }, { ...ok, password: 'p'.repeat(201) },
    { ...ok, label: 'a\nb' }, { ...ok, username: 'u\u0000' }, { ...ok, password: 'p\r\nq' }, { ...ok, label: 'a‮b' }, { ...ok, label: 'a​b' },
    { ...ok, extra: 1 }, { ...ok, __proto__: { x: 1 }, constructor: 1 }]) {
    assert.throws(() => cleanCredential(bad), (e) => e instanceof CredentialError, `${JSON.stringify(bad)} ${Object.keys(bad ?? {})}`);
  }
});

test('vault: seals and opens; a changed value, another row or another key does not open; the plain text is not in the sealed value', () => {
  const v = createVault('a-runner-secret-0123456789');
  const sealed = v.seal(PW, 1, 7);
  assert.doesNotMatch(sealed, /Sup3r|secret|Pa55/);
  assert.notEqual(v.seal(PW, 1, 7), sealed, 'a fresh nonce each time');
  assert.equal(v.open(sealed, 1, 7), PW);
  assert.equal(v.open(sealed, 2, 7), null, 'another account');
  assert.equal(v.open(sealed, 1, 8), null, 'another domain');
  const [a, iv, tag, body] = sealed.split('.');
  const flip = (s) => (s[0] === 'A' ? 'B' : 'A') + s.slice(1);
  for (const bad of [`${a}.${iv}.${tag}.${flip(body)}`, `${a}.${iv}.${flip(tag)}.${body}`, `${a}.${flip(iv)}.${tag}.${body}`, 'v2.x.y.z', '', 'junk', null, undefined, `${a}.${iv}.${tag}`]) assert.equal(v.open(bad, 1, 7), null, String(bad));
  assert.equal(createVault('another-runner-secret-0123456').open(sealed, 1, 7), null, 'another key');
  assert.throws(() => createVault(''), /secret/);
  assert.throws(() => createVault('short'), /secret/);
});

async function world() {
  const store = new Store(':memory:');
  const a = store.createUser('alice@example.com', hashPassword('a-long-password-1'));
  const b = store.createUser('bob@example.com', hashPassword('a-long-password-1'));
  const plain = store.createUser('carol@example.com', hashPassword('a-long-password-1'));
  store.setKindAccess('alice@example.com', 'artex', true);
  store.setKindAccess('bob@example.com', 'artex', true);
  const cfg = loadConfig({ SANDBOX_UI: 'true', PUBLIC_URL: 'https://localhost/', RUNNER_URL: 'http://r:1', RUNNER_SECRET: 'runner-secret-0123456789', ENABLED_KINDS: 'dsh,artex' });
  const runner = { diskUsage: async () => [], list: async () => [], info: async () => null, remove: async () => {} };
  const manager = new SandboxManager({ runner, cfg, log: () => {}, volumeKeyOf: (id) => store.volumeKeyOfSandbox(id), ownerOf: (id) => store.ownerOfSandbox(id), sandboxIdsOf: (u) => store.sandboxesOf(u).map((s) => s.id) });
  const logs = [];
  const server = createGateway({ cfg, store, manager, log: (...x) => logs.push(x.join(' ')), domainResolver: async () => [] });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const verified = (uid, name) => { const d = store.declareDomain(uid, name); store.markDomainChecked(uid, d.id, true); return d.id; };
  const jar = { a: `gw_session=${store.createSession(a, 600)}`, b: `gw_session=${store.createSession(b, 600)}`, plain: `gw_session=${store.createSession(plain, 600)}` };
  const call = (method, path, { cookie, body, headers = {}, raw } = {}) => new Promise((resolve, reject) => {
    const payload = raw ?? (body === undefined ? undefined : JSON.stringify(body));
    const req = http.request({ host: '127.0.0.1', port: server.address().port, method, path, headers: { connection: 'close', ...(cookie ? { cookie } : {}), ...(payload === undefined ? {} : { 'content-type': 'application/json' }), ...headers } }, (res) => {
      let text = '';
      res.on('data', (d) => (text += d));
      res.on('end', () => { let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ } resolve({ status: res.statusCode, text, json }); });
    });
    req.setTimeout(5000, () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end(payload);
  });
  const events = () => store.db.prepare('SELECT event, user_id, detail FROM audit ORDER BY id').all();
  return { store, a, b, plain, jar, call, events, logs, verified, close: () => { server.closeAllConnections(); server.close(); } };
}

test('API, the whole way through: add, list masked, replace, remove; the password is sealed in the database and absent from every answer, the audit trail and the log', async () => {
  const w = await world();
  try {
    const dom = w.verified(w.a, 'app.example.org');
    const url = `/gw/api/domains/${dom}/accounts`;
    const made = await w.call('POST', url, { cookie: w.jar.a, body: { label: 'Admin', username: 'tester@example.org', password: PW }, headers: SAME });
    assert.equal(made.status, 201, made.text);
    assert.deepEqual(Object.keys(made.json.accounts[0]).sort(), ['createdAt', 'domainId', 'id', 'label', 'updatedAt', 'username']);
    assert.equal(made.json.accounts[0].username, 'tester@example.org');
    const id = made.json.accounts[0].id;
    const row = w.store.db.prepare('SELECT secret FROM scan_credentials WHERE id = ?').get(id);
    assert.match(row.secret, /^v1\./);
    assert.doesNotMatch(row.secret, /Sup3r|Pa55/);
    const first = row.secret;
    const rep = await w.call('PUT', `${url}/${id}`, { cookie: w.jar.a, body: { username: 'new@example.org', password: `${PW}2` }, headers: SAME });
    assert.equal(rep.status, 200, rep.text);
    assert.equal(rep.json.accounts[0].username, 'new@example.org');
    assert.equal(rep.json.accounts[0].label, 'Admin', 'the name stays');
    assert.notEqual(w.store.db.prepare('SELECT secret FROM scan_credentials WHERE id = ?').get(id).secret, first);
    const list = await w.call('GET', url, { cookie: w.jar.a });
    assert.equal(list.status, 200);
    for (const out of [made.text, rep.text, list.text, JSON.stringify(w.events()), w.logs.join('\n')]) assert.doesNotMatch(out, /Sup3r|Pa55|v1\./, 'no password or sealed value leaks');
    for (const out of [JSON.stringify(w.events()), w.logs.join('\n')]) assert.doesNotMatch(out, /tester@example|new@example/, 'no username in the audit trail or the log');
    const gone = await w.call('DELETE', `${url}/${id}`, { cookie: w.jar.a, headers: SAME });
    assert.equal(gone.status, 200);
    assert.deepEqual(gone.json.accounts, []);
    assert.deepEqual(w.events().map((e) => e.event), ['credential.added', 'credential.replaced', 'credential.removed']);
  } finally { w.close(); }
});

test('who can call it: no session, another site, no ARTEX, an unverified domain, another account, hostile ids and bodies', async () => {
  const w = await world();
  try {
    const mine = w.verified(w.a, 'mine.example.org');
    const pending = w.store.declareDomain(w.a, 'pending.example.org').id;
    const theirs = w.verified(w.b, 'theirs.example.org');
    const body = { label: 'x', username: 'u', password: 'p' };
    const cid = w.store.addCredential(w.b, theirs, { label: 'b', username: 'bu', sealed: 'v1.x.y.z' });
    for (const [method, path] of [['GET', `/gw/api/domains/${mine}/accounts`], ['POST', `/gw/api/domains/${mine}/accounts`], ['PUT', `/gw/api/domains/${mine}/accounts/1`], ['DELETE', `/gw/api/domains/${mine}/accounts/1`]]) {
      assert.equal((await w.call(method, path, { body, headers: SAME })).status, 401, `no session ${method}`);
      if (method !== 'GET') for (const origin of ['https://evil.example', 'null']) assert.equal((await w.call(method, path, { cookie: w.jar.a, body, headers: { origin } })).status, 403, `${origin} ${method}`);
      assert.equal((await w.call(method, path, { cookie: w.jar.plain, body, headers: SAME })).status, 404, `no ARTEX ${method}`);
    }
    assert.equal((await w.call('POST', `/gw/api/domains/${pending}/accounts`, { cookie: w.jar.a, body, headers: SAME })).status, 404, 'a domain that is not verified yet');
    assert.equal((await w.call('POST', `/gw/api/domains/${theirs}/accounts`, { cookie: w.jar.a, body, headers: SAME })).status, 404, "another account's domain");
    assert.equal((await w.call('GET', `/gw/api/domains/${theirs}/accounts`, { cookie: w.jar.a })).status, 404);
    assert.equal((await w.call('DELETE', `/gw/api/domains/${mine}/accounts/${cid}`, { cookie: w.jar.a, headers: SAME })).status, 404, "another account's login through my own domain");
    assert.equal((await w.call('PUT', `/gw/api/domains/${mine}/accounts/${cid}`, { cookie: w.jar.a, body: { username: 'x', password: 'y' }, headers: SAME })).status, 404);
    const mine2 = w.verified(w.a, 'second.example.org');
    const own = w.store.addCredential(w.a, mine, { label: 'own', username: 'u', sealed: 'v1.a.b.c' });
    assert.equal((await w.call('DELETE', `/gw/api/domains/${mine2}/accounts/${own}`, { cookie: w.jar.a, headers: SAME })).status, 404, 'my own login through the wrong domain');
    assert.equal((await w.call('PUT', `/gw/api/domains/${mine2}/accounts/${own}`, { cookie: w.jar.a, body: { username: 'x', password: 'y' }, headers: SAME })).status, 404);
    assert.equal(w.store.credentialsOf(w.a, mine).length, 1, 'still there');
    w.store.removeCredential(w.a, own);
    assert.equal(w.store.credentialsOf(w.b, theirs).length, 1, 'untouched');
    assert.equal(w.store.db.prepare('SELECT secret FROM scan_credentials WHERE id = ?').get(cid).secret, 'v1.x.y.z');
    const url = `/gw/api/domains/${mine}/accounts`;
    for (const id of ['0', '01', '-1', '1.5', 'abc', '%2e%2e', '99999999999999999999']) assert.equal((await w.call('DELETE', `${url}/${id}`, { cookie: w.jar.a, headers: SAME })).status, 404, `id ${id}`);
    assert.equal(w.store.credentialsOf(w.a, mine).length, 0, 'nothing was stored by any of it');
    // the write limiter counts refusals too, so the hostile bodies go to a second gateway
    const w2 = await world();
    try {
      const m2 = w2.verified(w2.a, 'mine.example.org');
      const url2 = `/gw/api/domains/${m2}/accounts`;
    for (const raw of ['not json', '[]', 'null', JSON.stringify({ ...body, extra: 1 }), JSON.stringify({ ...body, label: 'a\nb' }), JSON.stringify({ __proto__: { label: 'x' }, label: 5 })]) {
      let r;
      try { r = await w2.call('POST', url2, { cookie: w2.jar.a, raw, headers: SAME }); } catch { continue; } // a reset on an oversized body is a refusal too
      assert.ok([400, 413].includes(r.status), `${raw.slice(0, 40)} gave ${r.status}`);
    }
      assert.equal(w2.store.credentialsOf(w2.a, m2).length, 0, 'no hostile body stored anything');
    } finally { w2.close(); }
    const w3 = await world(); // an oversized body on its own: the client may see a reset instead of a status
    try {
      const m3 = w3.verified(w3.a, 'big.example.org');
      let r = null;
      try { r = await w3.call('POST', `/gw/api/domains/${m3}/accounts`, { cookie: w3.jar.a, raw: JSON.stringify({ label: 'x', username: 'u', password: 'p'.repeat(5000) }), headers: SAME }); } catch { /* reset */ }
      if (r) assert.ok([400, 413].includes(r.status), String(r.status));
      assert.equal(w3.store.credentialsOf(w3.a, m3).length, 0);
    } finally { w3.close(); }
    assert.equal((await w.call('PATCH', url, { cookie: w.jar.a, body, headers: SAME })).status, 404);
    assert.equal((await w.call('PUT', url, { cookie: w.jar.a, body, headers: SAME })).status, 404);
    assert.equal((await w.call('GET', `${url}/1`, { cookie: w.jar.a })).status, 404);
  } finally { w.close(); }
});

test('limits: per domain, per account, one name per domain; removing the domain removes its logins; writes are rate limited and audited once', async () => {
  const w = await world();
  try {
    const d1 = w.verified(w.a, 'one.example.org');
    const seal = createVault('x'.repeat(20));
    for (let i = 0; i < MAX_PER_DOMAIN; i++) w.store.addCredential(w.a, d1, { label: `l${i}`, username: 'u', sealed: seal.seal('p', w.a, d1) });
    assert.throws(() => w.store.addCredential(w.a, d1, { label: 'more', username: 'u', sealed: 's' }), { code: 'limit' });
    const r = await w.call('POST', `/gw/api/domains/${d1}/accounts`, { cookie: w.jar.a, body: { label: 'more', username: 'u', password: 'p' }, headers: SAME });
    assert.equal(r.status, 409);
    assert.throws(() => w.store.addCredential(w.a, d1, { label: 'l0', username: 'u', sealed: 's' }), { code: 'limit' });
    let total = MAX_PER_DOMAIN;
    for (let i = 0; total < MAX_PER_ACCOUNT; i++) { const d = w.verified(w.a, `d${i}.example.org`); for (let j = 0; j < MAX_PER_DOMAIN && total < MAX_PER_ACCOUNT; j++, total++) w.store.addCredential(w.a, d, { label: `l${j}`, username: 'u', sealed: 's' }); }
    const dn = w.verified(w.a, 'last.example.org');
    assert.throws(() => w.store.addCredential(w.a, dn, { label: 'l', username: 'u', sealed: 's' }), { code: 'limit' }, 'the account cap');
    w.store.removeDomain(w.a, d1);
    assert.equal(w.store.db.prepare('SELECT COUNT(*) AS n FROM scan_credentials WHERE domain_id = ?').get(d1).n, 0, 'logins go with their domain');
    const d2 = w.verified(w.b, 'b.example.org');
    w.store.addCredential(w.b, d2, { label: 'same', username: 'u', sealed: 's' });
    assert.throws(() => w.store.addCredential(w.b, d2, { label: 'same', username: 'u', sealed: 's' }), { code: 'invalid' }, 'one name per domain');
    for (let i = 0; i < 14; i++) await w.call('PUT', `/gw/api/domains/${d2}/accounts/1`, { cookie: w.jar.b, body: { username: 'u', password: 'p' }, headers: SAME });
    const blocked = await w.call('POST', `/gw/api/domains/${d2}/accounts`, { cookie: w.jar.b, body: { label: 'x', username: 'u', password: 'p' }, headers: SAME });
    assert.equal(blocked.status, 429);
    await w.call('POST', `/gw/api/domains/${d2}/accounts`, { cookie: w.jar.b, body: { label: 'y', username: 'u', password: 'p' }, headers: SAME });
    assert.equal(w.events().filter((e) => e.event === 'credential.rate_limited').length, 1, 'written once');
  } finally { w.close(); }
});
