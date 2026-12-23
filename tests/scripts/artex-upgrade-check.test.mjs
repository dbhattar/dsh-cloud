// scripts/artex-upgrade-check.sh: the checks that decide whether it runs at all, and what --clean touches. A fake `docker` on PATH records every call, so
// nothing here needs a daemon. (The real run, on the Lima VM, is described in docs/research-artex.md; it needs gVisor and both images built.)
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('../../scripts/artex-upgrade-check.sh', import.meta.url));
const dirs = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

/** Knobs: DOCKER_DOWN=1 (info fails), RUNTIMES (json), MISSING=<image> (image inspect fails for it), EXISTS=1 (the container exists). */
function shim({ withDocker = true } = {}) {
  const d = mkdtempSync(join(tmpdir(), 'au-')); dirs.push(d);
  const log = join(d, 'calls');
  writeFileSync(log, '');
  for (const t of ['dirname', 'sed', 'grep']) symlinkSync(spawnSync('sh', ['-c', `command -v ${t}`], { encoding: 'utf8' }).stdout.trim(), join(d, t));
  if (withDocker) {
    writeFileSync(join(d, 'docker'), `#!/bin/sh
echo "$*" >> "${log}"
case "$1" in
  info) [ -n "$DOCKER_DOWN" ] && exit 1; if [ "$2" = --format ]; then if [ -n "$RUNTIMES" ]; then echo "$RUNTIMES"; else echo '{"runc":{},"runsc":{}}'; fi; fi; exit 0 ;;
  image) [ "$3" = "$MISSING" ] && exit 1; exit 0 ;;
  inspect) [ -n "$EXISTS" ] && exit 0; exit 1 ;;
  *) exit 0 ;;
esac
`);
    chmodSync(join(d, 'docker'), 0o755);
  }
  return { dir: d, calls: () => readFileSync(log, 'utf8').split('\n').filter(Boolean) };
}
const run = (s, args = [], env = {}) => spawnSync('/bin/sh', [SCRIPT, ...args], { env: { PATH: s.dir, ...env }, encoding: 'utf8' });
const created = (s) => s.calls().some((c) => /^(run|build|network create)/.test(c));

test('--help describes the script and exits 0; no arguments or one image exits 2; none of them touch docker', () => {
  const s = shim();
  const h = run(s, ['--help']);
  assert.equal(h.status, 0);
  assert.match(h.stdout, /OLD_IMAGE NEW_IMAGE/);
  assert.equal(run(s, []).status, 2);
  assert.equal(run(s, ['only-one']).status, 2);
  assert.deepEqual(s.calls(), []);
});

test('refuses clearly when docker is missing, the daemon is unreachable, gVisor is not registered, an image is missing, or the container exists', () => {
  assert.match(run(shim({ withDocker: false }), ['a', 'b']).stderr, /docker is not installed/);
  assert.match(run(shim(), ['a', 'b'], { DOCKER_DOWN: '1' }).stderr, /cannot reach a Docker daemon/);
  const g = shim();
  const noRunsc = run(g, ['a', 'b'], { RUNTIMES: '{"runc":{}}' });
  assert.equal(noRunsc.status, 2);
  assert.match(noRunsc.stderr, /no runsc/);
  const m = shim();
  const missing = run(m, ['old:1', 'new:2'], { MISSING: 'new:2' });
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /no image new:2 here/);
  const e = shim();
  const exists = run(e, ['a', 'b'], { EXISTS: '1' });
  assert.equal(exists.status, 2);
  assert.match(exists.stderr, /already exists \(run with --clean first\)/);
  for (const s of [g, m, e]) assert.equal(created(s), false, 'nothing was created after a refusal');
});

test('--clean removes only objects named dsh-artex-upgrade*, and creates nothing', () => {
  const s = shim();
  const r = run(s, ['--clean']);
  assert.equal(r.status, 0);
  const calls = s.calls().filter((c) => /^(rm|volume rm|network rm)/.test(c));
  assert.ok(calls.length >= 4, calls.join('\n'));
  for (const c of calls) assert.match(c, /dsh-artex-upgrade/, c);
  assert.equal(created(s), false);
});
