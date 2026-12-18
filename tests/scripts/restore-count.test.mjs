// scripts/restore.sh --check compares the files it restores with the count backup.sh recorded (every non-directory entry of the archive).
// A workspace with a symlink or a fifo once made a good backup fail that check ("2562 files after restore, 2563 in the backup") and stopped
// a deploy before anything changed. A stub `docker` backs the scratch volumes with plain directories and runs tar and find for real.
// No Docker needed here.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const dirs = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

function world(build) {
  const root = mkdtempSync(join(tmpdir(), 'rc-')); dirs.push(root);
  const bin = join(root, 'bin'); const vols = join(root, 'vols'); const backup = join(root, 'dsh-20260101-000000');
  for (const d of [bin, vols, join(backup, 'volumes')]) mkdirSync(d, { recursive: true });
  // volume create/rm make a directory; `run -v V:/v[:ro] IMG tar xzf - -C /v` and `... sh -c '... /v ...'` run against that directory.
  writeFileSync(join(bin, 'docker'), `#!/bin/sh
VOLS="${vols}"
case "$1" in
  info|context) exit 0 ;;
  volume) case "$2" in create) mkdir -p "$VOLS/$3" ;; rm) rm -rf "$VOLS/$3" ;; esac; exit 0 ;;
  run)
    shift; dir=""
    while [ $# -gt 0 ]; do
      case "$1" in
        -v) dir="$VOLS/\${2%%:*}"; shift 2 ;;
        --rm|-i) shift ;;
        node:*) shift; break ;;
        *) shift ;;
      esac
    done
    case "$1" in
      tar) exec tar xzf - -C "$dir" ;;
      sh) script=$(printf '%s' "$3" | sed "s#/v#$dir#g"); exec sh -c "$script" ;;
    esac
    exit 1 ;;
esac
exit 0
`);
  chmodSync(join(bin, 'docker'), 0o755);
  const src = join(root, 'src'); mkdirSync(src); build(src);
  const archive = join(backup, 'volumes', 'dsh-ws-1.tar.gz');
  spawnSync('tar', ['czf', archive, '-C', src, '.']);
  // What backup.sh writes: the number of non-directory entries in the archive.
  const listed = spawnSync('sh', ['-c', `tar tzf "${archive}" | grep -vc '/$' || true`], { encoding: 'utf8' }).stdout.trim();
  return { backup, listed: Number(listed), archive, env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, write: (n) => writeFileSync(join(backup, 'MANIFEST'), `project=dshcloud\nfiles.dsh-ws-1=${n}\n`) };
}
const check = (w) => spawnSync(join(ROOT, 'scripts', 'restore.sh'), ['--check', w.backup], { encoding: 'utf8', env: w.env });

test('a workspace holding regular files only passes the check', () => {
  const w = world((d) => { writeFileSync(join(d, 'a'), 'x'); writeFileSync(join(d, 'b'), 'y'); });
  w.write(w.listed); const r = check(w);
  assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /Restore check passed/);
});

test('symlinks and fifos in a workspace are counted on both sides, so a good backup passes', () => {
  const w = world((d) => {
    writeFileSync(join(d, 'a'), 'x'); spawnSync('ln', ['-s', 'a', join(d, 'link')]); spawnSync('ln', [join(d, 'a'), join(d, 'hard')]);
    spawnSync('mkfifo', [join(d, 'pipe')]); mkdirSync(join(d, 'sub')); spawnSync('ln', ['-s', '../a', join(d, 'sub', 'rel')]);
  });
  assert.equal(w.listed, 5, 'the archive lists the file, the symlink, the hard link entry, the fifo and the nested symlink');
  w.write(w.listed); const r = check(w);
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
});

test('a real loss is still caught: the archive holds fewer entries than the manifest says', () => {
  const w = world((d) => { writeFileSync(join(d, 'a'), 'x'); spawnSync('ln', ['-s', 'a', join(d, 'link')]); });
  w.write(w.listed + 1); const r = check(w);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /dsh-ws-1: 2 files after restore, 3 in the backup/);
});
