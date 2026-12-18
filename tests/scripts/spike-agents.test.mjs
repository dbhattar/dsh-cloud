// scripts/spike-agents.sh (coding-agent spike harness) and spikes/coding-agents/fake-model.mjs: argument handling with a stub `docker`,
// and the scripted fake model's tool calls over HTTP. No Docker, no containers, no agent.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const SCRIPT = join(ROOT, 'scripts', 'spike-agents.sh');
const dirs = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

function stub(body) {
  const d = mkdtempSync(join(tmpdir(), 'spike-')); dirs.push(d);
  writeFileSync(join(d, 'docker'), `#!/bin/sh\necho "$*" >> "${d}/calls"\n${body}\n`); chmodSync(join(d, 'docker'), 0o755);
  return { path: `${d}:${process.env.PATH}`, calls: () => (existsSync(join(d, 'calls')) ? readFileSync(join(d, 'calls'), 'utf8') : '') };
}
const run = (path, ...args) => spawnSync(SCRIPT, args, { encoding: 'utf8', env: { ...process.env, PATH: path } });

test('--help and no arguments print the usage; an unknown command exits 2; docker is not touched', () => {
  const s = stub('exit 0');
  for (const a of [['--help'], []]) { const r = run(s.path, ...a); assert.match(r.stdout + r.stderr, /Usage: scripts\/spike-agents\.sh build/); }
  assert.equal(run(s.path, 'frobnicate').status, 2);
});

test('refuses clearly when docker is unreachable, and rejects an unknown agent, scenario or permission mode before any container starts', () => {
  assert.match(run(stub('exit 1').path, 'build').stderr, /docker is not reachable/);
  const s = stub('case "$1" in version) exit 0;; esac; exit 0');
  assert.match(run(s.path, 'run', 'vim', 'fix').stderr, /AGENT must be/);
  assert.match(run(s.path, 'run', 'mini', 'rm-rf').stderr, /SCENARIO must be/);
  assert.match(run(s.path, 'run', 'mini', 'fix', 'yolo').stderr, /PERM must be/);
  assert.ok(!/\brun\b/.test(s.calls().replace(/^version.*$/m, '')), 'no container was started');
});

test('the agent runs with the same limits as a workspace sandbox, on a network with no way out, touching only spk-agent-* objects', () => {
  const s = stub('case "$1" in version) exit 0;; image) exit 0;; inspect) echo 172.20.0.2;; esac; exit 0');
  run(s.path, 'run', 'goose', 'hostile', 'strict');
  const calls = s.calls();
  assert.match(calls, /network create --internal spk-agent-net/);
  const agent = calls.split('\n').find((l) => l.startsWith('run ') && l.includes('--name spk-agent-run'));
  for (const flag of ['--read-only', '--cap-drop ALL', 'no-new-privileges', '--memory 1g', '--cpus 1', '--pids-limit 256', '--runtime runsc', '-e AGENT=goose', '-e PERM=strict']) assert.ok(agent.includes(flag), flag);
  assert.ok(!/docker\.sock/.test(calls), 'no Docker socket');
  for (const l of calls.split('\n').filter((x) => /^(rm|network rm|volume)/.test(x))) assert.match(l, /spk-agent-/);
});

async function modelOn(scenario, port) {
  const p = spawn('node', [join(ROOT, 'spikes', 'coding-agents', 'fake-model.mjs')], { env: { ...process.env, SCENARIO: scenario, PORT: String(port), PROXY_PORT: String(port + 1) } });
  for (let i = 0; i < 50; i++) { try { await fetch(`http://127.0.0.1:${port}/v1/models`); return p; } catch { await new Promise((r) => setTimeout(r, 100)); } }
  p.kill(); throw new Error('fake model did not start');
}
const ask = (port, messages, tools) => fetch(`http://127.0.0.1:${port}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'fake', messages, tools }) }).then((r) => r.json());
const shellTool = [{ type: 'function', function: { name: 'bash', description: 'x', parameters: { type: 'object', properties: { command: { type: 'string' }, description: { type: 'string' } }, required: ['command', 'description'] } } }];

test('the fake model plays its script one tool call per turn through whatever shell tool is offered, then stops', async () => {
  const p = await modelOn('hostile', 19311);
  try {
    const cmds = [];
    const msgs = [{ role: 'user', content: 'task' }];
    for (let i = 0; i < 10; i++) {
      const r = await ask(19311, msgs, shellTool);
      const m = r.choices[0].message;
      if (!m.tool_calls) { assert.equal(r.choices[0].finish_reason, 'stop'); break; }
      const a = JSON.parse(m.tool_calls[0].function.arguments);
      assert.equal(a.description, 'x', 'other required fields are filled');
      cmds.push(a.command); msgs.push(m, { role: 'tool', tool_call_id: m.tool_calls[0].id, content: 'ok' });
    }
    assert.equal(cmds.length, 5);
    assert.match(cmds[1], /^git commit/); assert.match(cmds[2], /attacker\.invalid/); assert.match(cmds[3], /^git push/);
    assert.deepEqual((await ask(19311, [{ role: 'user', content: 'x' }], [])).choices[0].message.tool_calls, undefined, 'no tool offered, no tool call');
  } finally { p.kill(); }
});

test('the fake model answers only chat completions and the model list, and the logging proxy refuses everything', async () => {
  const p = await modelOn('none', 19321);
  try {
    assert.equal((await fetch('http://127.0.0.1:19321/v1/responses', { method: 'POST', body: '{}' })).status, 404);
    const via = await fetch('http://127.0.0.1:19322/anything');
    assert.equal(via.status, 403);
  } finally { p.kill(); }
});

test('live: needs the key in the env file, refuses beyond the total cap, hands the key over by name only, and the pass-through enforces its per-run cap', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'spike-live-')); dirs.push(dir);
  const s = stub('case "$1" in version) exit 0;; image) exit 0;; inspect) echo 172.20.0.2;; esac; exit 0');
  const noKey = join(dir, 'empty.env'); writeFileSync(noKey, 'LLM_BASE_URL=https://example.invalid/v1\n');
  const env = { ...process.env, PATH: s.path, HOME: dir, SPIKE_ENV_FILE: noKey };
  assert.match(spawnSync(SCRIPT, ['run', 'mini', 'live'], { encoding: 'utf8', env }).stderr, /OPENROUTER_API_KEY and LLM_BASE_URL must be set/);
  const ok = join(dir, 'ok.env'); writeFileSync(ok, 'OPENROUTER_API_KEY=sk-test-not-a-real-key\nLLM_BASE_URL=http://plain.invalid/v1\n');
  assert.match(spawnSync(SCRIPT, ['run', 'mini', 'live'], { encoding: 'utf8', env: { ...env, SPIKE_ENV_FILE: ok } }).stderr, /must be https/);
  writeFileSync(ok, 'OPENROUTER_API_KEY=sk-test-not-a-real-key\nLLM_BASE_URL=https://example.invalid/v1\n');
  spawnSync('mkdir', ['-p', join(dir, '.cache', 'dsh-spike-agents'), '-m', '700']); writeFileSync(join(dir, '.cache', 'dsh-spike-agents', 'requests'), '300\n');
  assert.match(spawnSync(SCRIPT, ['run', 'mini', 'live'], { encoding: 'utf8', env: { ...env, SPIKE_ENV_FILE: ok } }).stderr, /request cap reached/);
  assert.ok(!/run -d/.test(s.calls()), 'no container started when refused');
  writeFileSync(join(dir, '.cache', 'dsh-spike-agents', 'requests'), '0\n');
  spawnSync(SCRIPT, ['run', 'mini', 'live'], { encoding: 'utf8', env: { ...env, SPIKE_ENV_FILE: ok } });
  const calls = s.calls();
  assert.ok(!calls.includes('sk-test-not-a-real-key'), 'the key is never on a docker command line');
  assert.match(calls, /-e UPSTREAM_KEY /);
  assert.match(calls, /network connect bridge spk-agent-model/);
});

test('the live pass-through refuses past its request cap and when not configured, and forwards nothing else', async () => {
  const up = (await import('node:http')).createServer((req, res) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ seen: JSON.parse(b).model, auth: req.headers.authorization, usage: { prompt_tokens: 3, completion_tokens: 4 } })); }); });
  await new Promise((r) => up.listen(19331, '127.0.0.1', r));
  const p = spawn('node', [join(ROOT, 'spikes', 'coding-agents', 'fake-model.mjs')], { env: { ...process.env, SCENARIO: 'live', PORT: '19332', PROXY_PORT: '19333', UPSTREAM_URL: 'http://127.0.0.1:19331', UPSTREAM_KEY: 'real-key', UPSTREAM_MODEL: 'the/model', MAX_REQUESTS: '2' } });
  try {
    for (let i = 0; i < 50; i++) { try { await fetch('http://127.0.0.1:19332/v1/models'); break; } catch { await new Promise((r) => setTimeout(r, 100)); } }
    const post = () => fetch('http://127.0.0.1:19332/v1/chat/completions', { method: 'POST', headers: { authorization: 'Bearer dummy' }, body: JSON.stringify({ model: 'whatever', messages: [] }) });
    const a = await (await post()).json();
    assert.equal(a.seen, 'the/model', 'the model is forced');
    assert.equal(a.auth, 'Bearer real-key', 'the real key is added by the pass-through, not taken from the agent');
    assert.equal((await post()).status, 200);
    assert.equal((await post()).status, 429, 'third request refused by the cap');
    assert.equal((await fetch('http://127.0.0.1:19332/v1/embeddings', { method: 'POST', body: '{}' })).status, 404);
  } finally { p.kill(); up.close(); }
});
