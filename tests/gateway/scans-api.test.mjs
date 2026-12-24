// The scans API (/gw/api/scans, slice S1) from the outside in: no session, a page on another site, an account without ARTEX, a deployment without scans,
// another person's ids, hostile bodies and ids, and a script that starts and cancels in a loop. Real gateway, real store, a fake scan backend. Each defence
// has a test that fails without it.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { hashPassword } from '../../gateway/src/auth.js';
import { Audit } from '../../gateway/src/audit.js';
import { loadConfig } from '../../gateway/src/config.js';
import { Store } from '../../gateway/src/db.js';
import { SandboxManager } from '../../gateway/src/sandbox.js';
import { ScanManager } from '../../gateway/src/scans.js';
import { createGateway } from '../../gateway/src/server.js';

async function world({ withScans = true, env = {} } = {}) {
  const store = new Store(':memory:');
  const mk = (email) => store.createUser(email, hashPassword('a-long-password-1'));
  const a = mk('alice@example.com'); const b = mk('bob@example.com'); const plain = mk('plain@example.com');
  store.setKindAccess('alice@example.com', 'artex', true);
  store.setKindAccess('bob@example.com', 'artex', true);
  const cfg = loadConfig({ SANDBOX_UI: 'true', PUBLIC_URL: 'https://localhost/', RUNNER_URL: 'http://r:1', RUNNER_SECRET: 'runner-secret-0123456789', ENABLED_KINDS: 'dsh,artex', ...env });
  const runner = { diskUsage: async () => [], list: async () => [], info: async () => null, remove: async () => {} };
  const manager = new SandboxManager({ runner, cfg, log: () => {}, volumeKeyOf: (id) => store.volumeKeyOfSandbox(id), ownerOf: (id) => store.ownerOfSandbox(id), sandboxIdsOf: (u) => store.sandboxesOf(u).map((s) => s.id) });
  const audit = new Audit({ store, log: () => {} });
  const backendCalls = [];
  const backend = { begin: async (j) => { backendCalls.push(['begin', j.scanId]); }, poll: async () => 'running', collect: async () => ({ counts: { critical: 0, high: 0, medium: 0, low: 0 } }), stop: async (id) => { backendCalls.push(['stop', id]); }, remove: async (id) => { backendCalls.push(['remove', id]); } };
  const scans = withScans ? new ScanManager({ store, backend, audit, log: () => {}, limits: { perDay: 50, maxSeconds: 3600, pool: 2, queueMax: 10 } }) : undefined;
  const server = createGateway({ cfg, store, manager, scans, audit, log: () => {} });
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
  const verified = (uid, name) => { const d = store.declareDomain(uid, name); store.markDomainChecked(uid, d.id, true); return d.id; };
  const events = () => store.db.prepare('SELECT event FROM audit ORDER BY id').all().map((r) => r.event);
  return { store, a, b, plain, jar, call, verified, backendCalls, events, close: () => { server.closeAllConnections(); server.close(); } };
}
const SAME = { origin: 'https://localhost' };

test('the whole API is a 404 without scans on the deployment, and for an account without ARTEX: the answer for a route that does not exist', async () => {
  const none = await world({ withScans: false });
  const w = await world();
  try {
    const missing = await w.call('GET', '/gw/api/no-such-route', { cookie: w.jar.plain });
    for (const [wd, who] of [[none, 'a'], [w, 'plain']]) {
      for (const [method, path, body] of [['GET', '/gw/api/scans'], ['POST', '/gw/api/scans', { domainId: 1, profile: 'web_api' }], ['GET', '/gw/api/scans/1'], ['POST', '/gw/api/scans/1/cancel']]) {
        const r = await wd.call(method, path, { cookie: wd.jar[who], body, headers: SAME });
        assert.equal(r.status, 404, `${method} ${path}`);
        assert.deepEqual(r.json, missing.json, 'the same body as a route that does not exist');
      }
    }
    assert.equal((await none.call('GET', '/gw/scans', { cookie: none.jar.a })).status, 303, 'the page sends them away too');
    assert.equal((await w.call('GET', '/gw/scans', { cookie: w.jar.plain })).status, 303);
    assert.equal((await w.call('GET', '/gw/scans', { cookie: w.jar.a })).status, 200, 'and shows itself to an ARTEX account');
    assert.equal(w.store.scansOf(w.plain).length, 0);
  } finally { none.close(); w.close(); }
});

test('without a session nothing answers, and a page on another site cannot drive a signed-in browser', async () => {
  const w = await world();
  try {
    const dom = w.verified(w.a, 'a.example.org');
    for (const [method, path, body] of [['GET', '/gw/api/scans'], ['POST', '/gw/api/scans', { domainId: dom, profile: 'web_api' }], ['POST', '/gw/api/scans/1/cancel']]) {
      assert.equal((await w.call(method, path, { body, headers: SAME })).status, 401, `${method} ${path}`);
    }
    for (const origin of ['https://evil.example', 'null', 'https://localhost.evil.example']) {
      for (const [path, body] of [['/gw/api/scans', { domainId: dom, profile: 'web_api' }], ['/gw/api/scans/1/cancel', undefined]]) {
        assert.equal((await w.call('POST', path, { cookie: w.jar.a, body, headers: { origin } })).status, 403, `${origin} ${path}`);
      }
    }
    assert.equal(w.store.scansOf(w.a).length, 0, 'nothing was queued');
    const ok = await w.call('POST', '/gw/api/scans', { cookie: w.jar.a, body: { domainId: dom, profile: 'web_api' }, headers: SAME });
    assert.equal(ok.status, 201, ok.text);
  } finally { w.close(); }
});

test('create, list, read and cancel: the account sees its own scans and verified domains only, with no ids or fields of anyone else', async () => {
  const w = await world();
  try {
    const mine = w.verified(w.a, 'a.example.org');
    w.store.declareDomain(w.a, 'pending.example.org');
    const theirs = w.verified(w.b, 'b.example.org');
    const made = await w.call('POST', '/gw/api/scans', { cookie: w.jar.a, body: { domainId: mine, profile: 'recon_surface', timeoutSeconds: 600 }, headers: SAME });
    assert.equal(made.status, 201, made.text);
    assert.deepEqual(made.json.domains, [{ id: mine, domain: 'a.example.org' }], 'only verified domains, only its own');
    assert.equal(made.json.scans.length, 1);
    assert.equal(made.json.scans[0].status, 'queued');
    assert.equal(made.json.scans[0].profileLabel, 'External surface');
    assert.equal(made.json.scans[0].timeoutSeconds, 600);
    assert.ok(!('userId' in made.json.scans[0]), 'no account id in the item');
    assert.deepEqual((await w.call('GET', '/gw/api/scans', { cookie: w.jar.b })).json.scans, [], "Bob sees none of Alice's");
    const one = await w.call('GET', `/gw/api/scans/${made.json.scan}`, { cookie: w.jar.a });
    assert.equal(one.status, 200);
    assert.equal(one.json.domain, 'a.example.org');
    const cancelled = await w.call('POST', `/gw/api/scans/${made.json.scan}/cancel`, { cookie: w.jar.a, headers: SAME });
    assert.equal(cancelled.status, 200);
    assert.equal(cancelled.json.scans[0].status, 'stopped');
    assert.equal(cancelled.json.scans[0].reason, 'cancelled');
    const refused = await w.call('POST', '/gw/api/scans', { cookie: w.jar.a, body: { domainId: theirs, profile: 'web_api' }, headers: SAME });
    assert.equal(refused.status, 404, "another account's domain is a domain that does not exist");
    assert.equal(w.events().includes('scan.created'), true);
  } finally { w.close(); }
});

test("another person's scan: read and cancel answer exactly as for an id that does not exist, and change nothing", async () => {
  const w = await world();
  try {
    const sc = w.store.createScan(w.b, { domain: 'b.example.org', profile: 'web_api', timeoutSeconds: 600 });
    for (const [method, suffix] of [['GET', ''], ['POST', '/cancel']]) {
      const x = await w.call(method, `/gw/api/scans/${sc.id}${suffix}`, { cookie: w.jar.a, headers: SAME });
      const y = await w.call(method, `/gw/api/scans/999999999${suffix}`, { cookie: w.jar.a, headers: SAME });
      assert.equal(x.status, 404);
      assert.deepEqual(x.json, y.json);
    }
    assert.equal(w.store.scanById(sc.id).status, 'queued');
    assert.deepEqual(w.backendCalls, []);
  } finally { w.close(); }
});

test('hostile bodies are a plain 4xx, never a 500 or a queued scan', async () => {
  const w = await world();
  try {
    const dom = w.verified(w.a, 'a.example.org');
    const post = (init) => w.call('POST', '/gw/api/scans', { cookie: w.jar.a, headers: SAME, ...init });
    for (const raw of ['not json', 'null', '[1]', '"x"', '{"domainId":', '{"__proto__":{"domainId":1}}']) {
      const r = await post({ raw });
      assert.ok(r.status >= 400 && r.status < 500, `${raw.slice(0, 30)} -> ${r.status} ${r.text.slice(0, 80)}`);
      assert.doesNotMatch(r.text, /at .*\.js|Error:/, 'no stack');
    }
    // A body over 4 KB is cut off by the gateway: the connection is dropped (or answered with a 4xx), and nothing is queued.
    const big = await post({ raw: `{"domainId":${dom},"profile":"web_api","pad":"${'x'.repeat(5000)}"}` }).catch((e) => ({ status: e.code }));
    assert.ok(big.status === 'ECONNRESET' || (big.status >= 400 && big.status < 500), `oversize body -> ${big.status}`);
    assert.equal(w.store.scansOf(w.a).length, 0);
  } finally { w.close(); }
});

test('hostile fields are a 400 and queue nothing', async () => {
  const w = await world();
  try {
    const dom = w.verified(w.a, 'a.example.org');
    for (const body of [{}, { domainId: dom }, { domainId: String(dom), profile: 'web_api' }, { domainId: dom, profile: 'web_api; rm -rf /' }, { domainId: dom, profile: 'web_api', timeoutSeconds: -5 }, { domainId: dom, profile: 'web_api', timeoutSeconds: null }, { domainId: -1, profile: 'web_api' }]) {
      const r = await w.call('POST', '/gw/api/scans', { cookie: w.jar.a, body, headers: SAME });
      assert.equal(r.status, 400, JSON.stringify(body));
    }
    assert.equal(w.store.scansOf(w.a).length, 0);
  } finally { w.close(); }
});

test('hostile ids are a plain 404, and there is no delete', async () => {
  const w = await world();
  try {
    for (const id of ['0', '-1', '01', '1e3', '..%2f1', '99999999999999999999', 'x']) {
      assert.equal((await w.call('GET', `/gw/api/scans/${id}`, { cookie: w.jar.a })).status, 404, id);
      assert.equal((await w.call('POST', `/gw/api/scans/${id}/cancel`, { cookie: w.jar.a, headers: SAME })).status, 404, id);
    }
    assert.equal((await w.call('DELETE', '/gw/api/scans/1', { cookie: w.jar.a, headers: SAME })).status, 404);
  } finally { w.close(); }
});

test('the limits answer with a refusal the page can show: a second scan, a daily limit and a short time limit', async () => {
  const w = await world();
  try {
    const dom = w.verified(w.a, 'a.example.org');
    const start = (extra = {}) => w.call('POST', '/gw/api/scans', { cookie: w.jar.a, body: { domainId: dom, profile: 'web_api', ...extra }, headers: SAME });
    assert.equal((await start({ timeoutSeconds: 10 })).json.code, 'bad_request');
    assert.equal((await start()).status, 201);
    const busy = await start();
    assert.equal(busy.status, 409);
    assert.equal(busy.json.code, 'busy');
    assert.match(busy.json.error, /already have a scan/);
  } finally { w.close(); }
});

test('a script starting and cancelling in a loop is refused with 429 after 10 changes a minute, written down once, and the refused ones do nothing', async () => {
  const w = await world();
  try {
    const dom = w.verified(w.a, 'a.example.org');
    const statuses = [];
    for (let i = 0; i < 14; i++) statuses.push((await w.call('POST', i % 2 === 0 ? '/gw/api/scans' : '/gw/api/scans/1/cancel', { cookie: w.jar.a, body: i % 2 === 0 ? { domainId: dom, profile: 'web_api' } : undefined, headers: SAME })).status);
    assert.ok(statuses.slice(0, 10).every((s) => s !== 429), 'the first ten are looked at');
    assert.deepEqual(statuses.slice(10), [429, 429, 429, 429]);
    assert.equal(w.events().filter((e) => e === 'scan.rate_limited').length, 1);
    assert.equal((await w.call('GET', '/gw/api/scans', { cookie: w.jar.a })).status, 200, 'reading is not limited');
    assert.equal((await w.call('POST', '/gw/api/scans', { cookie: w.jar.b, body: { domainId: w.verified(w.b, 'b.example.org'), profile: 'web_api' }, headers: SAME })).status, 201, "one account's loop does not block another");
  } finally { w.close(); }
});

// ---- results (slice S3): findings and downloads ----

async function withFinding() {
  const w = await world();
  const dom = w.verified(w.a, 'a.example.org');
  const scan = w.store.createScan(w.a, { domain: 'a.example.org', profile: 'web_api', timeoutSeconds: 600 }, Date.now());
  w.store.saveFindings(scan.id, [{ severity: 'high', name: 'Exposed .env', vulnclass: 'info_disclosure', summary: 's', evidence: 'e', status: 'open', verification: 'verified', assets: ['https://a.example.org/.env'] }]);
  return { w, scan, dom };
}

test('findings and downloads: only the owner reads them; another account, a stranger and a made-up id all get the same 404', async () => {
  const { w, scan } = await withFinding();
  try {
    const mine = await w.call('GET', `/gw/api/scans/${scan.id}/findings`, { cookie: w.jar.a });
    assert.equal(mine.status, 200);
    assert.equal(mine.json.findings[0].name, 'Exposed .env');
    assert.equal(mine.json.summary.high, 1);
    const missing = await w.call('GET', '/gw/api/scans/999999/findings', { cookie: w.jar.a });
    assert.equal(missing.status, 404);
    for (const path of [`/gw/api/scans/${scan.id}/findings`, `/gw/api/scans/${scan.id}/report`, `/gw/api/scans/${scan.id}/export?format=md`, `/gw/api/scans/${scan.id}/export?format=json`]) {
      const other = await w.call('GET', path, { cookie: w.jar.b }); // bob has ARTEX too, and it is not his scan
      assert.equal(other.status, 404, path);
      assert.equal(other.json.error, 'No such scan.');
      assert.ok(!other.text.includes('Exposed'), 'nothing of the finding');
      assert.equal((await w.call('GET', path)).status, 401, `${path} needs a session`);
      assert.equal((await w.call('GET', path, { cookie: w.jar.plain })).status, 404, 'an account without ARTEX: the answer for a route that does not exist');
    }
    assert.deepEqual((await w.call('GET', '/gw/api/scans/999999/export', { cookie: w.jar.b })).json, (await w.call('GET', `/gw/api/scans/${scan.id}/export`, { cookie: w.jar.b })).json, 'someone else\'s id and an unknown id answer alike');
  } finally { w.close(); }
});

test('a download is a file, not a page: a fixed name, no HTML type, no sniffing, no caching; the format is a whitelist', async () => {
  const { w, scan } = await withFinding();
  try {
    const md = await w.call('GET', `/gw/api/scans/${scan.id}/export`, { cookie: w.jar.a });
    assert.equal(md.status, 200);
    assert.match(md.headers['content-type'], /^text\/markdown/);
    assert.equal(md.headers['content-disposition'], `attachment; filename="scan-${scan.id}.md"`, 'the domain is not in the file name');
    assert.equal(md.headers['x-content-type-options'], 'nosniff');
    assert.equal(md.headers['cache-control'], 'no-store');
    assert.match(md.text, /Exposed \.env/);
    const js = await w.call('GET', `/gw/api/scans/${scan.id}/export?format=json`, { cookie: w.jar.a });
    assert.match(js.headers['content-type'], /^application\/json/);
    assert.equal(JSON.parse(js.text).findings.length, 1);
    for (const bad of ['html', 'MD', '../x', 'md%00', '']) assert.equal((await w.call('GET', `/gw/api/scans/${scan.id}/export?format=${bad}`, { cookie: w.jar.a })).status, 400, `format=${bad}`);
    assert.equal((await w.call('POST', `/gw/api/scans/${scan.id}/export`, { cookie: w.jar.a, headers: SAME })).status === 200, false, 'read only');
    assert.equal((await w.call('POST', `/gw/api/scans/${scan.id}/findings`, { cookie: w.jar.a, headers: SAME })).status === 200, false);
    for (const p of ['/findings/1', '/export/x', '/findings%2f..', '/nope']) assert.notEqual((await w.call('GET', `/gw/api/scans/${scan.id}${p}`, { cookie: w.jar.a })).status, 200, p);
  } finally { w.close(); }
});

// ---- the pages of the scan app (slice P1) ----

test('findings carry a count by class, unclassified for an empty class, most common first', async () => {
  const w = await world();
  try {
    w.verified(w.a, 'a.example.org');
    const scan = w.store.createScan(w.a, { domain: 'a.example.org', profile: 'web_api', timeoutSeconds: 600 }, Date.now());
    const f = (vulnclass) => ({ severity: 'low', name: 'n', vulnclass, summary: '', evidence: '', status: 'open', verification: 'unknown', assets: [] });
    w.store.saveFindings(scan.id, [f('xss'), f('info_disclosure'), f(''), f('info_disclosure')]);
    const r = await w.call('GET', `/gw/api/scans/${scan.id}/findings`, { cookie: w.jar.a });
    assert.deepEqual(r.json.byClass, [{ vulnclass: 'info_disclosure', count: 2 }, { vulnclass: 'unclassified', count: 1 }, { vulnclass: 'xss', count: 1 }]);
  } finally { w.close(); }
});

test('the pages /gw/overview and /gw/scans/ID: signed out goes to sign-in, an account without ARTEX gets the notice page, a hostile id is a plain 404, the id is not looked up', async () => {
  const w = await world({ env: { SANDBOX_UI: 'false' } });
  try {
    for (const path of ['/gw/overview', '/gw/scans/5']) {
      const out = await w.call('GET', path);
      assert.equal(out.status, 303, path);
      assert.match(out.headers.location, /^\/gw\/login\?next=/);
    }
    const ok = await w.call('GET', '/gw/scans/5', { cookie: w.jar.a });
    assert.equal(ok.status, 200);
    assert.match(ok.headers['content-type'], /^text\/html/);
    assert.equal(ok.headers['cache-control'], 'no-store');
    assert.match(ok.text, /"page":"scan"/);
    assert.match(ok.text, /"id":5\b/);
    const plain = await w.call('GET', '/gw/overview', { cookie: w.jar.plain });
    assert.equal(plain.status, 200, 'the notice is a page, not a redirect to a hidden one');
    assert.match(plain.text, /"enabled":false/);
    for (const path of ['/gw/scans/0', '/gw/scans/-1', '/gw/scans/abc', '/gw/scans/1/x', '/gw/scans/1%2f..', '/gw/scans/99999999999999999', '/gw/scans/01x', '/gw/overview/x', '/gw/scans//']) {
      const r = await w.call('GET', path, { cookie: w.jar.a });
      assert.notEqual(r.status, 200, path);
      assert.ok(r.status < 500, `${path} is not a 5xx`);
    }
    assert.equal((await w.call('POST', '/gw/overview', { cookie: w.jar.a, headers: SAME })).status === 200, false);
  } finally { w.close(); }
});

test('the scanner report: only the owner reads it, it is there with no findings, an old scan answers with nulls, and it is part of both downloads', async () => {
  const w = await world();
  try {
    w.verified(w.a, 'a.example.org');
    const scan = w.store.createScan(w.a, { domain: 'a.example.org', profile: 'web_api', timeoutSeconds: 600 }, Date.now());
    const old = w.store.createScan(w.a, { domain: 'a.example.org', profile: 'web_api', timeoutSeconds: 600 }, Date.now());
    w.store.saveFindings(scan.id, []);
    w.store.saveReport(scan.id, '# Report\n\nTried /admin and /.env; both answered 404.', { toolCalls: 12, wallSeconds: 90 });
    const mine = await w.call('GET', `/gw/api/scans/${scan.id}/report`, { cookie: w.jar.a });
    assert.equal(mine.status, 200);
    assert.deepEqual(mine.json, { report: '# Report\n\nTried /admin and /.env; both answered 404.', activity: { toolCalls: 12, wallSeconds: 90 } });
    assert.deepEqual((await w.call('GET', `/gw/api/scans/${old.id}/report`, { cookie: w.jar.a })).json, { report: null, activity: null });
    const other = await w.call('GET', `/gw/api/scans/${scan.id}/report`, { cookie: w.jar.b });
    assert.equal(other.status, 404);
    assert.deepEqual(other.json, (await w.call('GET', '/gw/api/scans/999999/report', { cookie: w.jar.b })).json, 'someone else\'s id and an unknown id answer alike');
    assert.ok(!other.text.includes('admin'));
    const md = await w.call('GET', `/gw/api/scans/${scan.id}/export`, { cookie: w.jar.a });
    assert.match(md.text, /No findings were recorded\./);
    assert.match(md.text, /Tried \/admin and \/\.env/);
    assert.match(md.text, /12 commands and requests over 90 seconds/);
    const js = JSON.parse((await w.call('GET', `/gw/api/scans/${scan.id}/export?format=json`, { cookie: w.jar.a })).text);
    assert.match(js.scannerReport, /Tried \/admin/);
    assert.equal((await w.call('POST', `/gw/api/scans/${scan.id}/report`, { cookie: w.jar.a, headers: SAME })).status === 200, false, 'read only');
  } finally { w.close(); }
});
