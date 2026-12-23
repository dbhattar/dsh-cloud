// Comparing a scan with the previous one of the same domain (docs/design-scan-ui.md, P4): the fingerprint, the matching, the store's choice of
// "previous", and the findings route. A match is a good sign and a miss proves nothing, so the tests also pin what it must NOT claim.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { hashPassword } from '../../gateway/src/auth.js';
import { loadConfig } from '../../gateway/src/config.js';
import { Store } from '../../gateway/src/db.js';
import { SandboxManager } from '../../gateway/src/sandbox.js';
import { compareFindings, fingerprint } from '../../gateway/src/scan-findings.js';
import { ScanManager } from '../../gateway/src/scans.js';
import { createGateway } from '../../gateway/src/server.js';

const F = (name, vulnclass = 'info_disclosure', asset = 'https://a.example.org/.env', severity = 'high') => ({ severity, name, vulnclass, summary: 's', evidence: 'e', status: 'open', verification: 'verified', assets: asset ? [asset] : [] });

test('fingerprint: the same problem worded with other case, spacing, punctuation, query or scheme matches; another class, title or place does not', () => {
  const base = fingerprint(F('Exposed .env file'));
  assert.match(base, /^[0-9a-f]{16}$/);
  for (const same of [F('exposed  .ENV file!'), F('Exposed .env file', 'Info-Disclosure'), F('Exposed .env file', 'info_disclosure', 'http://A.example.org/.env?x=1#top'), F('Exposed .env file', 'info_disclosure', 'https://a.example.org/.env/'), { ...F('Exposed .env file'), severity: 'low', summary: 'other words', evidence: 'other' }]) assert.equal(fingerprint(same), base, JSON.stringify(same));
  for (const other of [F('Exposed .git folder'), F('Exposed .env file', 'xss'), F('Exposed .env file', 'info_disclosure', 'https://a.example.org/other.env'), F('Exposed .env file', 'info_disclosure', null)]) assert.notEqual(fingerprint(other), base, JSON.stringify(other));
  assert.doesNotThrow(() => fingerprint(null));
  assert.doesNotThrow(() => fingerprint({}));
  assert.notEqual(fingerprint(F('a', 'b', 'c')), fingerprint(F('a b', 'c', '')), 'the parts are kept apart');
});

test('compareFindings: new, still there and not seen; duplicates match one for one; the list of gone ones carries no evidence', () => {
  const prev = [F('A'), F('B'), F('B'), F('Gone', 'xss', 'https://a.example.org/x', 'medium')];
  const now = [F('B'), F('C'), F('A'), F('B'), F('B')];
  const d = compareFindings(now, prev);
  assert.deepEqual(d.states, ['still', 'new', 'still', 'still', 'new'], 'two B before, three now: one is new');
  assert.deepEqual(d.counts, { new: 2, still: 3, gone: 1 });
  assert.deepEqual(d.gone, [{ severity: 'medium', name: 'Gone', vulnclass: 'xss' }]);
  assert.deepEqual(compareFindings([], prev).counts, { new: 0, still: 0, gone: 4 });
  assert.deepEqual(compareFindings(now, []).states, ['new', 'new', 'new', 'new', 'new']);
  assert.equal(compareFindings(Array.from({ length: 80 }, (_, i) => F(`n${i}`)), []).gone.length, 0);
  const many = compareFindings([], Array.from({ length: 80 }, (_, i) => F(`n${i}`)));
  assert.equal(many.gone.length, 50, 'the list is capped');
  assert.equal(many.counts.gone, 80, 'the count is not');
});

async function world() {
  const store = new Store(':memory:');
  const mk = (email) => store.createUser(email, hashPassword('a-long-password-1'));
  const a = mk('alice@example.com'); const b = mk('bob@example.com');
  store.setKindAccess('alice@example.com', 'artex', true);
  store.setKindAccess('bob@example.com', 'artex', true);
  const cfg = loadConfig({ SANDBOX_UI: 'true', PUBLIC_URL: 'https://localhost/', RUNNER_URL: 'http://r:1', RUNNER_SECRET: 'runner-secret-0123456789', ENABLED_KINDS: 'dsh,artex' });
  const runner = { diskUsage: async () => [], list: async () => [], info: async () => null, remove: async () => {} };
  const manager = new SandboxManager({ runner, cfg, log: () => {}, volumeKeyOf: (id) => store.volumeKeyOfSandbox(id), ownerOf: (id) => store.ownerOfSandbox(id), sandboxIdsOf: (u) => store.sandboxesOf(u).map((s) => s.id) });
  const backend = { begin: async () => {}, poll: async () => 'running', collect: async () => ({ counts: {} }), stop: async () => {} };
  const scans = new ScanManager({ store, backend, log: () => {}, limits: { perDay: 50, maxSeconds: 3600, pool: 2, queueMax: 10 } });
  const server = createGateway({ cfg, store, manager, scans, log: () => {} });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const jar = { a: `gw_session=${store.createSession(a, 600)}`, b: `gw_session=${store.createSession(b, 600)}` };
  const get = (path, cookie) => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: server.address().port, path, headers: { connection: 'close', ...(cookie ? { cookie } : {}) } }, (res) => {
      let text = '';
      res.on('data', (d) => (text += d));
      res.on('end', () => { let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ } resolve({ status: res.statusCode, json, text }); });
    }).on('error', reject);
  });
  let t = 1_000;
  const scan = (uid, domain, status, findings) => {
    const s = store.createScan(uid, { domain, profile: 'web_api', timeoutSeconds: 600 }, (t += 1000));
    store.saveFindings(s.id, findings);
    if (status !== 'queued') store.moveScan(s.id, ['queued'], status, { finishedAt: (t += 1000), ...(status === 'stopped' ? { reason: 'time_limit' } : {}) });
    return s.id;
  };
  return { store, a, b, jar, get, scan, close: () => { server.closeAllConnections(); server.close(); } };
}

test('previousScan: the latest earlier scan of the same domain that finished, for the same account only', async () => {
  const w = await world();
  try {
    const old = w.scan(w.a, 'a.example.org', 'done', []);
    const failed = w.scan(w.a, 'a.example.org', 'failed', []);
    const stopped = w.scan(w.a, 'a.example.org', 'stopped', []);
    const other = w.scan(w.a, 'other.example.org', 'done', []);
    const theirs = w.scan(w.b, 'a.example.org', 'done', []);
    const now = w.scan(w.a, 'a.example.org', 'done', []);
    const later = w.scan(w.a, 'a.example.org', 'done', []);
    assert.equal(w.store.previousScan(w.a, w.store.scanOf(w.a, now)).id, old, 'not failed, not stopped, not another domain, not another account, not a later one');
    assert.equal(w.store.previousScan(w.a, w.store.scanOf(w.a, old)), null);
    assert.equal(w.store.previousScan(w.a, w.store.scanOf(w.a, later)).id, now);
    assert.ok(failed && stopped && other && theirs);
  } finally { w.close(); }
});

test('the findings route: states on each finding, counts, not-seen list; nothing for a first scan, a failed scan or a foreign id', async () => {
  const w = await world();
  try {
    const first = w.scan(w.a, 'a.example.org', 'done', [F('A'), F('B')]);
    const r1 = await w.get(`/gw/api/scans/${first}/findings`, w.jar.a);
    assert.equal(r1.status, 200);
    assert.equal(r1.json.compare, null, 'nothing to compare with');
    assert.ok(r1.json.findings.every((f) => !('change' in f)));
    const second = w.scan(w.a, 'a.example.org', 'done', [F('B'), F('C')]);
    const r2 = await w.get(`/gw/api/scans/${second}/findings`, w.jar.a);
    assert.deepEqual(r2.json.findings.map((f) => [f.name, f.change]), [['B', 'still'], ['C', 'new']]);
    assert.deepEqual(r2.json.compare, { previousId: first, previousAt: r2.json.compare.previousAt, partial: false, counts: { new: 1, still: 1, gone: 1 }, gone: [{ severity: 'high', name: 'A', vulnclass: 'info_disclosure' }] });
    assert.ok(Number.isFinite(r2.json.compare.previousAt));
    const partial = w.scan(w.a, 'a.example.org', 'stopped', [F('B')]);
    assert.equal((await w.get(`/gw/api/scans/${partial}/findings`, w.jar.a)).json.compare.partial, true, 'a scan that stopped early says so');
    const failed = w.scan(w.a, 'a.example.org', 'failed', []);
    assert.equal((await w.get(`/gw/api/scans/${failed}/findings`, w.jar.a)).json.compare, null, 'a failed scan is not compared');
    assert.equal((await w.get(`/gw/api/scans/${second}/findings`, w.jar.b)).status, 404, "another account's scan");
    const theirs = w.scan(w.b, 'a.example.org', 'done', [F('Z')]);
    const mine = w.scan(w.a, 'a.example.org', 'done', [F('Z')]);
    const r3 = await w.get(`/gw/api/scans/${mine}/findings`, w.jar.a);
    assert.notEqual(r3.json.compare.previousId, theirs, 'never against another account');
  } finally { w.close(); }
});
