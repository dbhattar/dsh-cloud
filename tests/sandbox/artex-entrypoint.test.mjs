// sandbox-artex/entrypoint.sh: the supervisor that runs PostgreSQL and ARTEX in one container (docs/research-artex.md, option B).
// No Docker, no real database: stub programs stand in for initdb, postgres, pg_isready, psql, createdb and ARTEX and write what they were
// asked to do to a log, so the order of events, the arguments, the environment and the shutdown can be checked.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SCRIPT = new URL('../../sandbox-artex/entrypoint.sh', import.meta.url).pathname;

function stub(dir, name, body) {
  const p = join(dir, name);
  writeFileSync(p, `#!/bin/sh\n${body}\n`);
  chmodSync(p, 0o755);
}

/** A world of stubs. Env knobs for the stubs: PSQL_OUT (what the database lookup prints), PG_DIES_AFTER / ARTEX_DIES_AFTER (seconds), PG_NEVER_READY. */
function world() {
  const root = mkdtempSync(join(tmpdir(), 'artex-ep-'));
  const bin = join(root, 'bin');
  mkdirSync(bin);
  const log = join(root, 'log');
  writeFileSync(log, '');
  stub(bin, 'initdb', `echo "initdb $*" >> "$LOG"; d=""; while [ $# -gt 0 ]; do [ "$1" = -D ] && d=$2; shift; done; mkdir -p "$d"; echo 15 > "$d/PG_VERSION"`);
  stub(bin, 'pg_ctl', `echo "pg_ctl $*" >> "$LOG"; d=""; while [ $# -gt 0 ]; do [ "$1" = -D ] && d=$2; shift; done; kill -TERM "$(head -1 "$d/postmaster.pid")"`);
  stub(bin, 'postgres', `echo "postgres $*" >> "$LOG"; d=""; while [ $# -gt 0 ]; do [ "$1" = -D ] && d=$2; shift; done; echo $$ > "$d/postmaster.pid"
trap 'echo postgres-stopped >> "$LOG"; exit 0' TERM
n=0; while :; do sleep 0.1; n=$((n+1)); [ -n "\${PG_DIES_AFTER:-}" ] && [ $n -ge $((PG_DIES_AFTER*10)) ] && { echo postgres-died >> "$LOG"; exit 3; }; done`);
  stub(bin, 'pg_isready', `[ -z "\${PG_NEVER_READY:-}" ] && exit 0; exit 2`);
  stub(bin, 'psql', `echo "psql" >> "$LOG"; printf '%s' "\${PSQL_OUT:-}"`);
  stub(bin, 'createdb', `echo "createdb $*" >> "$LOG"`);
  stub(root, 'artex-start', `echo "artex $*" >> "$LOG"; env | grep '^ARTEX_PG_\\|^ARTEX_JWT' | sort > "$ENVFILE"
trap 'echo artex-stopped >> "$LOG"; exit 0' INT TERM
n=0; while :; do sleep 0.1; n=$((n+1)); [ -n "\${ARTEX_DIES_AFTER:-}" ] && [ $n -ge $((ARTEX_DIES_AFTER*10)) ] && { echo artex-died >> "$LOG"; exit 4; }; done`);
  return { root, bin, log, state: join(root, 'state'), env: join(root, 'artex.env'), read: () => readFileSync(log, 'utf8').split('\n').filter(Boolean) };
}

function run(w, extra = {}) {
  const child = spawn('sh', [SCRIPT], {
    env: { PATH: process.env.PATH, LOG: w.log, ENVFILE: w.env, PGBIN: w.bin, ARTEX_START: join(w.root, 'artex-start'), ARTEX_STATE_DIR: w.state, ARTEX_PG_WAIT_SECONDS: '3', ...extra },
  });
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (out += d));
  const exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })));
  return { child, exited, output: () => out };
}

const until = async (fn, ms = 8000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (fn()) return true; await new Promise((r) => setTimeout(r, 50)); }
  return false;
};

test('script parses with sh -n', () => {
  assert.equal(spawnSync('sh', ['-n', SCRIPT]).status, 0);
});

test('first start: makes the database and a private password once, starts ARTEX against it, and never prints the password', async () => {
  const w = world();
  try {
    const r = run(w);
    assert.ok(await until(() => existsSync(w.env)), 'ARTEX was started');
    const log = w.read();
    assert.match(log.find((l) => l.startsWith('initdb')), /-D .*state\/pg -U artex --auth=scram-sha-256 --pwfile=.*state\/\.pwfile/);
    assert.equal(log.filter((l) => l.startsWith('initdb')).length, 1);
    assert.ok(log.some((l) => /^postgres .*listen_addresses=127\.0\.0\.1/.test(l)), 'the database listens on the loopback address only');
    assert.ok(log.some((l) => l.startsWith('createdb')), 'the database ARTEX uses is created when it is missing');
    assert.ok(log.indexOf(log.find((l) => l.startsWith('createdb'))) < log.indexOf(log.find((l) => l.startsWith('artex'))), 'ARTEX starts after the database is ready');
    assert.match(log.find((l) => l.startsWith('artex ')), /-addr :8787 -proxy :8788/);
    const pw = readFileSync(join(w.state, 'db-password'), 'utf8');
    assert.match(pw, /^[0-9a-f]{48}$/);
    assert.equal(statSync(join(w.state, 'db-password')).mode & 0o777, 0o600, 'only its owner can read the password');
    assert.equal(existsSync(join(w.state, '.pwfile')), false, 'the temporary password file is removed after initdb');
    const env = Object.fromEntries(readFileSync(w.env, 'utf8').trim().split('\n').map((l) => l.split(/=(.*)/s).slice(0, 2)));
    assert.deepEqual([env.ARTEX_PG_HOST, env.ARTEX_PG_USER, env.ARTEX_PG_DBNAME, env.ARTEX_PG_SSLMODE], ['127.0.0.1', 'artex', 'artex', 'disable']);
    assert.equal(env.ARTEX_PG_PASSWORD, pw);
    assert.equal(env.ARTEX_JWT_KEY_DIR, join(w.state, 'keys'), 'ARTEX\'s keys are on the persisted volume');
    r.child.kill('SIGTERM');
    await r.exited;
    assert.equal(r.output().includes(pw), false, 'the password is not printed');
  } finally { rmSync(w.root, { recursive: true, force: true }); }
});

test('second start: keeps the database and the password, and does not create the database again', async () => {
  const w = world();
  try {
    const a = run(w);
    assert.ok(await until(() => existsSync(w.env)));
    a.child.kill('SIGTERM');
    await a.exited;
    const pw = readFileSync(join(w.state, 'db-password'), 'utf8');
    rmSync(w.env);
    writeFileSync(w.log, '');
    const b = run(w, { PSQL_OUT: '1' });
    assert.ok(await until(() => existsSync(w.env)));
    const log = w.read();
    assert.equal(log.some((l) => l.startsWith('initdb')), false, 'no second initdb');
    assert.equal(log.some((l) => l.startsWith('createdb')), false, 'the database exists, so it is not created');
    assert.equal(readFileSync(join(w.state, 'db-password'), 'utf8'), pw, 'same password');
    b.child.kill('SIGTERM');
    await b.exited;
  } finally { rmSync(w.root, { recursive: true, force: true }); }
});

test('a stop request stops ARTEX first, then the database, and exits 0', async () => {
  const w = world();
  try {
    const r = run(w);
    assert.ok(await until(() => existsSync(w.env)));
    r.child.kill('SIGTERM');
    const { code } = await r.exited;
    assert.equal(code, 0);
    const log = w.read();
    assert.ok(log.includes('artex-stopped') && log.includes('postgres-stopped'));
    assert.ok(log.some((l) => /^pg_ctl -D .*state\/pg stop -m fast/.test(l)), 'the database is stopped with a fast shutdown through pg_ctl');
    assert.ok(log.indexOf('artex-stopped') < log.indexOf('postgres-stopped'), 'ARTEX is stopped before the database');
  } finally { rmSync(w.root, { recursive: true, force: true }); }
});

test('if the database dies the container exits non-zero and ARTEX is stopped; the same the other way round', async () => {
  const w = world();
  try {
    const r = run(w, { PG_DIES_AFTER: '1' });
    const { code } = await r.exited;
    assert.notEqual(code, 0);
    assert.match(r.output(), /the database exited/);
    assert.ok(w.read().includes('artex-stopped'), 'ARTEX did not keep running without its database');
  } finally { rmSync(w.root, { recursive: true, force: true }); }
  const v = world();
  try {
    const r = run(v, { ARTEX_DIES_AFTER: '1' });
    const { code } = await r.exited;
    assert.notEqual(code, 0);
    assert.match(r.output(), /ARTEX exited/);
    assert.ok(v.read().includes('postgres-stopped'), 'the database is stopped cleanly when ARTEX ends');
  } finally { rmSync(v.root, { recursive: true, force: true }); }
});

test('a database that never becomes ready fails the start within the wait, and ARTEX is never started', async () => {
  const w = world();
  try {
    const r = run(w, { PG_NEVER_READY: '1', ARTEX_PG_WAIT_SECONDS: '2' });
    const { code } = await r.exited;
    assert.notEqual(code, 0);
    assert.match(r.output(), /did not become ready/);
    assert.equal(w.read().some((l) => l.startsWith('artex ')), false);
    assert.ok(w.read().includes('postgres-stopped'), 'the half-started database is stopped');
  } finally { rmSync(w.root, { recursive: true, force: true }); }
});
