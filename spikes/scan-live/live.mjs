// Live check of the managed scan path (slices S2 to S4) on the Lima VM: the REAL ScanManager, the REAL ArtexScanBackend and the REAL ARTEX image
// (sandbox-artex/), a throwaway llm-proxy built from this repository, and a demo target. Only the runner is replaced, by a stand-in that does with the
// docker CLI what the runner does for one scan instance. Everything it makes is named spk-live-*; it refuses any other name.
//
// NOT production-shaped, and says so in the write-up: no real runner (its egress filter refuses a private target by design, and its shared proxies are
// found by role label, which on this VM would be the owner's stack), no egress proxy, the target is reached on the internal network.
//
//   DOCKER_CONTEXT=lima-dsh-linux UPSTREAM_API_KEY=... node spikes/scan-live/live.mjs <full|cancel> [--job-budget N] [--minutes N]
//
// Needs the images spk-live-artex:latest (docker build sandbox-artex) and spk-live-llm:latest (docker build --build-context common=common llm-proxy), the
// containers spk-live-llm and spk-live-target on the internal network spk-live-net (spikes/scan-live/up.sh), and the ports 18701-18709 free on this machine.
import { execFile } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { promisify } from 'node:util';
import { hashPassword } from '../../gateway/src/auth.js';
import { Audit } from '../../gateway/src/audit.js';
import { loadConfig } from '../../gateway/src/config.js';
import { Store } from '../../gateway/src/db.js';
import { LlmProxyClient } from '../../gateway/src/llm.js';
import { ArtexScanBackend, mapTaskState } from '../../gateway/src/scan-backend.js';
import { ScanManager, buildTask } from '../../gateway/src/scans.js';
import { scanSandboxId } from '../../common/scan-ids.js';

const sh = promisify(execFile);
const docker = (...a) => sh('docker', a, { maxBuffer: 16 * 1024 * 1024 }).then((r) => r.stdout.trim());
const NET = 'spk-live-net';
const ADMIN = 'spk-live-admin-secret-0123456789';
const MODEL = process.env.SCAN_MODEL;
const guard = (name) => { if (!/^spk-live-[a-z0-9-]+$/.test(name)) throw new Error(`refusing to touch ${name}`); return name; };
const t0 = Date.now();
const log = (m) => console.log(`[${String(Math.round((Date.now() - t0) / 1000)).padStart(4)}s] ${m}`);

const [mode, ...rest] = process.argv.slice(2);
const opt = (k, d) => { const i = rest.indexOf(k); return i >= 0 ? Number(rest[i + 1]) : d; };
const strOpt = (k, d) => { const i = rest.indexOf(k); return i >= 0 ? rest[i + 1] : d; };
const withCreds = rest.includes('--with-creds'); // add the demo target's sign-in to the task creation request (target-auth.js; made-up values)
const preset = strOpt('--preset', null); // quick, standard or deep: the depth the budget follows (P2c); without it the older request shape (Standard budget)
if (!['full', 'cancel', 'probe'].includes(mode)) { console.error('usage: live.mjs full|cancel|probe [--preset quick|standard|deep] [--minutes N] [--with-creds]'); process.exit(2); }
if (!MODEL) { console.error('SCAN_MODEL is required (the model the proxy allows)'); process.exit(2); }

const cfg = loadConfig({ PUBLIC_URL: 'https://localhost/', RUNNER_URL: 'http://r:1', RUNNER_SECRET: 'spk-live-runner-secret-0123456789' });
const ports = new Map();

const runner = {
  async create(id, token, volumeKey, _kind, hosts) {
    const n = `spk-live-inst-${id}`;
    guard(n);
    if (hosts.length !== 1) throw new Error('one host only');
    for (const v of ['d', 'w']) await docker('volume', 'create', guard(`spk-live-v${v}-${id}`));
    // Names do not resolve inside gVisor, so the runner pins the addresses it wants the instance to use (the model proxy, the one target host): so does this.
    const ip = async (c) => docker('inspect', '-f', `{{(index .NetworkSettings.Networks "${NET}").IPAddress}}`, c);
    await docker('create', '--name', n, '--add-host', `spk-live-llm:${await ip('spk-live-llm')}`, '--add-host', `${hosts[0]}:${await ip('spk-live-tls')}`, '-v', 'spk-live-caddy:/ca:ro', '-e', 'SSL_CERT_FILE=/ca/caddy/pki/authorities/local/root.crt', '--network', NET, '--runtime', 'runsc', '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
      '--memory', '2g', '--memory-swap', '2g', '--cpus', '2', '--pids-limit', '512', '--tmpfs', '/tmp:rw,exec,nosuid,nodev,size=256m,uid=10001,gid=10001',
      '-e', 'ARTEX_LLM_PROVIDER=openai', '-e', 'ARTEX_LLM_BASE_URL=http://spk-live-llm:8081/v1', '-e', `OPENAI_API_KEY=${token}`, '-e', `ARTEX_LLM_MODEL=${MODEL}`,
      '-e', 'ARTEX_LLM_PRIVATE_ENDPOINTS=spk-live-llm:8081',
      '-v', `spk-live-vd-${id}:/data/artex`, '-v', `spk-live-vw-${id}:/app/data`, 'spk-live-artex:latest');
  },
  async start(id) {
    await docker('start', guard(`spk-live-inst-${id}`));
    const port = 18701 + ports.size;
    ports.set(id, port);
    // A dumb TCP pipe so this machine can reach the instance, which stays on the internal network with no route out.
    const script = `require('net').createServer(c=>{const s=require('net').connect(8787,'spk-live-inst-${id}');c.pipe(s);s.pipe(c);c.on('error',()=>s.destroy());s.on('error',()=>c.destroy())}).listen(8787,'0.0.0.0')`;
    await docker('run', '-d', '--name', guard(`spk-live-fwd-${id}`), '-p', `127.0.0.1:${port}:8787`, 'node:24-slim', 'node', '-e', script);
    await docker('network', 'connect', NET, `spk-live-fwd-${id}`);
  },
  async info(id) {
    try { return { running: (await docker('inspect', '-f', '{{.State.Running}}', guard(`spk-live-inst-${id}`))) === 'true' }; } catch { return null; }
  },
  async logs(id, tail) { return sh('docker', ['logs', '--tail', String(tail), guard(`spk-live-inst-${id}`)]).then((r) => r.stdout + r.stderr); },
  async remove(id) {
    // Kept in a file (not printed: an ARTEX log can hold its one-time setup token) so a failed run can be read afterwards.
    await sh('sh', ['-c', `docker logs spk-live-inst-${id} > /tmp/live-inst-${id}.log 2>&1; docker inspect -f '{{json .State}}' spk-live-inst-${id} > /tmp/live-inst-${id}.state 2>&1`]).catch(() => {});
    for (const n of [`spk-live-fwd-${id}`, `spk-live-inst-${id}`]) await docker('rm', '-f', guard(n)).catch(() => {});
    for (const v of ['d', 'w']) await docker('volume', 'rm', '-f', guard(`spk-live-v${v}-${id}`)).catch(() => {});
    ports.delete(id);
  },
  async listScans() {
    const names = (await docker('ps', '-a', '--filter', 'name=spk-live-inst-', '--format', '{{.Names}}')).split('\n').filter(Boolean);
    return names.map((n) => ({ userId: Number(n.replace('spk-live-inst-', '')), running: true, kind: 'artex' }));
  },
};

// The proxy's admin socket is inside its container: reach it with a one-shot node script there.
const adminCall = (method, path, headers, body) => new Promise((resolve, reject) => {
  const script = `const http=require('http');let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{const j=JSON.parse(d);const r=http.request({socketPath:'/run/llm-admin/admin.sock',method:j.m,path:j.p,headers:j.h},res=>{let t='';res.on('data',c=>t+=c).on('end',()=>console.log(JSON.stringify({status:res.statusCode,text:t})))});r.on('error',e=>{console.log(JSON.stringify({status:0,text:String(e)}))});r.end(j.b)})`;
  const p = execFile('docker', ['exec', '-i', 'spk-live-llm', 'node', '-e', script], (e, out) => (e ? reject(e) : resolve(JSON.parse(out))));
  p.stdin.end(JSON.stringify({ m: method, p: path, h: headers, b: body }));
});
const llm = new LlmProxyClient({ socketPath: 'unused', adminSecret: ADMIN, requestImpl: adminCall });

const store = new Store(':memory:');
const uid = store.createUser('live@example.com', hashPassword('a-long-password-1'));
const audit = new Audit({ store, log: () => {} });
const backend = new ArtexScanBackend({ runner, llm, cfg, ownerOf: (id) => store.scanById(id)?.userId, log: (m) => log(`backend: ${m}`), address: (id) => ({ host: '127.0.0.1', port: ports.get(id) }), readyTimeoutMs: 240_000 });
const realPoll = backend.poll.bind(backend);
backend.poll = async (id) => { const r = await realPoll(id); log(`backend.poll -> ${r}`); return r; };
if (withCreds) {
  const realBegin = backend.begin.bind(backend);
  backend.begin = (job) => realBegin({ ...job, task: { ...job.task, credentials: [{ domain: 'demo.spk-live.test', username: 'spike-user', password: 'spike-pass-not-real' }] } });
  log('credentials will be sent with the task');
}
const scans = new ScanManager({ store, backend, audit, log: (m) => log(`manager: ${m}`), limits: { perDay: 10, maxSeconds: 3600, pool: 2, queueMax: 10 } });

// What ARTEX itself says about the task, read the way the backend reads it (the account's password is derived from the runner secret).
async function rawTask(scanId) {
  const id = scanSandboxId(scanId);
  const base = `http://127.0.0.1:${ports.get(id)}`;
  const password = createHmac('sha256', cfg.runnerSecret).update(`artex-scan-account|${id}`).digest('hex');
  const login = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json', host: cfg.publicHost }, body: JSON.stringify({ username: 'ARTEX', password }) });
  const { token } = await login.json();
  const r = await fetch(`${base}/api/tasks`, { headers: { authorization: `Bearer ${token}`, host: cfg.publicHost } });
  const list = await r.json();
  return Array.isArray(list) ? list[0] : list?.tasks?.[0];
}

// `probe` mode (credential spike): once the task exists, ask ARTEX's task-credentials API what it accepts, with made-up values, then cancel.
async function artexApi(scanId, method, path, body) {
  const id = scanSandboxId(scanId);
  const base = `http://127.0.0.1:${ports.get(id)}`;
  const password = createHmac('sha256', cfg.runnerSecret).update(`artex-scan-account|${id}`).digest('hex');
  const login = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json', host: cfg.publicHost }, body: JSON.stringify({ username: 'ARTEX', password }) });
  const { token } = await login.json();
  const r = await fetch(`${base}${path}`, { method, headers: { authorization: `Bearer ${token}`, host: cfg.publicHost, ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await r.text();
  return { status: r.status, text: text.slice(0, 1500) };
}
const FAKE = { user: 'spike-user', pass: 'spike-pass-not-real' };
async function probe(scanId) {
  const t = await rawTask(scanId);
  log(`probe: task id ${t?.id}, keys ${Object.keys(t ?? {}).join(',')}`);
  const p = `/api/tasks/${t.id}/credentials`;
  const say = (what, r) => log(`probe ${what}: ${r.status} ${r.text.replace(/\s+/g, ' ')}`);
  say('GET list', await artexApi(scanId, 'GET', p));
  say('POST {}', await artexApi(scanId, 'POST', p, {}));
  // The API needs a domain and a username. Send every plausible field once, each with its own made-up value, and read back which ones were kept
  // and how (a secret may be masked). Fields the API does not know are ignored by a lenient decoder, so a missing one in the answer means it is not a field.
  const all = { domain: 'demo.spk-live.test', username: FAKE.user, password: 'F-password', secret: 'F-secret', value: 'F-value', label: 'F-label', name: 'F-name', role: 'F-role', login_url: 'F-loginurl', notes: 'F-notes', type: 'F-type', kind: 'F-kind', token: 'F-token', cookie: 'F-cookie', header: 'F-header' };
  say('POST all fields', await artexApi(scanId, 'POST', p, all));
  say('POST domain+username only', await artexApi(scanId, 'POST', p, { domain: 'demo.spk-live.test', username: 'only-user' }));
  say('POST a URL as domain', await artexApi(scanId, 'POST', p, { domain: 'https://demo.spk-live.test/x', username: 'url-user', password: 'p' }));
  say('POST another host', await artexApi(scanId, 'POST', p, { domain: 'other.example.net', username: 'other-user', password: 'p' }));
  // Can the credentials go in the task's creation request (the API has a credential list type in its create body)? Then the agent has them from its first turn.
  const created = await artexApi(scanId, 'POST', '/api/tasks', { ...buildTask('demo.spk-live.test', 'web_api', 300), name: 'probe task with credentials', credentials: [{ domain: 'demo.spk-live.test', username: 'created-user', password: 'F-created' }] });
  say('POST /api/tasks with credentials', created);
  try {
    const id2 = JSON.parse(created.text).id;
    if (id2) { say('GET its credentials', await artexApi(scanId, 'GET', `/api/tasks/${id2}/credentials`)); await artexApi(scanId, 'POST', `/api/tasks/${id2}/control`, { action: 'pause' }); await artexApi(scanId, 'DELETE', `/api/tasks/${id2}`); }
  } catch { /* the answer was not JSON */ }
  const after = await artexApi(scanId, 'GET', p);
  say('GET list after', after);
  try { for (const c of JSON.parse(after.text.length < 600 ? after.text : '[]')) await artexApi(scanId, 'DELETE', `${p}/${c.id}`); } catch { /* cleaned up with the instance anyway */ }
}

const dom = store.declareDomain(uid, 'demo.spk-live.test');
store.markDomainChecked(uid, dom.id, true);
const minutes = opt('--minutes', 10);
const scan = scans.submit({ id: uid }, preset ? { domainId: dom.id, preset, timeoutSeconds: minutes * 60 } : { domainId: dom.id, profile: 'web_api', timeoutSeconds: minutes * 60 });
log(`submitted scan ${scan.id} (${mode}${preset ? `, ${preset}` : ''}), time limit ${minutes} min`);

let last = '';
let lastRaw = '';
let cancelled = false;
const end = Date.now() + (minutes + 8) * 60_000;
for (;;) {
  await scans.tick();
  const s = store.scanById(scan.id);
  if (s.status !== last) { log(`scan status: ${s.status}${s.reason ? ` (${s.reason})` : ''}`); last = s.status; }
  if (['starting', 'running'].includes(s.status) && ports.has(scanSandboxId(scan.id))) {
    try {
      const t = await rawTask(scan.id);
      const line = `ARTEX task status=${t?.status} mapped=${mapTaskState(t)} findings=${JSON.stringify(t?.findings)}`;
      if (line !== lastRaw) { log(line); lastRaw = line; }
    } catch (e) { /* the instance is not ready yet */ }
    try {
      const u = JSON.parse(JSON.stringify(await llm.usage?.(uid) ?? {}));
      if (u.scans) log(`proxy: scan tokens today ${u.scans.used}, job limit ${u.scans.jobLimit}`);
    } catch { /* not important */ }
  }
  if (s.status === 'running') {
    try { const u = await llm.scanUsage(scanSandboxId(scan.id)); log(`proxy job budget: used ${u.used} of ${u.budget} (exhausted: ${u.exhausted})`); } catch { /* not important */ }
  }
  if (mode === 'probe' && !cancelled && s.status === 'running' && ports.has(scanSandboxId(scan.id))) {
    try { await probe(scan.id); } catch (e) { log(`probe failed: ${e.message}`); }
    log('cancelling');
    await scans.cancel({ id: uid }, scan.id);
    cancelled = true;
  }
  if (mode === 'cancel' && !cancelled && s.status === 'running' && Date.now() - t0 > 150_000) {
    log('cancelling');
    await scans.cancel({ id: uid }, scan.id);
    cancelled = true;
  }
  if (['done', 'stopped', 'failed'].includes(s.status)) break;
  if (Date.now() > end) { log('GAVE UP waiting'); break; }
  await new Promise((r) => setTimeout(r, 15_000));
}
const fin = store.scanById(scan.id);
log(`final: status=${fin.status} reason=${fin.reason} counts=${JSON.stringify(fin.counts)} workUsed=${fin.workUsed}`);
const f = store.findingsOf(uid, scan.id) ?? [];
log(`stored findings: ${f.length}`);
for (const x of f) log(`  [${x.severity}] ${x.name} | class=${x.vulnclass} status=${x.status} verification=${x.verification} assets=${x.assets.length} evidenceChars=${x.evidence.length}`);
// Only the shape of the stored report is printed (sizes and counts), never its text.
const rep = store.reportOf(uid, scan.id);
const repLines = rep?.report ? rep.report.split('\n') : [];
log(`stored report: chars=${rep?.report?.length ?? 0} lines=${repLines.length} headings=${repLines.filter((l) => /^#{1,6}\s/.test(l)).length} bullets=${repLines.filter((l) => /^\s*[-*]\s/.test(l)).length} fences=${repLines.filter((l) => /^\s*```/.test(l)).length} activity=${JSON.stringify(rep?.activity)}`);
const left = await runner.listScans();
log(`instances left: ${left.length}`);
const vols = await docker('volume', 'ls', '-q', '--filter', 'name=spk-live-v');
log(`volumes left: ${vols ? vols.split('\n').length : 0}`);
log(`audit: ${store.db.prepare('SELECT event FROM audit ORDER BY id').all().map((r) => r.event).join(', ')}`);
process.exit(0);
