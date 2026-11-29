// scripts/spike-chat.sh (chat-delivery spike harness): argument handling and refusals, with a stub `docker`. No Docker, no containers.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const SCRIPT = join(ROOT, 'scripts', 'spike-chat.sh');
const dirs = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

/** A PATH whose `docker` logs its arguments and behaves as the body says (the body is POSIX sh, $* is the arguments). */
function stub(body) {
  const d = mkdtempSync(join(tmpdir(), 'spike-')); dirs.push(d);
  writeFileSync(join(d, 'docker'), `#!/bin/sh\necho "$*" >> "${d}/calls"\n${body}\n`); chmodSync(join(d, 'docker'), 0o755);
  return { path: `${d}:${process.env.PATH}`, calls: () => (existsSync(join(d, 'calls')) ? readFileSync(join(d, 'calls'), 'utf8') : '') };
}
const run = (path, ...args) => spawnSync(SCRIPT, args, { encoding: 'utf8', env: { ...process.env, PATH: path } });

test('--help and no arguments print the usage and touch nothing; an unknown command exits 2', () => {
  const s = stub('exit 0');
  for (const a of [['--help'], []]) { const r = run(s.path, ...a); assert.equal(r.status, 0); assert.match(r.stdout, /Usage: scripts\/spike-chat\.sh up/); }
  assert.equal(run(s.path, 'frobnicate').status, 2);
  assert.equal(s.calls(), '', 'no docker call for help or a bad command');
});

test('every action refuses clearly when docker is not reachable', () => {
  const s = stub('exit 1');
  for (const a of [['up'], ['status'], ['down'], ['prompt', 'hi']]) {
    const r = run(s.path, ...a);
    assert.notEqual(r.status, 0, a.join(' '));
    assert.match(r.stderr, /docker is not reachable/);
  }
});

test('prompt needs text, rejects unknown options and refuses when the sandbox is not running', () => {
  const up = stub('case "$1" in version) exit 0;; inspect) echo true; exit 0;; esac; exit 0');
  assert.match(run(up.path, 'prompt').stderr, /give the text/);
  assert.match(run(up.path, 'prompt', '--bogus', 'x').stderr, /unknown option/);
  assert.match(run(up.path, 'prompt', '--session').stderr, /needs an id/);
  const down = stub('case "$1" in version) exit 0;; inspect) echo false; exit 1;; esac; exit 0');
  const r = run(down.path, 'prompt', 'hi');
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /spk-web is not running/);
  assert.ok(!/exec/.test(down.calls()), 'nothing is executed in a stopped sandbox');
});

test('up keeps its containers out of the compose project that backup and restore treat as the stack', () => {
  const s = stub('case "$1" in image) exit 0;; inspect) echo 172.30.0.2;; esac; exit 0');
  run(s.path, 'up');
  const runs = s.calls().split('\n').filter((l) => l.startsWith('run '));
  assert.equal(runs.length, 2);
  for (const l of runs) assert.match(l, /--label com\.docker\.compose\.project=dsh-spike/);
});

test('mux refuses without a running sandbox or node, and passes its arguments to the client', () => {
  const stopped = stub('case "$1" in version) exit 0;; inspect) echo false; exit 1;; esac; exit 0');
  assert.match(run(stopped.path, 'mux', 'hi').stderr, /spk-web is not running/);
  const d = mkdtempSync(join(tmpdir(), 'spike-node-')); dirs.push(d);
  writeFileSync(join(d, 'node'), `#!/bin/sh\necho "NODE $*" > "${d}/node.out"\n`); chmodSync(join(d, 'node'), 0o755);
  const s = stub('case "$1" in inspect) echo true;; esac; exit 0');
  const r = run(`${d}:${s.path}`, 'mux', '--session', 'abc', '--interactions', 'answer', '--answer', 'allowed-once', 'ASK: x');
  assert.equal(r.status, 0, r.stderr);
  const out = readFileSync(join(d, 'node.out'), 'utf8');
  assert.match(out, /spikes\/chat-delivery\/mux-client\.mjs --session abc --interactions answer --answer allowed-once ASK: x/);
});

test('prompt passes the text and the session to the ACP client, and down keeps volumes unless --wipe', () => {
  const s = stub('case "$1" in inspect) echo true;; esac; exit 0');
  assert.equal(run(s.path, 'prompt', '--session', 'abc-1', 'RUN: echo', 'hi').status, 0);
  const exec = s.calls().split('\n').find((l) => l.startsWith('exec '));
  assert.match(exec, /SESSION_ID=abc-1/); assert.match(exec, /TEXT=RUN: echo hi/); assert.match(exec, /spk-web node \/spike\/acp-client\.mjs/);
  const d1 = stub('exit 0'); run(d1.path, 'down'); assert.ok(!/volume rm/.test(d1.calls()), 'volumes survive a plain down');
  const d2 = stub('exit 0'); run(d2.path, 'down', '--wipe'); assert.match(d2.calls(), /volume rm spk-data spk-ws/);
  for (const c of [d1.calls(), d2.calls()]) assert.ok(!/dshcloud|dsh-ws-|dsh-data-/.test(c), 'only spk-* objects are touched');
});
