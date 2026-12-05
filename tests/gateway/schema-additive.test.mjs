// Rolling back a release (scripts/vps/deploy.sh) puts the PREVIOUS code on the NEWER database, so every schema change has to be additive: the old code must still
// be able to read and write what the new code added. This keeps it so: no table or column is dropped or renamed, new tables are created only if missing, and
// a column added to an existing table is nullable or has a default (the old code does not know to fill it in).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const files = ['gateway/src/db.js', 'llm-proxy/src/db.js'];
const text = (f) => readFileSync(fileURLToPath(new URL(`../../${f}`, import.meta.url)), 'utf8');
const sql = (src) => src.split('\n').filter((l) => !l.trim().startsWith('//')).join('\n'); // code only

test('no migration drops or renames a table or a column', () => {
  for (const f of files) assert.doesNotMatch(sql(text(f)), /\bDROP\s+(TABLE|COLUMN|INDEX)\b|\bRENAME\s+(TO|COLUMN)\b/i, `${f}: a destructive schema change breaks a rollback`);
});

test('every table is created only if it is missing, and every added column is nullable or has a default', () => {
  for (const f of files) {
    const code = sql(text(f));
    for (const m of code.matchAll(/CREATE TABLE\s+(?!IF NOT EXISTS)(\w+)/gi)) assert.fail(`${f}: CREATE TABLE ${m[1]} without IF NOT EXISTS`);
    for (const m of code.matchAll(/ALTER TABLE\s+(\w+)\s+ADD COLUMN\s+([^'`;]+)/gi)) {
      const def = m[2].trim();
      assert.ok(!/NOT NULL/i.test(def) || /DEFAULT/i.test(def), `${f}: ADD COLUMN ${def} on ${m[1]} is NOT NULL without a default: the previous release cannot insert into it`);
    }
  }
});

test('the check can fail: a destructive or default-less change is recognised', () => {
  const destructive = 'this.db.exec("ALTER TABLE users DROP COLUMN email")';
  assert.match(destructive, /\bDROP\s+(TABLE|COLUMN|INDEX)\b/i);
  const noDefault = "this.db.exec('ALTER TABLE users ADD COLUMN plan TEXT NOT NULL')";
  const m = /ALTER TABLE\s+(\w+)\s+ADD COLUMN\s+([^'`;]+)/i.exec(noDefault);
  assert.ok(/NOT NULL/i.test(m[2]) && !/DEFAULT/i.test(m[2]));
});
