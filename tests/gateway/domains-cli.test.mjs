// scripts/domains.sh runs `node src/cli.js domains ...` in the gateway container: it lists the domains accounts declared and removes one, audited,
// and refuses what does not exist. Runs the real CLI against a temporary database.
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
  const dir = mkdtempSync(join(tmpdir(), 'domains-cli-'));
  const store = new Store(join(dir, 'gateway.db'));
  const uid = store.createUser('alice@example.com', 'x');
  store.createUser('bob@example.com', 'x');
  const cli = (...args) => { const r = spawnSync(process.execPath, [CLI, ...args], { env: { ...process.env, DATA_DIR: dir }, encoding: 'utf8' }); return { code: r.status, out: r.stdout.trim(), err: r.stderr.trim() }; };
  return { dir, store, uid, cli, done: () => { store.db.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test('list shows every domain with its status, one account when asked; revoke removes it, audits once, and refuses what is not there', () => {
  const w = world();
  try {
    const d = w.store.declareDomain(w.uid, 'app.example.org');
    w.store.markDomainChecked(w.uid, d.id, true);
    w.store.declareDomain(w.uid, 'other.example.org');
    const all = w.cli('domains', 'list');
    assert.equal(all.code, 0, all.err);
    assert.match(all.out, /alice@example\.com {2}app\.example\.org {2}verified/);
    assert.match(all.out, /other\.example\.org {2}pending/);
    assert.doesNotMatch(all.out, /dsh-verify|[0-9a-f]{32}/, 'the challenge token is not printed');
    assert.match(w.cli('domains', 'list', 'bob@example.com').out, /no domains declared/);
    assert.equal(w.cli('domains', 'list', 'nobody@example.com').code, 1);
    const r = w.cli('domains', 'revoke', 'Alice@Example.com', 'APP.example.org');
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(w.store.verifiedDomainsOf(w.uid), []);
    assert.equal(w.store.queryAudit({ event: 'domain.revoke' }).length, 1);
    assert.equal(w.cli('domains', 'revoke', 'alice@example.com', 'app.example.org').code, 1, 'already gone');
    assert.equal(w.cli('domains', 'revoke', 'bob@example.com', 'other.example.org').code, 1, "not another account's domain");
    assert.equal(w.store.domainsOf(w.uid).length, 1);
    assert.equal(w.cli('domains', 'revoke', 'alice@example.com', 'not a domain').code, 2);
    assert.equal(w.cli('domains', 'revoke').code, 2);
  } finally { w.done(); }
});
