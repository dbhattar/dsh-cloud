// Option 2 spike: a second client of the web process's own API (the one the browser uses), no browser.
//   GET /connect?token=…&interactions=none|answer  -> 302 + signed cookie      (host/authentication-token)
//   POST /api/<namespace>/<method>  {type:'client-request',rpcId,method,payload:{args}}   unary calls
//   ws /api/remote.mux  {type:'open',streamId,endpoint,payload:{args}} -> item/error/end   streams
// Usage: node mux-client.mjs [--session ID] [--interactions none|answer] [--watch-only] "text"
// Env: BASE (default http://localhost:3080), TOKEN (default: read from `docker logs spk-web`, Lima context).
// Prints one compact line per frame (types and the first 100 characters of text only).
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
const args = process.argv.slice(2);
const opt = (n, d) => { const i = args.indexOf(n); return i < 0 ? d : args.splice(i, 2)[1]; };
const flag = (n) => { const i = args.indexOf(n); if (i < 0) return false; args.splice(i, 1); return true; };
let sessionId = opt('--session');
const interactions = opt('--interactions', 'none');
const watchOnly = flag('--watch-only');
const answerWith = opt('--answer'); // allowed-once | rejected: answer approval requests (needs --interactions answer)
const text = args.join(' ');
const BASE = process.env.BASE ?? 'http://localhost:3080';
const token = process.env.TOKEN ?? /token=([A-Za-z0-9_-]+)/.exec(execFileSync('docker', ['logs', 'spk-web'], { encoding: 'utf8', env: { ...process.env, DOCKER_CONTEXT: process.env.DOCKER_CONTEXT ?? 'lima-dsh-linux' }, stdio: ['ignore', 'pipe', 'pipe'] }))[1];
const t0 = Date.now();
const log = (...a) => console.log(String(Date.now() - t0).padStart(5), ...a);
const short = (v, n = 100) => JSON.stringify(v)?.slice(0, n);

const r = await fetch(`${BASE}/connect?token=${token}&interactions=${interactions}`, { redirect: 'manual' });
const cookie = r.headers.get('set-cookie')?.split(';', 1)[0];
log('connect', r.status, cookie ? 'cookie ok' : 'NO COOKIE', 'location=' + r.headers.get('location'));
if (!cookie) process.exit(1);

async function rpc(method, a, raw = false) {
  const res = await fetch(`${BASE}/api/${method}`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ type: 'client-request', rpcId: randomUUID(), method, payload: { args: raw ? a : { request: a } } }) });
  const body = await res.text();
  log('rpc', method, res.status, body.slice(0, Number(process.env.WIDE ?? 160)));
  try { return JSON.parse(body); } catch { return null; }
}

const ws = new WebSocket(`${BASE.replace(/^http/, 'ws')}/api/remote.mux`, { headers: { cookie } });
await new Promise((ok, bad) => { ws.onopen = ok; ws.onerror = (e) => bad(new Error('ws error ' + (e.message ?? ''))); });
log('mux open');
let done; let clientId;
const finished = new Promise((r2) => (done = r2));
ws.onmessage = (m) => {
  const f = JSON.parse(String(m.data));
  if (f.type === 'item' && f.value?.type === 'event') {
    const e = f.value.event;
    log('event', e.type, short(e.text ?? e.content ?? e.data ?? '', 100));
    if (/turn\/(end|finish|complete)/.test(e.type)) done('turn ended');
  } else if (f.streamId === 'ev' && f.type === 'item') {
    const v = f.value;
    if (v?.type === 'ready') { clientId = v.clientId; log('answerer ready'); }
    else if (v?.type === 'waterfall' && v.event === 'approval/request') {
      log('APPROVAL REQUEST', short(v.request, 400));
      if (answerWith) rpc('$events/result', { clientId, eventId: v.eventId, outcome: { kind: 'result', value: answerWith } }, true).then(() => log('answered', answerWith));
    } else if (v?.type === 'waterfall') log('waterfall (other)', v.event);
    else if (v?.type === 'cancel') log('approval cancelled by host', v.eventId);
  } else log('frame', f.streamId, f.type, short(f.value ?? f.error ?? '', 140));
  if (f.type === 'waterfall') log('WATERFALL (interaction request)', short(f, 300));
};
ws.onclose = () => done('closed');

if (!sessionId) {
  const c = await rpc('session/create', { cwd: '/workspace' });
  sessionId = c?.result?.sessionId ?? c?.result?.value?.sessionId;
  log('session', sessionId);
}
if (!sessionId) process.exit(2);
if (interactions === 'answer') ws.send(JSON.stringify({ type: 'open', streamId: 'ev', endpoint: '$events', payload: { args: {} } }));
ws.send(JSON.stringify({ type: 'open', streamId: 's1', endpoint: 'session/observeEvent', payload: { args: { request: { address: { kind: 'session', sessionId } } } } }));
await new Promise((r2) => setTimeout(r2, 800));
if (!watchOnly) await rpc('session/prompt', { requestId: randomUUID(), sessionId, mode: 'queue', content: [{ type: 'text', text }] });
const why = await Promise.race([finished, new Promise((r2) => setTimeout(() => r2('timeout 40s'), 40000))]);
log('done:', why);
ws.close();
setTimeout(() => process.exit(0), 300);
