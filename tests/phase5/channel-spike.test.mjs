// Chat-channel spike on a live stack (docs/research-chat-delivery.md): the gateway delivers a text to a user's agent without a browser.
// POST /gw/api/channel-spike (CHANNEL_SPIKE=1) stands for "an inbound message from this account": it wakes a stopped sandbox, signs in to
// the web process as a second client, prompts, reads the reply, and answers approvals. The model is spikes/chat-delivery/fake-llm.mjs.
// Timings are shortened: idle limit 10 s, reap every 3 s, busy rule off so only the channel's own connection can keep the sandbox up.
// Needs Docker. Under gVisor: DOCKER_CONTEXT=lima-dsh-linux SANDBOX_RUNTIME=runsc tests/run.sh phase5
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { assertNoDevData, compose, removeUserVolumes, request, ROOT, sh, signupUser, sleep, waitFor, waitSandboxUp } from '../lib/helpers.mjs';

const FILE = 'docker-compose.gateway.yml';
const run = randomBytes(3).toString('hex');
const REAL_KEY = `sk-real-${randomBytes(16).toString('hex')}`;
const MODEL = 'openrouter/free';
const GATEWAY = 'dshcloud-gateway-1';
const FAKE = 'fake-llm';
const ENV = {
  SANDBOX_RUNTIME: process.env.SANDBOX_RUNTIME ?? 'runc',
  ALLOW_SIGNUP: 'true',
  CHANNEL_SPIKE: '1',
  UPSTREAM_API_KEY: REAL_KEY,
  UPSTREAM_BASE_URL: `http://${FAKE}:9000/v1`,
  LLM_ADMIN_SECRET: randomBytes(16).toString('hex'),
  RUNNER_SECRET: randomBytes(16).toString('hex'),
  DEFAULT_MODEL: MODEL,
  ALLOWED_MODELS: MODEL,
  DAILY_TOKEN_QUOTA: '0',
  MONTHLY_TOKEN_QUOTA: '0',
  RATE_LIMIT_PER_MINUTE: '600',
  IDLE_SECONDS: '10',
  REAP_INTERVAL_SECONDS: '3',
  MAX_BUSY_SECONDS: '0',
};
const users = {};
let owned = false;

const docker = (...a) => sh('docker', a, { maxBuffer: 64 * 1024 * 1024 }).trim();
const tryDocker = (...a) => { try { return docker(...a); } catch { return ''; } };
const running = (u) => tryDocker('inspect', '-f', '{{.State.Running}}', u.container) === 'true';
const audit = () => docker('exec', '-u', 'node', GATEWAY, 'node', 'src/cli.js', 'audit', '--json', '--limit', '500').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const channel = async (u, body) => {
  const r = await request('/gw/api/channel-spike', { method: 'POST', headers: { cookie: u.cookie, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: r.status, json: JSON.parse(r.body || '{}') };
};

before(async () => {
  assertNoDevData();
  owned = true;
  tryDocker('rm', '-f', FAKE);
  compose(FILE, ['up', '-d', '--build'], ENV);
  docker('run', '-d', '--name', FAKE, '--network', 'dsh-sandboxes', '-e', `REAL_KEY=${REAL_KEY}`,
    '-v', `${join(ROOT, 'spikes', 'chat-delivery', 'fake-llm.mjs')}:/app/fake-llm.mjs:ro`, 'node:24-slim', 'node', '/app/fake-llm.mjs');
  await waitFor(async () => (await request('/gw/healthz')).status === 200, { what: 'gateway healthz' });
});

after(() => {
  if (!owned) return;
  for (const u of Object.values(users)) {
    tryDocker('rm', '-f', u.container);
    removeUserVolumes(u.id);
    tryDocker('network', 'rm', `dsh-net-${u.id}`);
  }
  tryDocker('rm', '-f', FAKE);
  compose(FILE, ['down', '-v'], ENV);
});

test('it needs a signed-in account', async () => {
  const r = await request('/gw/api/channel-spike', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"text":"x"}' });
  assert.equal(r.status, 401);
});

test('a text wakes a stopped sandbox, is answered with no browser, and a later one continues the same session', async () => {
  users.a = await signupUser('a', run);
  await waitSandboxUp(users.a);
  await request('/gw/api/stop', { method: 'POST', headers: { cookie: users.a.cookie } });
  await waitFor(() => !running(users.a), { timeoutMs: 30000, what: 'the sandbox to stop' });
  const t0 = Date.now();
  const first = await channel(users.a, { text: 'hello from a phone', timeoutMs: 120000 });
  assert.equal(first.status, 200, JSON.stringify(first.json));
  assert.deepEqual(first.json.ended, { kind: 'completed' }, JSON.stringify(first.json));
  assert.match(first.json.reply, /FAKE-REPLY: hello from a phone/, JSON.stringify(first.json));
  assert.equal(running(users.a), true, 'the sandbox was woken');
  console.log(`# woke a stopped sandbox and answered in ${Date.now() - t0} ms`);
  const second = await channel(users.a, { text: 'and again', sessionId: first.json.sessionId });
  assert.equal(second.json.sessionId, first.json.sessionId);
  assert.match(second.json.reply, /FAKE-REPLY: and again/, JSON.stringify(second.json));
});

test('a turn longer than the idle limit is not cut off by the idle timer, and the sandbox is stopped after it ends', async () => {
  const r = await channel(users.a, { text: 'SLOW 22', timeoutMs: 28000 });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.match(r.json.reply, /FAKE-REPLY: SLOW 22/, JSON.stringify(r.json));
  assert.ok(r.json.ms >= 21000, `the turn really took long enough to cross the 10 s idle limit twice (${r.json.ms} ms)`);
  await waitFor(() => !running(users.a), { timeoutMs: 40000, what: 'the idle stop after the channel finished' });
});

test('approvals: allowed-once runs the command, the default rejects it, and neither is a silent failure', async () => {
  const yes = await channel(users.a, { text: 'ASK: echo yes > /workspace/chan-yes.txt', approve: 'allowed-once', timeoutMs: 90000 });
  assert.equal(yes.status, 200, JSON.stringify(yes.json));
  assert.equal(yes.json.approvals.length, 1);
  assert.equal(yes.json.approvals[0].outcome, 'allowed-once');
  assert.match(yes.json.approvals[0].reason, /danger-full-access/);
  assert.equal(docker('exec', users.a.container, 'cat', '/workspace/chan-yes.txt'), 'yes');
  const no = await channel(users.a, { text: 'ASK: echo no > /workspace/chan-no.txt', timeoutMs: 90000 });
  assert.equal(no.status, 200, JSON.stringify(no.json));
  assert.equal(no.json.approvals[0].outcome, 'rejected');
  assert.equal(docker('exec', users.a.container, 'sh', '-c', 'test -e /workspace/chan-no.txt && echo present || echo absent'), 'absent', 'the rejected command did not run');
});

test('the audit trail records each message and never its content; one message at a time per account', async () => {
  const rows = audit().filter((r) => r.event === 'channel.message');
  assert.ok(rows.length >= 5, `one row per message (${rows.length})`);
  for (const r of rows) {
    assert.equal(r.userId, users.a.id);
    assert.deepEqual(Object.keys(r.detail).sort(), ['approvals', 'ms']);
  }
  const text = JSON.stringify(audit());
  for (const s of ['hello from a phone', 'chan-yes', 'FAKE-REPLY']) assert.ok(!text.includes(s), `no content in the audit trail: ${s}`);
  const slow = channel(users.a, { text: 'SLOW 6', timeoutMs: 20000 });
  await sleep(1500);
  const second = await channel(users.a, { text: 'overlap' });
  assert.equal(second.status, 429);
  assert.equal((await slow).status, 200);
});
