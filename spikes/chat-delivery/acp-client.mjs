// Spike ACP client (runs inside the sandbox image): spawns `dsh --profile acp`, then initialize, session/list, and either
// session/resume + session/prompt (SESSION_ID set) or session/new + session/prompt. Prints one compact line per message.
// Env: PATCH (yaml overlay), SESSION_ID, TEXT, CWD. Never prints model content beyond the first 120 chars of each update.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
const { PATCH, SESSION_ID, TEXT = 'hello over acp', CWD = '/workspace' } = process.env;
const child = spawn('dsh', ['--profile', 'acp', ...(PATCH ? ['--patch', PATCH] : [])], { stdio: ['pipe', 'pipe', 'inherit'], cwd: CWD });
let id = 0;
const pending = new Map();
const send = (method, params) => new Promise((resolve, reject) => {
  const i = ++id; pending.set(i, { resolve, reject, method });
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: i, method, params }) + '\n');
});
const short = (v) => JSON.stringify(v).slice(0, 220);
createInterface({ input: child.stdout }).on('line', (line) => {
  let m; try { m = JSON.parse(line); } catch { console.log('RAW', line.slice(0, 200)); return; }
  if (m.id !== undefined && pending.has(m.id) && (m.result !== undefined || m.error)) {
    const p = pending.get(m.id); pending.delete(m.id);
    console.log('<-', p.method, m.error ? 'ERROR ' + short(m.error) : short(m.result));
    m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result);
  } else if (m.method === 'session/request_permission') {
    console.log('PERMISSION', short(m.params));
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { outcome: { outcome: 'cancelled' } } }) + '\n');
  } else console.log('..', m.method, short(m.params?.update ?? m.params));
});
const run = async () => {
  console.log('<- initialize', short(await send('initialize', { protocolVersion: 1, clientCapabilities: {} })));
  const list = await send('session/list', {});
  console.log('sessions listed:', (list.sessions ?? []).map((s) => s.sessionId + ' ' + (s.title ?? '')).join(' | ').slice(0, 600));
  let sid = SESSION_ID;
  if (sid) await send('session/resume', { sessionId: sid, cwd: CWD, mcpServers: [] });
  else sid = (await send('session/new', { cwd: CWD, mcpServers: [] })).sessionId;
  if (process.env.MODEL_VALUE) console.log('<- set model', short(await send('session/set_config_option', { sessionId: sid, configId: 'model', value: process.env.MODEL_VALUE })));
  console.log('prompting', sid);
  console.log('<- prompt', short(await send('session/prompt', { sessionId: sid, prompt: [{ type: 'text', text: TEXT }] })));
};
run().catch((e) => console.log('FAILED', e.message)).finally(() => { child.kill(); setTimeout(() => process.exit(0), 500); });
setTimeout(() => { console.log('TIMEOUT'); child.kill(); process.exit(1); }, 90000);
