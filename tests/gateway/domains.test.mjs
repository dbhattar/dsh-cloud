// Declaring and proving control of a domain (docs/design-verified-domains.md, stage 1) from the outside in: the name check, the DNS TXT check with
// a fake resolver, the Store, and the API as someone trying to get in. Each defence has a test that fails without it. No Docker, no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { hashPassword } from '../../gateway/src/auth.js';
import { loadConfig } from '../../gateway/src/config.js';
import { Store } from '../../gateway/src/db.js';
import { MAX_DOMAINS_PER_USER, checkTxt, cleanDomain, txtName, txtValue } from '../../gateway/src/domains.js';
import { SandboxManager } from '../../gateway/src/sandbox.js';
import { createGateway } from '../../gateway/src/server.js';

test('cleanDomain accepts a plain host name and refuses everything else', () => {
  assert.equal(cleanDomain('  App.Example.ORG. '), 'app.example.org');
  for (const bad of ['', 'localhost', 'example', '*.example.org', 'https://example.org', 'example.org/path', 'example.org:443', 'user@example.org', '10.0.0.1', '[::1]', 'a b.example.org', '-a.example.org', 'a..example.org', 'exa\nmple.org', 'example.org\u0000', `${'a'.repeat(64)}.example.org`, `${'a.'.repeat(130)}org`, 'пример.рф', null, undefined, 42, {}, ['a.example.org']]) {
    assert.equal(cleanDomain(bad), null, JSON.stringify(bad));
  }
});

test('checkTxt matches only the exact record, joins split chunks, and tells a missing name from a failed lookup', async () => {
  const token = 'abc123';
  const resolver = (records) => async (name) => { assert.equal(name, txtName('example.org')); return records; };
  assert.equal(await checkTxt('example.org', token, resolver([['v=spf1 -all'], [txtValue(token)]])), 'match');
  assert.equal(await checkTxt('example.org', token, resolver([['dsh-verify=', 'abc123']])), 'match', 'a long value split in chunks is joined');
  assert.equal(await checkTxt('example.org', token, resolver([[`${txtValue(token)} `], [`x${txtValue(token)}`], [txtValue('other')], [`dsh-verify=${token}extra`]])), 'nomatch', 'prefixes, suffixes and other tokens do not count');
  assert.equal(await checkTxt('example.org', token, resolver([])), 'nomatch');
  for (const code of ['ENOTFOUND', 'ENODATA']) assert.equal(await checkTxt('example.org', token, async () => { throw Object.assign(new Error('x'), { code }); }), 'nomatch');
  for (const code of ['ETIMEOUT', 'ESERVFAIL', undefined]) assert.equal(await checkTxt('example.org', token, async () => { throw Object.assign(new Error('x'), { code }); }), 'error', 'a failed lookup is not a verdict on the domain');
});

test('Store: declare, list, verify, remove; one row per account and domain; a cap; ids of other accounts look like ids that do not exist', () => {
  const store = new Store(':memory:');
  const a = store.createUser('a@example.com', hashPassword('a-long-password-1'));
  const b = store.createUser('b@example.com', hashPassword('a-long-password-1'));
  const d = store.declareDomain(a, 'App.Example.org');
  assert.equal(d.domain, 'app.example.org');
  assert.equal(d.status, 'pending');
  assert.match(d.token, /^[0-9a-f]{32}$/);
  assert.deepEqual(store.verifiedDomainsOf(a), []);
  assert.throws(() => store.declareDomain(a, 'app.example.org'), { code: 'duplicate' });
  assert.throws(() => store.declareDomain(a, 'https://app.example.org'), { code: 'invalid_domain' });
  assert.notEqual(store.declareDomain(b, 'app.example.org').token, d.token, 'another account may declare the same name, with its own token');
  assert.equal(store.domainOf(b, d.id), null, "another account's id is the same answer as no such id");
  assert.throws(() => store.markDomainChecked(b, d.id, true), { code: 'not_found' });
  assert.throws(() => store.removeDomain(b, d.id), { code: 'not_found' });
  assert.equal(store.markDomainChecked(a, d.id, false).status, 'failed');
  const ok = store.markDomainChecked(a, d.id, true);
  assert.equal(ok.status, 'verified');
  assert.ok(ok.verifiedAt);
  assert.equal(store.markDomainChecked(a, d.id, false).status, 'verified', 'a later failed check does not undo a verification');
  assert.deepEqual(store.verifiedDomainsOf(a), ['app.example.org']);
  assert.deepEqual(store.verifiedDomainsOf(b), [], 'verified for one account, not for the other');
  store.removeDomain(a, d.id);
  assert.deepEqual(store.verifiedDomainsOf(a), []);
  for (let i = 0; i < MAX_DOMAINS_PER_USER; i++) store.declareDomain(a, `d${i}.example.org`);
  assert.throws(() => store.declareDomain(a, 'one-more.example.org'), { code: 'limit' });
});

async function world({ artex = true, resolver } = {}) {
  const store = new Store(':memory:');
  const a = store.createUser('alice@example.com', hashPassword('a-long-password-1'));
  const b = store.createUser('bob@example.com', hashPassword('a-long-password-1'));
  const plain = store.createUser('carol@example.com', hashPassword('a-long-password-1'));
  if (artex) { store.setKindAccess('alice@example.com', 'artex', true); store.setKindAccess('bob@example.com', 'artex', true); }
  const cfg = loadConfig({ SANDBOX_UI: 'true', PUBLIC_URL: 'https://localhost/', RUNNER_URL: 'http://r:1', RUNNER_SECRET: 'runner-secret-0123456789', ENABLED_KINDS: 'dsh,artex' });
  const runner = { diskUsage: async () => [], list: async () => [], info: async () => null, remove: async () => {} };
  const manager = new SandboxManager({ runner, cfg, log: () => {}, volumeKeyOf: (id) => store.volumeKeyOfSandbox(id), ownerOf: (id) => store.ownerOfSandbox(id), sandboxIdsOf: (u) => store.sandboxesOf(u).map((s) => s.id) });
  const looked = [];
  const server = createGateway({ cfg, store, manager, log: () => {}, domainResolver: async (name) => { looked.push(name); return resolver ? resolver(name) : []; } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const jar = { a: `gw_session=${store.createSession(a, 600)}`, b: `gw_session=${store.createSession(b, 600)}`, plain: `gw_session=${store.createSession(plain, 600)}` };
  const call = (method, path, { cookie, body, headers = {}, raw } = {}) => new Promise((resolve, reject) => {
    const payload = raw ?? (body === undefined ? undefined : JSON.stringify(body));
    const req = http.request({ host: '127.0.0.1', port: server.address().port, method, path, headers: { connection: 'close', ...(cookie ? { cookie } : {}), ...(payload === undefined ? {} : { 'content-type': 'application/json' }), ...headers } }, (res) => {
      let text = '';
      res.on('data', (d) => (text += d));
      res.on('end', () => { let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ } resolve({ status: res.statusCode, headers: res.headers, text, json }); });
    });
    req.on('error', reject);
    req.end(payload);
  });
  const events = () => store.db.prepare('SELECT event, user_id, detail FROM audit ORDER BY id').all();
  return { store, a, b, plain, jar, call, looked, events, close: () => { server.closeAllConnections(); server.close(); } };
}
const SAME = { origin: 'https://localhost' };

test('API, the whole way through: declare, see the record to publish, fail until it is published, verify, remove; every step audited', async () => {
  let published = [];
  const w = await world({ resolver: async () => published });
  try {
    const made = await w.call('POST', '/gw/api/domains', { cookie: w.jar.a, body: { domain: 'App.Example.org' }, headers: SAME });
    assert.equal(made.status, 201, made.text);
    const item = made.json.domains[0];
    assert.equal(item.domain, 'app.example.org');
    assert.equal(item.txtName, '_dsh-verify.app.example.org');
    assert.match(item.txtValue, /^dsh-verify=[0-9a-f]{32}$/);
    const before = await w.call('POST', `/gw/api/domains/${item.id}/verify`, { cookie: w.jar.a, headers: SAME });
    assert.equal(before.status, 200);
    assert.equal(before.json.domains[0].status, 'failed');
    published = [[item.txtValue]];
    const after = await w.call('POST', `/gw/api/domains/${item.id}/verify`, { cookie: w.jar.a, headers: SAME });
    assert.equal(after.json.domains[0].status, 'verified');
    assert.equal(after.json.domains[0].txtValue, null, 'nothing left to publish');
    assert.deepEqual(w.store.verifiedDomainsOf(w.a), ['app.example.org']);
    assert.deepEqual(w.looked, ['_dsh-verify.app.example.org', '_dsh-verify.app.example.org']);
    const again = await w.call('POST', `/gw/api/domains/${item.id}/verify`, { cookie: w.jar.a, headers: SAME });
    assert.equal(again.status, 200);
    assert.equal(w.looked.length, 2, 'a verified domain is not looked up again');
    const gone = await w.call('DELETE', `/gw/api/domains/${item.id}`, { cookie: w.jar.a, headers: SAME });
    assert.equal(gone.status, 200);
    assert.deepEqual(gone.json.domains, []);
    assert.deepEqual(w.store.verifiedDomainsOf(w.a), []);
    assert.deepEqual(w.events().map((e) => e.event), ['domain.declare', 'domain.verify_failed', 'domain.verified', 'domain.revoke']);
    assert.doesNotMatch(JSON.stringify(w.events()), /dsh-verify=[0-9a-f]{32}/, 'the token is not written to the audit trail');
  } finally { w.close(); }
});

test('without a session, from another site, or without ARTEX access, nothing answers and nothing changes', async () => {
  const w = await world();
  try {
    const mine = w.store.declareDomain(w.a, 'mine.example.org');
    for (const [method, path, body] of [['GET', '/gw/api/domains'], ['POST', '/gw/api/domains', { domain: 'x.example.org' }], ['POST', `/gw/api/domains/${mine.id}/verify`], ['DELETE', `/gw/api/domains/${mine.id}`]]) {
      assert.equal((await w.call(method, path, { body, headers: SAME })).status, 401, `no session: ${method} ${path}`);
      assert.equal((await w.call(method, path, { cookie: 'gw_session=made-up', body, headers: SAME })).status, 401, `forged session: ${method} ${path}`);
      if (method !== 'GET') for (const origin of ['https://evil.example', 'null', 'https://localhost.evil.example']) assert.equal((await w.call(method, path, { cookie: w.jar.a, body, headers: { origin } })).status, 403, `${origin} ${method} ${path}`);
      assert.equal((await w.call(method, path, { cookie: w.jar.plain, body, headers: SAME })).status, 404, `an account without ARTEX: ${method} ${path}`);
    }
    assert.equal(w.store.domainsOf(w.a).length, 1);
    assert.equal(w.store.domainsOf(w.plain).length, 0);
    assert.equal(w.looked.length, 0, 'no lookup was made for any of it');
    const page = await w.call('GET', '/gw/domains', { cookie: w.jar.plain });
    assert.equal(page.status, 303, 'the page is not offered to an account without ARTEX');
    assert.equal((await w.call('GET', '/gw/domains', { cookie: w.jar.a })).status, 200);
    assert.equal((await w.call('GET', '/gw/domains')).status, 303);
  } finally { w.close(); }
});

test("another account's domain id answers as an id that does not exist, for check and remove, and nothing is looked up or changed", async () => {
  const w = await world();
  try {
    const theirs = w.store.declareDomain(w.b, 'bobs.example.org');
    const nowhere = await w.call('POST', '/gw/api/domains/999999999/verify', { cookie: w.jar.a, headers: SAME });
    for (const [method, suffix] of [['POST', '/verify'], ['DELETE', '']]) {
      const r = await w.call(method, `/gw/api/domains/${theirs.id}${suffix}`, { cookie: w.jar.a, headers: SAME });
      const x = await w.call(method, `/gw/api/domains/999999999${suffix}`, { cookie: w.jar.a, headers: SAME });
      assert.equal(r.status, 404);
      assert.deepEqual([r.status, r.json], [x.status, x.json], `${method}: the same answer as for an id that is not there`);
    }
    assert.equal(nowhere.status, 404);
    assert.equal(w.store.domainOf(w.b, theirs.id).domain, 'bobs.example.org');
    assert.deepEqual(w.looked, []);
    const list = await w.call('GET', '/gw/api/domains', { cookie: w.jar.a });
    assert.doesNotMatch(list.text, /bobs\.example/);
  } finally { w.close(); }
});

test('hostile input is a plain 4xx: names, ids, bodies; and the stored list never changes', async () => {
  const w = await world();
  try {
    for (const domain of ['localhost', '*.example.org', 'https://example.org', 'example.org/x', '10.0.0.1', '../etc', 'a'.repeat(400), 'ex\u0000ample.org', '', null, 5, ['a.example.org'], { toString: 'x' }]) {
      const r = await w.call('POST', '/gw/api/domains', { cookie: w.jar.a, body: { domain }, headers: SAME });
      assert.equal(r.status, 400, `${JSON.stringify(domain)}: ${r.text}`);
      assert.equal(r.json.code, 'invalid_domain');
    }
    for (const raw of ['null', '[]', '"a.example.org"', '{', '7']) assert.equal((await w.call('POST', '/gw/api/domains', { cookie: w.jar.a, raw, headers: SAME })).status, 400, raw);
    const huge = await w.call('POST', '/gw/api/domains', { cookie: w.jar.a, raw: JSON.stringify({ domain: 'a.example.org', pad: 'x'.repeat(2_000_000) }), headers: SAME }).catch((e) => ({ status: 0, text: String(e) }));
    assert.ok(huge.status === 400 || huge.status === 0, `a body over 4 KB is refused or the connection is dropped, not read: ${huge.status}`);
    assert.equal((await w.call('POST', '/gw/api/domains', { cookie: w.jar.a, raw: '{"__proto__":{"domain":"p.example.org"},"constructor":1}', headers: SAME })).status, 400, 'prototype-looking keys do not become a domain');
    for (const id of ['0', '-1', '01', 'abc', '1e3', '99999999999999999', '1%2F..', '1/verify/x']) {
      const r = await w.call('DELETE', `/gw/api/domains/${id}`, { cookie: w.jar.a, headers: SAME });
      assert.ok([404].includes(r.status), `${id}: ${r.status}`);
    }
    assert.equal(w.store.domainsOf(w.a).length, 0);
    assert.doesNotMatch((await w.call('POST', '/gw/api/domains', { cookie: w.jar.a, raw: '{', headers: SAME })).text, /at |\.js:\d/, 'no stack trace');
  } finally { w.close(); }
});

test('a script cannot use the check as a DNS lookup machine or flood the list: checks and writes are limited and the first refusal is audited once', async () => {
  const w = await world();
  try {
    const d = w.store.declareDomain(w.a, 'slow.example.org');
    const statuses = [];
    for (let i = 0; i < 14; i++) statuses.push((await w.call('POST', `/gw/api/domains/${d.id}/verify`, { cookie: w.jar.a, headers: SAME })).status);
    assert.deepEqual(statuses.slice(0, 10), Array(10).fill(200));
    assert.deepEqual(statuses.slice(10), Array(4).fill(429), 'ten checks of one domain in ten minutes, then refused');
    assert.equal(w.looked.length, 10, 'a refused check made no lookup');
    assert.equal(w.events().filter((e) => e.event === 'domain.rate_limited').length, 1, 'one audit row for the whole flood');
    const w2 = await world();
    try {
      const writes = [];
      for (let i = 0; i < 25; i++) writes.push((await w2.call('POST', '/gw/api/domains', { cookie: w2.jar.a, body: { domain: `n${i}.example.org` }, headers: SAME })).status);
      assert.equal(writes.filter((s) => s === 201).length, MAX_DOMAINS_PER_USER, 'the cap holds');
      assert.ok(writes.includes(429), 'and writes are rate limited per account');
      assert.equal((await w2.call('GET', '/gw/api/domains', { cookie: w2.jar.b })).json.domains.length, 0, 'the other account is unaffected');
    } finally { w2.close(); }
  } finally { w.close(); }
});

test('a failed DNS lookup is reported as such and is not recorded as a failed verification', async () => {
  const w = await world({ resolver: async () => { throw Object.assign(new Error('timeout'), { code: 'ETIMEOUT' }); } });
  try {
    const d = w.store.declareDomain(w.a, 'down.example.org');
    const r = await w.call('POST', `/gw/api/domains/${d.id}/verify`, { cookie: w.jar.a, headers: SAME });
    assert.equal(r.status, 400);
    assert.match(r.json.error, /did not complete/);
    assert.equal(w.store.domainOf(w.a, d.id).status, 'pending');
  } finally { w.close(); }
});
