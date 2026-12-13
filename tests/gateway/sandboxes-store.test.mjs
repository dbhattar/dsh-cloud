// Several sandboxes per account (docs/plan-multi-sandbox.md), part 1: the data. A user's first sandbox keeps the user's id, so nothing that
// exists today is renamed; further sandboxes get ids that are never reused. No Docker, no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { FIRST_EXTRA_SANDBOX_ID, SANDBOX_NAME_MAX, SandboxError, Store, cleanSandboxName } from '../../gateway/src/db.js';

const mk = (n = 2) => {
  const s = new Store(':memory:');
  const ids = Array.from({ length: n }, (_, i) => s.createUser(`u${i + 1}@example.com`, 'hash'));
  return { s, ids };
};
const refused = (fn, code) => assert.throws(fn, (e) => e instanceof SandboxError && e.code === code, code);

test('a new account gets its original sandbox: same id as the user, same volume key, named Workspace', () => {
  const { s, ids } = mk(2);
  for (const id of ids) {
    const [sb, ...rest] = s.sandboxesOf(id);
    assert.equal(rest.length, 0);
    assert.equal(sb.id, id, 'the id the runner, the volumes and the old releases use for this account');
    assert.equal(sb.userId, id);
    assert.equal(sb.original, true);
    assert.equal(sb.name, 'Workspace');
    assert.equal(sb.kind, 'dsh');
    assert.equal(sb.volKey, s.volumeKey(id), 'the same key the account always had, so its volumes keep their names');
    assert.match(sb.volKey, /^[0-9a-f]{16}$/);
  }
});

test('migration: accounts that exist before sandboxes get an original sandbox with the same id and key (or none), and a second start changes nothing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sbx-store-'));
  try {
    const file = join(dir, 'gateway.db');
    const first = new Store(file);
    const a = first.createUser('old1@example.com', 'h'); // pretend: an account from before volume keys (NULL key)
    const b = first.createUser('old2@example.com', 'h'); // and one with a key
    first.db.prepare('UPDATE users SET vol_key = NULL WHERE id = ?').run(a);
    const keyB = first.volumeKey(b);
    first.db.exec('DROP TABLE sandboxes'); // the database as the release before this one left it
    first.db.exec('DROP TABLE sandbox_seq');
    first.db.exec('ALTER TABLE users DROP COLUMN active_sandbox_id');
    first.db.close();

    const upgraded = new Store(file);
    const [sa] = upgraded.sandboxesOf(a);
    const [sb] = upgraded.sandboxesOf(b);
    assert.deepEqual([sa.id, sa.userId, sa.original, sa.volKey, sa.name], [a, a, true, '', 'Workspace'], 'a keyless account stays keyless: its volumes keep the old names');
    assert.deepEqual([sb.id, sb.volKey], [b, keyB]);
    assert.equal(upgraded.activeSandboxId(a), a, 'no choice stored: the original one is active');
    const before = JSON.stringify([upgraded.sandboxesOf(a), upgraded.sandboxesOf(b)]);
    upgraded.db.close();
    const again = new Store(file);
    assert.equal(JSON.stringify([again.sandboxesOf(a), again.sandboxesOf(b)]), before, 'running the migration again is a no-op');
    assert.equal(again.db.prepare('SELECT COUNT(*) AS n FROM sandboxes').get().n, 2);
    again.db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('rollback compatibility: an account the previous release created (no sandbox row) gets one at the next start; extras do not disturb the old queries', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sbx-store-'));
  try {
    const file = join(dir, 'gateway.db');
    const s = new Store(file);
    const u = s.createUser('a@example.com', 'h');
    const extra = s.createSandbox(u, { name: 'Client A' });
    // What the previous release does: it knows only users, and inserts an account without a sandbox row or the new column.
    s.db.prepare('INSERT INTO users (email, pw_hash, created_at, vol_key) VALUES (?, ?, ?, ?)').run('old@example.com', 'h', Date.now(), 'abcdabcdabcdabcd');
    assert.equal(s.volumeKey(u), s.sandboxesOf(u)[0].volKey, 'the old per-account key lookup still answers');
    s.db.close();
    const next = new Store(file);
    const old = next.userByEmail('old@example.com');
    assert.deepEqual(next.sandboxesOf(Number(old.id)).map((x) => [x.id, x.volKey]), [[Number(old.id), 'abcdabcdabcdabcd']]);
    assert.equal(next.sandbox(extra.id).name, 'Client A', 'the extra sandbox survives');
    next.db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a failed sandbox insert leaves no half-made account (the account and its sandbox are one step)', () => {
  const { s } = mk(1);
  s.db.prepare("INSERT INTO sandboxes (id, user_id, name, kind, vol_key, created_at) VALUES (2, 1, 'squatter', 'dsh', 'k', 0)").run(); // id 2 is the next account's
  assert.throws(() => s.createUser('next@example.com', 'h'), /constraint|UNIQUE|PRIMARY/i);
  assert.equal(s.userByEmail('next@example.com'), undefined, 'no account without its sandbox');
  s.db.exec('DELETE FROM sandboxes WHERE id = 2');
  assert.ok(s.createUser('next@example.com', 'h') > 0, 'and the store still works');
  // The same inside an invite redemption, which runs in its own transaction.
  const t = new Store(':memory:');
  t.createUser('one@example.com', 'h');
  const code = t.createInvite({ note: '' });
  assert.equal(t.inviteStatus(code), 'valid', 'the invite exists before the attempt');
  t.db.prepare("INSERT INTO sandboxes (id, user_id, name, kind, vol_key, created_at) VALUES (2, 1, 'squatter', 'dsh', 'k', 0)").run();
  assert.throws(() => t.createUserWithInvite('two@example.com', 'h', code), /constraint|UNIQUE|PRIMARY/i);
  assert.equal(t.userByEmail('two@example.com'), undefined);
  assert.equal(t.inviteStatus(code), 'valid', 'the invite is not used up by the failed sign-up');
});

test('further sandboxes: ids start at a million, only go up, and are never reused after a delete; each has its own new volume key', () => {
  const { s, ids } = mk(2);
  const [u1, u2] = ids;
  const a = s.createSandbox(u1, { name: 'Client A' });
  const b = s.createSandbox(u2, { name: 'Client A' }); // another account may use the same name
  const c = s.createSandbox(u1, { name: 'Client B' });
  assert.ok(a.id > FIRST_EXTRA_SANDBOX_ID && b.id > a.id && c.id > b.id, `${a.id} ${b.id} ${c.id}`);
  assert.equal(a.id, FIRST_EXTRA_SANDBOX_ID + 1);
  assert.equal(a.original, false);
  assert.equal(a.kind, 'dsh');
  assert.equal(new Set([a.volKey, b.volKey, c.volKey, ...ids.map((i) => s.volumeKey(i))]).size, 5, 'every sandbox has its own key');
  assert.ok([a, b, c].every((x) => /^[0-9a-f]{16}$/.test(x.volKey)));
  s.deleteSandbox(u1, c.id);
  const d = s.createSandbox(u1, { name: 'Client C' });
  assert.ok(d.id > c.id, `a deleted sandbox's id (${c.id}) is not handed out again (${d.id}): a new one never meets the old one's volumes`);
  assert.deepEqual(s.sandboxesOf(u1).map((x) => x.name), ['Workspace', 'Client A', 'Client C'], 'oldest first');
  assert.deepEqual(s.sandboxesOf(u2).map((x) => x.name), ['Workspace', 'Client A'], 'one account never sees another\'s sandboxes');
  assert.equal(s.ownerOfSandbox(a.id), u1);
  assert.equal(s.ownerOfSandbox(b.id), u2);
  assert.equal(s.ownerOfSandbox(999), null);
  assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM sandbox_seq').get().n, 0, 'the counter table does not grow');
});

test('names: trimmed, spaces collapsed, 1 to 60 characters, no control characters, unique per account without regard to case', () => {
  assert.equal(cleanSandboxName('  Acme   Corp  '), 'Acme Corp');
  assert.equal(cleanSandboxName('x'.repeat(SANDBOX_NAME_MAX)), 'x'.repeat(SANDBOX_NAME_MAX));
  assert.equal(cleanSandboxName('a\nb\t c'), 'a b c', 'whitespace of any kind, a pasted line break included, becomes one space');
  for (const bad of ['', '   ', 'x'.repeat(SANDBOX_NAME_MAX + 1), 'a\u0000b', 'a\u0007b', 'a\u0085b', 'a\u007fb', null, undefined, 42, {}]) assert.equal(cleanSandboxName(bad), null, JSON.stringify(bad));
  const { s, ids } = mk(2);
  const [u1, u2] = ids;
  s.createSandbox(u1, { name: 'Acme' });
  refused(() => s.createSandbox(u1, { name: 'acme' }), 'name_taken');
  refused(() => s.createSandbox(u1, { name: ' ACME ' }), 'name_taken');
  refused(() => s.createSandbox(u1, { name: 'workspace' }), 'name_taken'); // the original one counts
  refused(() => s.createSandbox(u1, { name: '' }), 'invalid_name');
  refused(() => s.createSandbox(u1, { name: 'a\u0007' }), 'invalid_name');
  assert.ok(s.createSandbox(u2, { name: 'Acme' }), 'another account may');
  refused(() => s.createSandbox(999, { name: 'Nobody' }), 'not_found');
  assert.equal(s.sandboxesOf(u1).length, 2, 'refused names created nothing');
});

test('rename: only the owner, same rules, and a sandbox may keep its own name in another case', () => {
  const { s, ids } = mk(2);
  const [u1, u2] = ids;
  const a = s.createSandbox(u1, { name: 'Acme' });
  assert.equal(s.renameSandbox(u1, a.id, 'ACME').name, 'ACME', 'its own name in a different case is fine');
  assert.equal(s.renameSandbox(u1, a.id, '  Beta  ').name, 'Beta');
  refused(() => s.renameSandbox(u1, a.id, 'workspace'), 'name_taken');
  refused(() => s.renameSandbox(u1, a.id, ''), 'invalid_name');
  refused(() => s.renameSandbox(u2, a.id, 'Mine'), 'not_found');
  refused(() => s.renameSandbox(u1, 12345, 'Nope'), 'not_found');
  assert.equal(s.sandbox(a.id).name, 'Beta');
});

test('active sandbox: defaults to the oldest, can be set to one of your own only, and moves on when the active one is deleted', () => {
  const { s, ids } = mk(2);
  const [u1, u2] = ids;
  const a = s.createSandbox(u1, { name: 'A' });
  const b = s.createSandbox(u1, { name: 'B' });
  assert.equal(s.activeSandboxId(u1), u1, 'nothing chosen: the original');
  assert.equal(s.setActiveSandbox(u1, b.id), b.id);
  assert.equal(s.activeSandboxId(u1), b.id);
  refused(() => s.setActiveSandbox(u1, s.sandboxesOf(u2)[0].id), 'not_found');
  refused(() => s.setActiveSandbox(u1, 424242), 'not_found');
  assert.equal(s.activeSandboxId(u1), b.id, 'a refused choice changes nothing');
  assert.equal(s.deleteSandbox(u1, a.id), b.id, 'deleting one that is not active leaves the choice');
  assert.equal(s.deleteSandbox(u1, b.id), u1, 'deleting the active one falls back to the oldest left');
  assert.equal(s.activeSandboxId(u1), u1);
  assert.equal(s.activeSandboxId(u2), u2, 'the other account was never touched');
  s.db.prepare('UPDATE users SET active_sandbox_id = ? WHERE id = ?').run(s.sandboxesOf(u2)[0].id, u1); // a stored pointer into another account is ignored
  assert.equal(s.activeSandboxId(u1), u1);
  assert.equal(s.activeSandboxId(31337), null, 'no such account, no sandbox');
});

test('delete: only the owner, never the only sandbox of an account, and the original can go once there is another', () => {
  const { s, ids } = mk(2);
  const [u1, u2] = ids;
  refused(() => s.deleteSandbox(u1, u1), 'last_sandbox');
  const a = s.createSandbox(u1, { name: 'A' });
  refused(() => s.deleteSandbox(u2, a.id), 'not_found');
  refused(() => s.deleteSandbox(u1, 777), 'not_found');
  assert.equal(s.deleteSandbox(u1, u1), a.id, 'the original may be deleted when it is not the last');
  assert.deepEqual(s.sandboxesOf(u1).map((x) => x.id), [a.id]);
  refused(() => s.deleteSandbox(u1, a.id), 'last_sandbox');
  assert.equal(s.sandboxesOf(u2).length, 1);
});

test('deleting the original sandbox is permanent: the next start does not bring it back', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sbx-del-'));
  try {
    const file = join(dir, 'gw.db');
    const a = new Store(file);
    const u = { id: a.createUser('del@example.com', 'h') };
    const extra = a.createSandbox(u.id, { name: 'Second' });
    a.deleteSandbox(u.id, u.id); // the original (its id is the account's)
    assert.deepEqual(a.sandboxesOf(u.id).map((s) => s.id), [extra.id]);
    assert.equal(a.activeSandboxId(u.id), extra.id);
    const b = new Store(file); // a gateway restart runs the backfill again
    assert.deepEqual(b.sandboxesOf(u.id).map((s) => s.id), [extra.id], 'the backfill must only give a sandbox to an account that has none');
    assert.equal(b.ownerOfSandbox(u.id), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
