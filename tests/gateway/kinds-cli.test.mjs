// scripts/kinds.sh runs `node src/cli.js kinds ...` in the gateway container: it grants or revokes a kind for one account, refuses what cannot be
// granted, audits changes, and what it grants is what the store offers. Runs the real CLI against a temporary database.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store } from '../../gateway/src/db.js';

const CLI = fileURLToPath(new URL('../../gateway/src/cli.js', import.meta.url));

function world() {
  const dir = mkdtempSync(join(tmpdir(), 'kinds-cli-'));
  const store = new Store(join(dir, 'gateway.db'));
  const uid = store.createUser('alice@example.com', 'x');
  const cli = (...args) => { const r = spawnSync(process.execPath, [CLI, ...args], { env: { ...process.env, DATA_DIR: dir }, encoding: 'utf8' }); return { code: r.status, out: r.stdout.trim(), err: r.stderr.trim() }; };
  return { dir, store, uid, cli, done: () => { store.db.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test('grant and revoke change what the account may create, are audited once, and say when nothing changed', () => {
  const w = world();
  try {
    const g = w.cli('kinds', 'grant', 'Alice@Example.com', 'artex');
    assert.equal(g.code, 0, g.err);
    assert.match(g.out, /alice@example\.com may create: dsh, artex$/);
    assert.deepEqual(w.store.allowedKinds(w.uid), ['artex']);
    assert.match(w.cli('kinds', 'grant', 'alice@example.com', 'artex').out, /\(no change\)/);
    assert.match(w.cli('kinds', 'list').out, /alice@example\.com {2}artex/);
    assert.equal(w.cli('kinds', 'revoke', 'alice@example.com', 'artex').code, 0);
    assert.deepEqual(w.store.allowedKinds(w.uid), []);
    assert.match(w.cli('kinds', 'list').out, /no account has an extra kind/);
    const events = w.store.queryAudit({ event: 'kinds.', limit: 10 }).map((r) => `${r.event}:${r.detail.kind}`).sort();
    assert.deepEqual(events, ['kinds.grant:artex', 'kinds.revoke:artex'], 'the no-change grant wrote nothing');
  } finally { w.done(); }
});

test('it refuses the harness, unknown kinds, a missing account and missing arguments, changing nothing', () => {
  const w = world();
  try {
    for (const kind of ['dsh', 'nope', '__proto__', 'ARTEX']) {
      const r = w.cli('kinds', 'grant', 'alice@example.com', kind);
      assert.equal(r.code, 2, kind);
      assert.match(r.err, /not a kind that can be granted/, kind);
    }
    assert.equal(w.cli('kinds', 'grant', 'nobody@example.com', 'artex').code, 1);
    assert.equal(w.cli('kinds', 'grant', 'alice@example.com').code, 2);
    assert.deepEqual(w.store.allowedKinds(w.uid), []);
    assert.equal(w.store.queryAudit({ event: 'kinds.', limit: 10 }).length, 0);
  } finally { w.done(); }
});
