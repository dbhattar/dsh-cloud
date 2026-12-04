// What the repository's own .gitignore keeps out of git, asked of git itself (check-ignore --no-index works for files that do not exist).
// The point is the files that must never be committed: secrets, per-release image digests, built harness output.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const ignored = (path) => spawnSync('git', ['check-ignore', '--no-index', '-q', path], { cwd: ROOT }).status === 0;

test('files that must not be committed are ignored: .env, image digests, built harness output, backups', () => {
  for (const path of ['.env', '.env.production', 'images.env', 'sandbox/.harness-dist/x', 'sandbox/.harness-src/x', 'sandbox/.harness-dist.tmp/x', 'backups/dsh-20260101-000000/gateway.db', 'gateway/web/dist/index.html', 'node_modules/x']) {
    assert.ok(ignored(path), `${path} must be ignored`);
  }
});

test('files that must stay in git are not ignored: .env.example, the images workflow, and the scripts that write images.env', () => {
  for (const path of ['.env.example', '.github/workflows/images.yml', 'scripts/publish-images.sh', 'docs/deploy-images.md', 'sandbox/harness.lock']) {
    assert.ok(!ignored(path), `${path} must not be ignored`);
  }
});
