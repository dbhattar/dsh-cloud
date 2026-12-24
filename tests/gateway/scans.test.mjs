// Managed scans (docs/design-scan-service.md, slice S1): the job manager over a fake backend. No Docker, no gateway: the store, the state machine, the
// limits and the task the backend is given. Each defence has a test that fails without it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { hashPassword } from '../../gateway/src/auth.js';
import { Audit } from '../../gateway/src/audit.js';
import { Store } from '../../gateway/src/db.js';
import { SCAN_PROFILES, ScanManager, TASK_SETTINGS, buildTask } from '../../gateway/src/scans.js';

/** A backend that does what the test tells it to. `calls` records every call in order. */
function fakeBackend() {
  const b = {
    calls: [], state: new Map(), beginGate: null, beginError: null, collectError: null, report: undefined, activity: undefined, counts: { critical: 0, high: 1, medium: 2, low: 0 }, findings: [], pollError: null,
    async begin(job) {
      b.calls.push(['begin', job.scanId]);
      b.lastJob = job;
      if (b.beginGate) await b.beginGate;
      if (b.beginError) throw new Error(b.beginError);
      b.state.set(job.scanId, 'running');
    },
    async poll(id) { b.calls.push(['poll', id]); if (b.pollError) throw new Error(b.pollError); return b.state.get(id) ?? 'unknown'; },
    async collect(id) { b.calls.push(['collect', id]); if (b.collectError) throw new Error(b.collectError); return { counts: b.counts, findings: b.findings, report: b.report, activity: b.activity }; },
    async stop(id) { b.calls.push(['stop', id]); },
    async remove(id) { b.calls.push(['remove', id]); b.state.delete(id); },
  };
  return b;
}

function world(limits = {}) {
  const store = new Store(':memory:');
  const users = [1, 2, 3].map((n) => ({ id: store.createUser(`u${n}@example.com`, hashPassword('a-long-password-1')), email: `u${n}@example.com` }));
  const clock = { t: 1_800_000_000_000 };
  const backend = fakeBackend();
  const logs = [];
  const audit = new Audit({ store, log: () => {}, now: () => clock.t });
  const scans = new ScanManager({ store, backend, audit, log: (m) => logs.push(m), limits: { perDay: 3, maxSeconds: 3600, pool: 2, queueMax: 10, ...limits }, now: () => clock.t });
  const verified = (user, name) => {
    const d = store.declareDomain(user.id, name);
    store.markDomainChecked(user.id, d.id, true);
    return d.id;
  };
  const events = () => store.db.prepare('SELECT event, user_id, detail FROM audit ORDER BY id').all().map((r) => ({ event: r.event, userId: r.user_id, ...JSON.parse(r.detail ?? '{}') }));
  return { store, users, clock, backend, scans, verified, events, logs };
}
const settle = () => new Promise((r) => setImmediate(r));
const status = (w, id) => w.store.scanById(id).status;

test('buildTask: the goal names the target, turbo and target_gate are always sent, and only the host, a fixed profile and a number go in', () => {
  const t = buildTask('app.example.org', 'web_api', 900);
  assert.match(t.goal, /https:\/\/app\.example\.org/, 'ARTEX refuses a goal with no target');
  assert.equal(t.turbo, TASK_SETTINGS.turbo);
  assert.equal(typeof t.turbo, 'boolean', 'explicit: an omitted turbo means ON in ARTEX');
  assert.equal(typeof t.target_gate, 'boolean');
  assert.equal(t.timeout_seconds, 900);
  assert.equal(t.coverage_profile, 'web_api');
  assert.equal(t.task_mode, 'coverage');
  assert.throws(() => buildTask('app.example.org', 'rm -rf', 900), /unknown scan profile/);
  assert.deepEqual(Object.keys(SCAN_PROFILES), ['web_api', 'recon_surface'], 'auth_access waits for credentials');
});

test('a scan goes queued, starting, running, collecting, done; the backend gets the task, counts are stored and the instance is removed', async () => {
  const w = world();
  const [u] = w.users;
  const scan = w.scans.submit(u, { domainId: w.verified(u, 'app.example.org'), profile: 'web_api', timeoutSeconds: 600 });
  assert.equal(scan.status, 'queued');
  await w.scans.tick();
  await settle();
  assert.equal(status(w, scan.id), 'running');
  assert.equal(w.backend.lastJob.host, 'app.example.org');
  assert.equal(w.backend.lastJob.task.timeout_seconds, 600);
  assert.equal(w.store.scanById(scan.id).startedAt, w.clock.t);
  await w.scans.tick();
  assert.equal(status(w, scan.id), 'running', 'still running while the backend says so');
  w.backend.state.set(scan.id, 'finished');
  await w.scans.tick(); // sees it finished, collects, removes
  const done = w.store.scanById(scan.id);
  assert.equal(done.status, 'done');
  assert.equal(done.reason, null);
  assert.deepEqual(done.counts, { critical: 0, high: 1, medium: 2, low: 0 });
  assert.ok(done.finishedAt);
  assert.deepEqual(w.backend.calls.filter(([c]) => c === 'collect' || c === 'remove'), [['collect', scan.id], ['remove', scan.id]], 'collected, then removed');
  assert.deepEqual(w.events().map((e) => e.event), ['scan.created', 'scan.started', 'scan.finished']);
});

test('limits: one active scan per account, a daily count, a full queue, and a refusal is written to the audit trail once', async () => {
  const w = world({ perDay: 2, queueMax: 2 });
  const [a, b, c] = w.users;
  const da = w.verified(a, 'a.example.org');
  const first = w.scans.submit(a, { domainId: da, profile: 'web_api' });
  for (let i = 0; i < 3; i++) assert.throws(() => w.scans.submit(a, { domainId: da, profile: 'web_api' }), { code: 'busy' });
  assert.equal(w.events().filter((e) => e.event === 'scan.refused').length, 1, 'once, not once per attempt');
  await w.scans.cancel(a, first.id);
  w.scans.submit(a, { domainId: da, profile: 'web_api' });
  await w.scans.cancel(a, 2);
  assert.throws(() => w.scans.submit(a, { domainId: da, profile: 'web_api' }), { code: 'daily_limit' }, 'the third in 24 hours');
  w.clock.t += 86_400_000 + 1;
  assert.doesNotThrow(() => w.scans.submit(a, { domainId: da, profile: 'web_api' }), 'the day has passed');
  w.scans.submit(b, { domainId: w.verified(b, 'b.example.org'), profile: 'web_api' });
  assert.throws(() => w.scans.submit(c, { domainId: w.verified(c, 'c.example.org'), profile: 'web_api' }), { code: 'queue_full' });
  assert.equal(w.store.scansIn(['queued']).length, 2, 'the refused one created nothing');
});

test('the pool: no more scans start than SCAN_POOL, and the next one starts when a place frees, oldest first', async () => {
  const w = world({ pool: 2 });
  const made = w.users.map((u, i) => w.scans.submit(u, { domainId: w.verified(u, `h${i}.example.org`), profile: 'web_api' }));
  await w.scans.tick();
  await settle();
  assert.deepEqual(made.map((m) => status(w, m.id)), ['running', 'running', 'queued']);
  w.backend.state.set(made[0].id, 'finished');
  await w.scans.tick(); // done, and the place is used in the same pass
  await settle();
  assert.equal(status(w, made[0].id), 'done');
  assert.equal(status(w, made[2].id), 'running');
});

test('the time limit stops a running scan, asks the backend to stop, keeps what was found and marks it stopped', async () => {
  const w = world();
  const [u] = w.users;
  const scan = w.scans.submit(u, { domainId: w.verified(u, 'app.example.org'), profile: 'web_api', timeoutSeconds: 300 });
  await w.scans.tick(); await settle();
  w.clock.t += 299_000;
  await w.scans.tick();
  assert.equal(status(w, scan.id), 'running');
  w.clock.t += 2_000;
  await w.scans.tick();
  assert.ok(w.backend.calls.some(([c, id]) => c === 'stop' && id === scan.id));
  const end = w.store.scanById(scan.id);
  assert.equal(end.status, 'stopped');
  assert.equal(end.reason, 'time_limit');
  assert.deepEqual(end.counts, { critical: 0, high: 1, medium: 2, low: 0 }, 'partial findings kept');
});

test('cancel: a queued scan just stops; a running one is told to stop, collected and removed; another account cannot cancel it; a finished one is left alone', async () => {
  const w = world({ pool: 1 });
  const [a, b] = w.users;
  const running = w.scans.submit(a, { domainId: w.verified(a, 'a.example.org'), profile: 'web_api' });
  const queued = w.scans.submit(b, { domainId: w.verified(b, 'b.example.org'), profile: 'web_api' });
  await w.scans.tick(); await settle();
  await assert.rejects(w.scans.cancel(b, running.id), { code: 'not_found' }, "someone else's scan is a scan that does not exist");
  assert.equal(status(w, running.id), 'running');
  const q = await w.scans.cancel(b, queued.id);
  assert.equal(q.status, 'stopped');
  assert.equal(q.reason, 'cancelled');
  assert.equal(w.backend.calls.some(([c, id]) => id === queued.id), false, 'the backend never heard of a queued scan');
  await w.scans.cancel(a, running.id);
  await w.scans.tick();
  const end = w.store.scanById(running.id);
  assert.equal(end.status, 'stopped');
  assert.equal(end.reason, 'cancelled');
  assert.ok(w.backend.calls.some(([c, id]) => c === 'stop' && id === running.id));
  assert.ok(w.backend.calls.some(([c, id]) => c === 'remove' && id === running.id), 'the instance is removed');
  assert.equal((await w.scans.cancel(a, running.id)).status, 'stopped', 'cancelling a finished scan changes nothing');
  assert.equal(w.events().filter((e) => e.event === 'scan.cancelled').length, 2);
});

test('failures: a begin that throws, a backend that lost the instance, a backend that reports failure and a collect that throws all end in failed with a reason and no instance left', async () => {
  const w = world({ pool: 4 });
  const mk = (i) => { const u = w.users[i]; return w.scans.submit(u, { domainId: w.verified(u, `f${i}.example.org`), profile: 'web_api' }); };
  w.backend.beginError = 'no capacity';
  const s1 = mk(0);
  await w.scans.tick(); await settle();
  assert.equal(w.store.scanById(s1.id).status, 'failed');
  assert.equal(w.store.scanById(s1.id).reason, 'start_failed');
  assert.ok(w.backend.calls.some(([c, id]) => c === 'remove' && id === s1.id), 'a half-made instance is removed');
  assert.doesNotMatch(JSON.stringify(w.events()), /no capacity/, 'the backend message is not written to the audit trail');
  w.backend.beginError = null;
  const s2 = mk(1);
  await w.scans.tick(); await settle();
  w.backend.state.delete(s2.id); // the instance is gone
  await w.scans.tick();
  assert.equal(w.store.scanById(s2.id).reason, 'lost');
  assert.equal(w.store.scanById(s2.id).status, 'failed');
  const s3 = mk(2);
  await w.scans.tick(); await settle();
  w.backend.state.set(s3.id, 'failed');
  await w.scans.tick(); await w.scans.tick();
  assert.equal(w.store.scanById(s3.id).reason, 'backend_failed');
  assert.equal(w.store.scanById(s3.id).status, 'failed');
});

test('a collect that throws does not leave the scan stuck: it ends failed with collect_failed, and the instance is still removed', async () => {
  const w = world();
  const [u] = w.users;
  const scan = w.scans.submit(u, { domainId: w.verified(u, 'app.example.org'), profile: 'web_api' });
  await w.scans.tick(); await settle();
  w.backend.state.set(scan.id, 'finished');
  w.backend.collectError = 'boom';
  await w.scans.tick(); await w.scans.tick();
  const end = w.store.scanById(scan.id);
  assert.equal(end.status, 'failed');
  assert.equal(end.reason, 'collect_failed');
  assert.ok(w.backend.calls.some(([c, id]) => c === 'remove' && id === scan.id));
});

test('a restart: a scan in starting whose begin died is failed as lost; a poll that throws is retried, not failed', async () => {
  const w = world();
  const [a, b] = w.users;
  const stuck = w.scans.submit(a, { domainId: w.verified(a, 'a.example.org'), profile: 'web_api' });
  w.store.moveScan(stuck.id, ['queued'], 'starting'); // as if the gateway died while it started
  const live = w.scans.submit(b, { domainId: w.verified(b, 'b.example.org'), profile: 'web_api' });
  w.store.moveScan(live.id, ['queued'], 'running', { startedAt: w.clock.t });
  w.backend.pollError = 'socket hang up';
  await w.scans.tick();
  assert.equal(w.store.scanById(stuck.id).reason, 'lost');
  assert.equal(status(w, live.id), 'running', 'a flaky poll is not a failure');
});

test('a cancel while the instance is still being made does not bring the scan back to life, and the instance is removed', async () => {
  const w = world();
  const [u] = w.users;
  let release;
  w.backend.beginGate = new Promise((r) => { release = r; });
  const scan = w.scans.submit(u, { domainId: w.verified(u, 'app.example.org'), profile: 'web_api' });
  await w.scans.tick(); await settle();
  assert.equal(status(w, scan.id), 'starting');
  await w.scans.cancel(u, scan.id);
  await w.scans.tick();
  assert.equal(status(w, scan.id), 'collecting', 'not collected while begin is still making the instance');
  release();
  await settle(); await settle();
  assert.notEqual(status(w, scan.id), 'running');
  assert.ok(w.backend.calls.some(([c, id]) => c === 'remove' && id === scan.id));
  await w.scans.tick();
  assert.equal(w.store.scanById(scan.id).status, 'stopped');
});

test('submit: hostile or wrong input is a ScanError, never an exception; only a verified domain of the account can be scanned', () => {
  const w = world();
  const [a, b] = w.users;
  const mine = w.verified(a, 'a.example.org');
  const pending = w.store.declareDomain(a.id, 'p.example.org').id;
  const theirs = w.verified(b, 'b.example.org');
  const bad = (input, code) => assert.throws(() => w.scans.submit(a, input), { code }, JSON.stringify(input));
  bad({ domainId: mine, profile: 'auth_access' }, 'bad_request');
  bad({ domainId: mine, profile: '__proto__' }, 'bad_request');
  bad({ domainId: mine, profile: ['web_api'] }, 'bad_request');
  bad({ domainId: mine, profile: 'web_api', timeoutSeconds: 299 }, 'bad_request');
  bad({ domainId: mine, profile: 'web_api', timeoutSeconds: 3601 }, 'bad_request');
  bad({ domainId: mine, profile: 'web_api', timeoutSeconds: '600' }, 'bad_request');
  bad({ domainId: mine, profile: 'web_api', timeoutSeconds: 600.5 }, 'bad_request');
  bad({ domainId: '1', profile: 'web_api' }, 'bad_request');
  bad({ domainId: 0, profile: 'web_api' }, 'bad_request');
  bad({ domainId: 1e300, profile: 'web_api' }, 'bad_request');
  bad({ domainId: pending, profile: 'web_api' }, 'not_verified');
  bad({ domainId: theirs, profile: 'web_api' }, 'not_found');
  bad({ domainId: 999999, profile: 'web_api' }, 'not_found');
  assert.equal(w.store.scansOf(a.id).length, 0, 'nothing was queued');
});

test('sweep: instances of scans that are over, or that no row knows, are removed and audited; the active scans keep theirs; a backend without sweep is fine', async () => {
  const w = world();
  const [u] = w.users;
  const instances = new Set([1, 2, 3]);
  w.backend.sweep = async (isActive) => { let n = 0; for (const id of [...instances]) if (!isActive(id)) { instances.delete(id); n += 1; } return n; };
  const active = w.scans.submit(u, { domainId: w.verified(u, 'app.example.org'), profile: 'web_api' }); // scan 1, queued: active
  assert.equal(active.id, 1);
  const over = w.store.createScan(u.id, { domain: 'x.example.org', profile: 'web_api', timeoutSeconds: 600 }); // scan 2
  w.store.moveScan(over.id, ['queued'], 'stopped', { reason: 'cancelled', finishedAt: 1 });
  assert.equal(await w.scans.sweep(), 2, 'scan 2 is over and scan 3 has no row');
  assert.deepEqual([...instances], [1]);
  assert.equal(w.events().filter((e) => e.event === 'scan.swept').length, 1);
  assert.equal(await w.scans.sweep(), 0);
  delete w.backend.sweep;
  assert.equal(await w.scans.sweep(), 0, 'no sweep on the backend: nothing to do, no error');
});

test('findings are reduced to plain bounded text before they are stored, and are stored before the instance is removed', async () => {
  const w = world();
  const [u] = w.users;
  w.backend.findings = [
    { name: '<img src=x onerror=alert(1)> Exposed /.env', severity: 'HIGH', vulnclass: 'info_disclosure', summary: 'DB_PASSWORD=hunter2hunter2 was readable', evidence: 'GET /.env\nAuthorization: Bearer abc.def.ghi\n' + 'x'.repeat(50_000), status: 'open', verification_status: 'verified', assets: ['https://app.example.org/.env'] },
    'not an object', null, { severity: 'critical' },
  ];
  const scan = w.scans.submit(u, { domainId: w.verified(u, 'app.example.org'), profile: 'web_api', timeoutSeconds: 600 });
  await w.scans.tick(); await settle();
  w.backend.state.set(scan.id, 'finished');
  w.backend.calls.length = 0;
  await w.scans.tick();
  const stored = w.store.findingsOf(u.id, scan.id);
  assert.equal(stored.length, 1, 'only the entry with a name or summary is kept');
  assert.equal(stored[0].severity, 'high');
  assert.ok(!stored[0].summary.includes('hunter2'), 'the password is masked');
  assert.ok(!stored[0].evidence.includes('abc.def.ghi'), 'the bearer token is masked');
  assert.ok(stored[0].evidence.length <= 8000, 'bounded');
  assert.ok(w.backend.calls.some(([c]) => c === 'remove'));
  assert.equal(w.store.scanById(scan.id).status, 'done');
});

test('a scan that is cancelled keeps the partial findings it had; a collect that throws stores none and ends collect_failed', async () => {
  const w = world();
  const [u] = w.users;
  w.backend.findings = [{ name: 'Found before the stop', severity: 'low' }];
  const scan = w.scans.submit(u, { domainId: w.verified(u, 'app.example.org'), profile: 'web_api', timeoutSeconds: 600 });
  await w.scans.tick(); await settle();
  await w.scans.cancel(u, scan.id);
  await w.scans.tick();
  assert.equal(w.store.scanById(scan.id).status, 'stopped');
  assert.deepEqual(w.store.findingsOf(u.id, scan.id).map((f) => f.name), ['Found before the stop']);
  const w2 = world();
  const [u2] = w2.users;
  w2.backend.collectError = 'boom';
  const s2 = w2.scans.submit(u2, { domainId: w2.verified(u2, 'b.example.org'), profile: 'web_api', timeoutSeconds: 600 });
  await w2.scans.tick(); await settle();
  w2.backend.state.set(s2.id, 'finished');
  await w2.scans.tick();
  assert.equal(w2.store.scanById(s2.id).reason, 'collect_failed');
  assert.deepEqual(w2.store.findingsOf(u2.id, s2.id), []);
});

test('findingsOf answers null for another account\'s scan, the same as for one that does not exist', async () => {
  const w = world();
  const [u, other] = w.users;
  const scan = w.scans.submit(u, { domainId: w.verified(u, 'app.example.org'), profile: 'web_api', timeoutSeconds: 600 });
  assert.deepEqual(w.store.findingsOf(u.id, scan.id), []);
  assert.equal(w.store.findingsOf(other.id, scan.id), null);
  assert.equal(w.store.findingsOf(u.id, 99999), null);
});

// ---- P2b: the budget stop and the finished hook ----

async function runningScan(w, user = w.users[0], opts = {}) {
  const scan = w.scans.submit(user, { domainId: w.verified(user, `d${user.id}${opts.n ?? ''}.example.org`), profile: 'web_api', timeoutSeconds: 3600, ...(opts.body ?? {}) });
  await w.scans.tick(); await settle();
  assert.equal(status(w, scan.id), 'running');
  return scan;
}

test('budget stop: a running scan whose model budget is spent is stopped, its partial findings are kept, and it ends as stopped with the reason budget', async () => {
  const w = world();
  w.backend.usage = async () => ({ used: 3_000_000, budget: 3_000_000, exhausted: true });
  const scan = await runningScan(w);
  await w.scans.tick();
  assert.ok(w.backend.calls.some(([c, id]) => c === 'stop' && id === scan.id), 'the backend is told to stop (ARTEX keeps running after the proxy refuses it)');
  await w.scans.tick();
  const end = w.store.scanById(scan.id);
  assert.deepEqual([end.status, end.reason], ['stopped', 'budget']);
  assert.deepEqual(end.counts, { critical: 0, high: 1, medium: 2, low: 0 }, 'partial findings kept');
  assert.ok(w.backend.calls.some(([c, id]) => c === 'remove' && id === scan.id), 'and the instance is removed');
});

test('budget stop: not spent changes nothing and the share used is remembered; a failing or missing usage call changes nothing', async () => {
  const w = world();
  w.backend.usage = async () => ({ used: 750_000, budget: 3_000_000, exhausted: false });
  const scan = await runningScan(w);
  await w.scans.tick();
  assert.equal(status(w, scan.id), 'running');
  assert.equal(w.scans.budgetUsed(scan.id), 0.25);
  w.backend.usage = async () => { throw new Error('proxy down'); };
  await w.scans.tick();
  assert.equal(status(w, scan.id), 'running', 'a proxy that cannot be asked does not end a scan');
  assert.ok(w.logs.some((l) => /usage failed/.test(l)));
  w.backend.usage = async () => ({ used: 'x', budget: null, exhausted: true });
  await w.scans.tick();
  assert.equal(status(w, scan.id), 'running', 'nonsense numbers are not believed');
  delete w.backend.usage;
  await w.scans.tick();
  assert.equal(status(w, scan.id), 'running', 'a backend without usage is as before');
  w.backend.usage = async () => ({ used: 1, budget: 0, exhausted: false });
  await w.scans.tick();
  assert.equal(w.scans.budgetUsed(scan.id), 0, 'no budget set: nothing used up');
  w.backend.state.set(scan.id, 'finished');
  await w.scans.tick(); await w.scans.tick();
  assert.equal(status(w, scan.id), 'done');
  assert.equal(w.scans.budgetUsed(scan.id), null, 'forgotten once the scan is over');
});

test('onFinished: called once per scan that ends, with the scan as it ended; not for a queued scan that is cancelled; a throwing hook does not touch the scan', async () => {
  const w = world();
  const seen = [];
  w.scans.onFinished = (s) => { seen.push([s.id, s.status, s.reason, s.notify]); throw new Error('mail broke'); };
  const a = await runningScan(w, w.users[0], { n: 'a', body: { notify: true } });
  w.backend.state.set(a.id, 'finished');
  await w.scans.tick(); await w.scans.tick(); await w.scans.tick();
  assert.deepEqual(seen, [[a.id, 'done', null, true]], 'once, though several ticks followed');
  assert.equal(status(w, a.id), 'done');
  assert.ok(w.logs.some((l) => /onFinished failed: mail broke/.test(l)));
  const q = w.scans.submit(w.users[1], { domainId: w.verified(w.users[1], 'q.example.org'), profile: 'web_api' });
  await w.scans.cancel(w.users[1], q.id);
  assert.equal(status(w, q.id), 'stopped');
  assert.equal(seen.length, 1, 'cancelling a scan that never started sends nothing');
  const c = await runningScan(w, w.users[2], { n: 'c' });
  await w.scans.cancel(w.users[2], c.id);
  await w.scans.tick(); await w.scans.tick();
  assert.deepEqual(seen.at(-1).slice(0, 3), [c.id, 'stopped', 'cancelled']);
});

test('the budget follows the depth: quick, standard and deep, and standard for the older request shape; hostile options never change it', async () => {
  const w = world({ perDay: 20, pool: 1 });
  const seen = [];
  for (const [i, body] of [[1, { preset: 'quick' }], [2, { preset: 'standard' }], [3, { preset: 'deep' }], [4, {}]]) {
    const user = w.users[0];
    const b = i === 4 ? { domainId: w.verified(user, `old${i}.example.org`), profile: 'web_api', timeoutSeconds: 600 } : { domainId: w.verified(user, `p${i}.example.org`), ...body };
    const scan = w.scans.submit(user, b);
    await w.scans.tick(); await settle();
    seen.push(w.backend.lastJob.depth);
    w.scans.cancel(user, scan.id);
    await w.scans.tick(); await settle();
  }
  assert.deepEqual(seen, ['quick', 'standard', 'deep', 'standard']);
  const { depthOf } = await import('../../gateway/src/scan-options.js');
  for (const bad of [null, undefined, {}, { preset: 'enormous' }, { preset: '__proto__' }, { preset: 'constructor' }, { preset: ['deep'] }, { preset: { toString: 1 } }, 'deep']) assert.equal(depthOf(bad), 'standard', JSON.stringify(bad));
});

test('how much of its budget a scan had used is kept when it ends, and is null when it was never measured', async () => {
  const w = world();
  w.backend.usage = async () => ({ used: 1_500_000, budget: 3_000_000, exhausted: false });
  const a = await runningScan(w, w.users[0], { n: 'a' });
  await w.scans.tick();
  w.backend.state.set(a.id, 'finished');
  await w.scans.tick(); await w.scans.tick(); await settle();
  assert.equal(w.store.scanById(a.id).status, 'done');
  assert.equal(w.store.scanById(a.id).workUsed, 0.5);
  assert.equal(w.scans.budgetUsed(a.id), null, 'the live figure is gone');
  const w2 = world();
  const b = await runningScan(w2, w2.users[0], { n: 'b' });
  w2.backend.state.set(b.id, 'finished');
  await w2.scans.tick(); await w2.scans.tick(); await settle();
  assert.equal(w2.store.scanById(b.id).workUsed, null, 'no usage call, no figure');
});

test('the report and activity a backend returns are sanitised and kept for the scan, even with no findings; a backend without them leaves nothing; a store failure does not fail the scan', async () => {
  const w = world();
  const [u] = w.users;
  w.backend.counts = { critical: 0, high: 0, medium: 0, low: 0 };
  w.backend.report = '# Report\nDB_PASSWORD=hunter2hunter2\u0000';
  w.backend.activity = { tool_calls: 7, wall_seconds: 60, secret: 'x' };
  const scan = w.scans.submit(u, { domainId: w.verified(u, 'app.example.org'), profile: 'web_api' });
  await w.scans.tick(); await settle();
  w.backend.state.set(scan.id, 'finished');
  await w.scans.tick(); await w.scans.tick();
  assert.equal(w.store.scanById(scan.id).status, 'done');
  assert.deepEqual(w.store.findingsOf(u.id, scan.id), []);
  assert.deepEqual(w.store.reportOf(u.id, scan.id), { report: '# Report\nDB_PASSWORD=[redacted]', activity: { toolCalls: 7, wallSeconds: 60 } });

  w.backend.report = undefined; w.backend.activity = undefined;
  const plain = w.scans.submit(u, { domainId: w.verified(u, 'two.example.org'), profile: 'web_api' });
  await w.scans.tick(); await settle();
  w.backend.state.set(plain.id, 'finished');
  await w.scans.tick(); await w.scans.tick();
  assert.deepEqual(w.store.reportOf(u.id, plain.id), { report: null, activity: null });

  w.backend.report = '# again';
  w.store.saveReport = () => { throw new Error('disk full'); };
  const third = w.scans.submit(u, { domainId: w.verified(u, 'three.example.org'), profile: 'web_api' });
  await w.scans.tick(); await settle();
  w.backend.state.set(third.id, 'finished');
  await w.scans.tick(); await w.scans.tick();
  assert.equal(w.store.scanById(third.id).status, 'done', 'a report that cannot be stored does not fail the scan');
});
