// The ARTEX kind in the gateway (docs/research-artex.md): how the gateway sets up and signs in to an ARTEX sandbox, and what the proxy sends.
// A fake ARTEX web server behaves as the real one did in the spike (status, first-run setup with a token from the log, sign-in); the
// runner and the sandbox's console are in-memory fakes. No Docker.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { loadConfig } from '../../gateway/src/config.js';
import { FIRST_EXTRA_SANDBOX_ID, Store } from '../../gateway/src/db.js';
import { SandboxManager } from '../../gateway/src/sandbox.js';
import { proxyHttp } from '../../gateway/src/proxy.js';
import { KINDS } from '../../common/kinds.js';

const base = { PUBLIC_URL: 'https://localhost/', RUNNER_URL: 'http://sandbox-runner:8090', RUNNER_SECRET: 'runner-secret-0123456789' };
const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJBUlRFWCJ9.c2lnbmF0dXJl';
const SETUP_TOKEN = '61ea763ba0e9ab3bf0ca734bd04cf721';

/** A fake ARTEX panel. `state.password` is set by setup; sign-in checks it. `state.initDelay`: not ready until that many status calls. */
async function fakeArtex(state) {
  const calls = [];
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      const j = body ? JSON.parse(body) : {};
      calls.push({ method: req.method, url: req.url, host: req.headers.host, body: j });
      const send = (code, obj) => res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(obj));
      if (req.url === '/api/auth/status') return send(200, { initialized: Boolean(state.password) });
      if (req.url === '/api/auth/init') {
        if (state.password) return send(403, { error: 'Password is already set' });
        if (j.setup_token !== SETUP_TOKEN) return send(403, { error: 'Invalid setup token' });
        state.password = j.password;
        return send(200, { token: state.badToken ?? JWT });
      }
      if (req.url === '/api/auth/login') {
        if (j.username !== 'ARTEX' || j.password !== state.password) return send(401, { error: `bad credentials for ${j.password}` });
        return send(200, { token: JWT });
      }
      send(404, {});
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return { srv, calls, port: srv.address().port };
}

function fakeRunner(logs) {
  const boxes = new Map();
  return {
    boxes,
    logsNow: logs,
    async info(id) { const b = boxes.get(id); return b ? { running: b.running, startedAt: b.startedAt, llmManaged: true, volumeKey: b.volumeKey, kind: b.kind } : null; },
    async create(id, _t, volumeKey = '', kind = 'dsh') { boxes.set(id, { running: false, startedAt: null, volumeKey, kind }); },
    async start(id) { const b = boxes.get(id); b.running = true; b.startedAt ??= new Date().toISOString(); },
    async stop(id) { boxes.get(id).running = false; },
    async remove(id) { boxes.delete(id); },
    async logs() { return typeof this.logsNow === 'function' ? this.logsNow() : this.logsNow; },
    async activity() { return { cpuNs: 0, memBytes: 0 }; },
    async list() { return []; },
    async diskUsage() { return []; },
  };
}

async function setup({ logs = `ARTEX\n[auth] no admin password is set. Setup token for the /setup page: ${SETUP_TOKEN}\n`, secret } = {}) {
  const state = {};
  const art = await fakeArtex(state);
  const kinds = { ...KINDS, artex: { ...KINDS.artex, port: art.port } };
  const cfg = loadConfig({ ...base, ...(secret ? { RUNNER_SECRET: secret } : {}) });
  const store = new Store(':memory:');
  const uid = store.createUser('one@example.com', 'h');
  const sb = store.createSandbox(uid, { name: 'Tests', kind: 'artex' });
  const runner = fakeRunner(logs);
  const m = new SandboxManager({
    runner, cfg, kinds, log: () => {}, audit: { record() {} },
    volumeKeyOf: (id) => store.volumeKeyOfSandbox(id), kindOf: (id) => store.kindOfSandbox(id) ?? 'dsh',
    ownerOf: (id) => store.ownerOfSandbox(id), sandboxIdsOf: (u) => store.sandboxesOf(u).map((s) => s.id),
  });
  m.name = () => '127.0.0.1';
  return { state, art, m, runner, store, uid, sb, cfg, close: () => art.srv.close() };
}

test('first start: sets up the account with a password only the gateway can compute, signs in, and returns the session the proxy will send', async () => {
  const w = await setup();
  try {
    const s = await w.m.ensure(w.sb.id);
    assert.equal(s.cookie, 'artex_token=1', 'the UI\'s route-guard marker is the only cookie');
    assert.deepEqual(s.headers, { authorization: `Bearer ${JWT}` });
    assert.ok(s.expiresAt > Date.now() + 5 * 24 * 3600 * 1000 && s.expiresAt < Date.now() + 7 * 24 * 3600 * 1000, 'renewed before the 7-day token ends');
    assert.equal(s.port, w.art.port);
    const init = w.art.calls.find((c) => c.url === '/api/auth/init');
    assert.equal(init.body.setup_token, SETUP_TOKEN, 'the token comes from the sandbox\'s console');
    assert.match(init.body.password, /^[0-9a-f]{64}$/);
    assert.equal(w.art.calls[0].url, '/api/auth/status');
    assert.equal(w.runner.boxes.get(w.sb.id).kind, 'artex', 'created as the ARTEX kind');
  } finally { w.close(); }
});

test('the password is stable for a sandbox, different for another sandbox and for another secret, and never reaches an error', async () => {
  const a = await setup();
  const b = await setup();
  const c = await setup({ secret: 'another-runner-secret-0123456789' });
  try {
    await a.m.ensure(a.sb.id); await b.m.ensure(b.sb.id); await c.m.ensure(c.sb.id);
    const pw = (w) => w.art.calls.find((x) => x.url === '/api/auth/init').body.password;
    assert.ok(pw(a).length >= 12 && Buffer.byteLength(pw(a)) <= 72, 'within ARTEX\'s limits (12 characters at least, 72 bytes at most: bcrypt)');
    assert.notEqual(pw(a), pw(b), 'two sandboxes (two volume keys) do not share a password');
    assert.notEqual(pw(a), pw(c), 'a different runner secret gives a different password');
    // a second start of the same sandbox signs in with the same password
    a.m.cache.clear();
    await a.m.ensure(a.sb.id);
    const login = a.art.calls.find((x) => x.url === '/api/auth/login');
    assert.equal(login.body.password, pw(a));
    assert.equal(login.body.username, 'ARTEX');
    assert.equal(a.art.calls.filter((x) => x.url === '/api/auth/init').length, 1, 'set up once');
    // a failed sign-in's message does not carry what the server answered (the fake echoes the password in its error body)
    a.state.password = 'someone-changed-it';
    a.m.cache.clear();
    await assert.rejects(a.m.ensure(a.sb.id), (e) => { assert.match(e.message, /ARTEX sign-in returned 401/); assert.equal(e.message.includes(pw(a)), false); return true; });
  } finally { a.close(); b.close(); c.close(); }
});

test('waits for the setup token to appear in the console, and refuses a refused setup or a malformed session token', async () => {
  let logs = 'starting...\n';
  const w = await setup({ logs: () => logs });
  try {
    const p = w.m.ensure(w.sb.id);
    await new Promise((r) => setTimeout(r, 1300));
    assert.equal(w.art.calls.some((c) => c.url === '/api/auth/init'), false, 'no setup attempt before the token is printed');
    logs += `Setup token for the /setup page: ${SETUP_TOKEN}\n`;
    const s = await p;
    assert.equal(s.headers.authorization, `Bearer ${JWT}`);
  } finally { w.close(); }
  const wrong = await setup({ logs: 'Setup token for the /setup page: 00000000000000000000000000000000\n' });
  try {
    const t = Date.now();
    await assert.rejects(wrong.m.ensure(wrong.sb.id), /ARTEX first-run setup returned 403/);
    assert.ok(Date.now() - t < 3000, 'a refusal ends the start at once, it is not retried until the timeout');
    assert.equal(wrong.art.calls.filter((c) => c.url === '/api/auth/init').length, 1, 'one attempt');
  } finally { wrong.close(); }
  const bad = await setup();
  try {
    bad.state.badToken = 'not-a-jwt';
    await assert.rejects(bad.m.ensure(bad.sb.id), /ARTEX returned no session token/);
  } finally { bad.close(); }
});

test('a sign-in that is about to expire is renewed: the cached session is dropped when its time is up', async () => {
  const w = await setup();
  try {
    const first = await w.m.ensure(w.sb.id);
    assert.equal(await w.m.ready(w.sb.id), first, 'still valid');
    first.expiresAt = Date.now() - 1;
    assert.equal(await w.m.ready(w.sb.id), null, 'expired: the caller starts the connect step again');
    const again = await w.m.ensure(w.sb.id);
    assert.ok(again.expiresAt > Date.now());
    assert.equal(w.art.calls.filter((c) => c.url === '/api/auth/login').length, 1, 'renewed by signing in again');
  } finally { w.close(); }
});

test('the proxy sends the ARTEX session in place of whatever the browser sent, and leaves the harness\'s behaviour as it was', async () => {
  const seen = [];
  const up = http.createServer((req, res) => { seen.push(req.headers); res.writeHead(200, { 'set-cookie': 'x=1' }).end('ok'); });
  await new Promise((r) => up.listen(0, '127.0.0.1', r));
  const front = http.createServer((req, res) => {
    const kind = req.url.startsWith('/artex') ? 'artex' : 'dsh';
    const sb = kind === 'artex'
      ? { host: '127.0.0.1', port: up.address().port, cookie: 'artex_token=1', headers: { authorization: `Bearer ${JWT}` } }
      : { host: '127.0.0.1', port: up.address().port, cookie: 'dsh-auth-x=v1.tok' };
    proxyHttp(req, res, sb, () => {});
  });
  await new Promise((r) => front.listen(0, '127.0.0.1', r));
  const get = (path, headers) => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: front.address().port, path, headers }, (res) => { res.resume(); res.on('end', () => resolve(res)); }).on('error', reject);
  });
  try {
    const r = await get('/artex', { cookie: 'gw_session=secret-session; artex_token=forged', authorization: 'Bearer browser-chose-this', 'x-other': 'kept' });
    assert.deepEqual([seen[0].authorization, seen[0].cookie, seen[0]['x-other']], [`Bearer ${JWT}`, 'artex_token=1', 'kept']);
    assert.equal(r.headers['set-cookie'], undefined, 'the sandbox cannot set cookies in the browser');
    await get('/harness', { cookie: 'gw_session=secret-session', authorization: 'Bearer passes-as-before' });
    assert.deepEqual([seen[1].authorization, seen[1].cookie], ['Bearer passes-as-before', 'dsh-auth-x=v1.tok'], 'the harness kind has no extra headers, so nothing changes for it');
  } finally { up.close(); front.close(); }
});
