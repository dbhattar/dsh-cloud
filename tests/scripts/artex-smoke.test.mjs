// scripts/artex-smoke.sh: the checks that decide whether it runs at all, and what --clean touches. A fake `docker` on PATH records every call,
// so nothing here needs a daemon. (The real run, against the Lima VM, is described in docs/research-artex.md; it needs gVisor and about 20 GB.)
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('../../scripts/artex-smoke.sh', import.meta.url));
const dirs = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

/** A directory with a fake docker. Knobs: DOCKER_DOWN=1 (info fails), RUNTIMES (json for info --format), EXISTS=1 (the container exists). */
function shim({ withDocker = true } = {}) {
  const d = mkdtempSync(join(tmpdir(), 'as-')); dirs.push(d);
  const log = join(d, 'calls');
  writeFileSync(log, '');
  for (const t of ['dirname', 'sed', 'grep']) {
    const found = spawnSync('sh', ['-c', `command -v ${t}`], { encoding: 'utf8' }).stdout.trim();
    symlinkSync(found, join(d, t));
  }
  if (withDocker) {
    writeFileSync(join(d, 'docker'), `#!/bin/sh
echo "$*" >> "${log}"
case "$1" in
  info) [ -n "$DOCKER_DOWN" ] && exit 1; if [ "$2" = --format ]; then if [ -n "$RUNTIMES" ]; then echo "$RUNTIMES"; else echo '{"runc":{},"runsc":{}}'; fi; fi; exit 0 ;;
  inspect) [ -n "$EXISTS" ] && exit 0; exit 1 ;;
  *) exit 0 ;;
esac
`);
    chmodSync(join(d, 'docker'), 0o755);
  }
  return { dir: d, calls: () => readFileSync(log, 'utf8').split('\n').filter(Boolean) };
}
const run = (s, args = [], env = {}) => spawnSync('/bin/sh', [SCRIPT, ...args], { env: { PATH: s.dir, ...env }, encoding: 'utf8' });

test('--help describes the script and exits 0; an unknown option exits 2', () => {
  const s = shim();
  const h = run(s, ['--help']);
  assert.equal(h.status, 0);
  assert.match(h.stdout, /Smoke test of the ARTEX sandbox image/);
  assert.match(h.stdout, /--keep/);
  const bad = run(s, ['--bogus']);
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /unknown option: --bogus/);
  assert.deepEqual(s.calls(), [], 'neither touched docker');
});

test('refuses clearly when docker is missing, the daemon is unreachable, or gVisor is not registered', () => {
  const none = run(shim({ withDocker: false }));
  assert.equal(none.status, 2);
  assert.match(none.stderr, /docker is not installed/);
  const down = run(shim(), [], { DOCKER_DOWN: '1' });
  assert.equal(down.status, 2);
  assert.match(down.stderr, /cannot reach a Docker daemon/);
  const s = shim();
  const noRunsc = run(s, [], { RUNTIMES: '{"runc":{}}' });
  assert.equal(noRunsc.status, 2);
  assert.match(noRunsc.stderr, /no runsc \(gVisor\) runtime/);
  assert.equal(s.calls().some((c) => c.startsWith('run ') || c.startsWith('build ') || c.startsWith('network create')), false, 'nothing was created on a daemon without gVisor');
});

test('refuses to start over a container of the same name', () => {
  const s = shim();
  const r = run(s, [], { EXISTS: '1' });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /already exists \(run with --clean first\)/);
  assert.equal(s.calls().some((c) => c.startsWith('run ') || c.startsWith('build ')), false);
});

test('--clean removes only objects named dsh-artex-smoke*, and creates nothing', () => {
  const s = shim();
  const r = run(s, ['--clean']);
  assert.equal(r.status, 0);
  const calls = s.calls().filter((c) => /^(rm|volume rm|network rm)/.test(c));
  assert.ok(calls.length >= 4, calls.join('\n'));
  for (const c of calls) assert.match(c, /dsh-artex-smoke/, c);
  assert.equal(s.calls().some((c) => /^(run|build|network create)/.test(c)), false);
});
