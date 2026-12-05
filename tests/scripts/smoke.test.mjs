// scripts/smoke.sh, the check CI runs from outside after a deploy: each of its four checks passes and fails for the right reason, retries only the first,
// refuses bad input, and never turns certificate checking off. A stub `curl` answers by URL; nothing touches the network.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('../../scripts/smoke.sh', import.meta.url));
const dirs = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

// What a healthy deployment answers, per request; STUB_* variables change one answer.
const CURL = `#!/bin/sh
echo "$*" >> "$STUB_CALLS"
last=""; for a; do last="$a"; done
case "$*" in
  *remote.mux*) printf '%s' "\${STUB_WS:-401}" ;;
  *" -sSI "*|*"-sSI "*) printf 'HTTP/2 200\\r\\ncontent-type: text/html\\r\\n'; [ "\${STUB_NO_HSTS:-}" = 1 ] || printf 'strict-transport-security: max-age=31536000\\r\\n' ;;
  *http://*) printf '%s' "\${STUB_REDIRECT:-301|https://cloud.example.com/}" ;;
  *healthz*) n=$(cat "$STUB_COUNT" 2>/dev/null || echo 0); n=$((n + 1)); echo $n > "$STUB_COUNT"
             if [ "$n" -le "\${STUB_HEALTH_FAILS:-0}" ]; then printf '%s' "\${STUB_HEALTH_BAD:-000}"; else printf '%s' "\${STUB_HEALTH:-200}"; fi ;;
esac
exit 0
`;

function run(args, env = {}) {
  const d = mkdtempSync(join(tmpdir(), 'smoke-')); dirs.push(d);
  writeFileSync(join(d, 'curl'), CURL); chmodSync(join(d, 'curl'), 0o755);
  const calls = join(d, 'calls');
  const r = spawnSync('sh', [SCRIPT, ...args], { encoding: 'utf8', env: { PATH: `${d}:${process.env.PATH}`, STUB_CALLS: calls, STUB_COUNT: join(d, 'count'), ...env } });
  return { ...r, calls: existsSync(calls) ? readFileSync(calls, 'utf8').split('\n').filter(Boolean) : [], out: r.stdout + r.stderr };
}
const OK = ['--domain', 'cloud.example.com', '--tries', '3', '--pause', '0'];

test('a healthy deployment passes all four checks (exit 0), over HTTPS with the certificate verified', () => {
  const r = run(OK);
  assert.equal(r.status, 0, r.out);
  assert.equal((r.stdout.match(/^PASS /gm) ?? []).length, 4);
  assert.match(r.stdout, /all checks passed/);
  assert.equal(r.calls.filter((c) => c.includes('healthz')).length, 1, 'a healthy site is asked once, not retried');
  assert.ok(!r.calls.some((c) => /(^| )(-k|--insecure)( |$)/.test(c)), 'never -k');
  assert.ok(r.calls.every((c) => !/Authorization|Cookie|--user| -u /i.test(c)), 'sends no credentials');
});

test('each check fails for its own reason and the exit code is 1', () => {
  const cases = [
    ['health not 200', { STUB_HEALTH: '502' }, /FAIL .*healthz answered '502'/],
    ['no connection or a bad certificate', { STUB_HEALTH: '000' }, /FAIL .*healthz answered '000'/],
    ['http does not redirect', { STUB_REDIRECT: '200|' }, /FAIL .*did not redirect/],
    ['redirect to another host', { STUB_REDIRECT: '301|https://evil.example/' }, /FAIL .*did not redirect/],
    ['redirect to plain http', { STUB_REDIRECT: '301|http://cloud.example.com/' }, /FAIL .*did not redirect/],
    ['no HSTS', { STUB_NO_HSTS: '1' }, /FAIL .*no Strict-Transport-Security/],
    ['websocket not refused with 401 (a broken proxy)', { STUB_WS: '502' }, /FAIL .*WebSocket .*'502'/],
    ['websocket let in without a session', { STUB_WS: '101' }, /FAIL .*WebSocket .*'101'/],
  ];
  for (const [what, env, re] of cases) {
    const r = run(OK, env);
    assert.equal(r.status, 1, `${what}: ${r.out}`);
    assert.match(r.out, re, what);
    assert.equal((r.stdout.match(/^PASS /gm) ?? []).length, 3, `${what}: exactly one check fails`);
  }
});

test('only the health check is retried: a certificate that arrives late passes, one that never does fails after --tries', () => {
  const late = run(OK, { STUB_HEALTH_FAILS: '2' });
  assert.equal(late.status, 0, late.out);
  assert.equal(late.calls.filter((c) => c.includes('healthz')).length, 3, 'two failures, then the success');
  const never = run(OK, { STUB_HEALTH_FAILS: '99' });
  assert.equal(never.status, 1);
  assert.match(never.out, /after 3 tries/);
  assert.equal(never.calls.filter((c) => c.includes('healthz')).length, 3);
  assert.equal(never.calls.filter((c) => c.includes('remote.mux')).length, 1, 'the other checks ran once');
});

test('bad input exits 2 before any request: no domain, a scheme, a path, capitals, a line break, non-numeric retries, unknown options', () => {
  for (const args of [[], ['--domain'], ['--domain', 'https://cloud.example.com'], ['--domain', 'cloud.example.com/path'], ['--domain', 'Cloud.Example.com'], ['--domain', 'cloud.example.com\nevil.example'],
    ['--domain', 'localhost'], [...OK.slice(0, 2), '--tries', 'x'], [...OK.slice(0, 2), '--pause', '-1'], ['--bogus']]) {
    const r = run(args);
    assert.equal(r.status, 2, JSON.stringify(args));
    assert.deepEqual(r.calls, [], `${JSON.stringify(args)}: no request was made`);
  }
  assert.equal(run(['--help']).status, 0);
});

test('the script has no way to skip certificate checking', () => {
  const code = readFileSync(SCRIPT, 'utf8').split('\n').filter((l) => !l.trim().startsWith('#')).map((l) => l.replace(/\s#.*$/, '')).join('\n');
  assert.doesNotMatch(code, /(^|\s)(-k|--insecure|--cacert|--proxy-insecure)(\s|$)/);
});
