// scripts/egress-scope.sh: it edits one line of the env file, validates with the proxy's own rules, and applies by recreating the proxy.
// A stub `docker`; the real Node runs the entry check. No Docker needed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('../../scripts/egress-scope.sh', import.meta.url));
const OTHER = ['UPSTREAM_API_KEY=sk-not-a-real-key-0123456789', 'LLM_ADMIN_SECRET=abc123', '# a comment that must survive', 'IDLE_SECONDS=900', ''];

function setup({ envFile = OTHER.join('\n'), running = '', artexProxies = 1 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'egress-scope-'));
  const env = join(dir, 'env');
  if (envFile !== null) writeFileSync(env, envFile);
  const log = join(dir, 'calls.log');
  writeFileSync(
    join(dir, 'docker'),
    `#!/bin/sh
echo "$*" >> "${log}"
case "$*" in
  *"ps -q --filter label=dsh-cloud.egress-for"*) ${artexProxies === 0 ? ':' : `printf '${Array.from({ length: artexProxies }, (_, i) => `abc12${i}`).join('\\n')}\\n'`} ;;
  *"ps -q egress-proxy"*) echo abc123 ;;
  "inspect "*abc121*) printf 'EGRESS_ALLOW_HOSTS=stale.example.org\\n' ;;
  "inspect "*) printf 'PATH=/bin\\n${running ? `EGRESS_ALLOW_HOSTS=${running}\\n` : ''}ALLOWED_PORTS=80,443\\n' ;;
esac
`,
  );
  chmodSync(join(dir, 'docker'), 0o755);
  const calls = () => { try { return readFileSync(log, 'utf8').trim().split('\n'); } catch { return []; } };
  const run = (...args) => {
    const r = spawnSync('sh', [SCRIPT, ...args], { encoding: 'utf8', env: { PATH: `${dir}:${process.env.PATH}`, HOME: process.env.HOME, DSH_ENV_FILE: env } });
    return { status: r.status, out: r.stdout, err: r.stderr, calls: calls(), env: () => readFileSync(env, 'utf8') };
  };
  return { run, env: () => readFileSync(env, 'utf8') };
}

test('help prints the usage only; no mode, an unknown option and a missing env file are refused', () => {
  const s = setup();
  const h = s.run('--help');
  assert.equal(h.status, 0);
  assert.match(h.out, /Show or change which sites/);
  assert.ok(!/set -eu/.test(h.out));
  assert.equal(s.run().status, 2);
  assert.equal(s.run('--nope').status, 2);
  assert.equal(s.run('--set').status, 2, '--set needs a list');
  const none = setup({ envFile: null }).run('--show');
  assert.equal(none.status, 1);
  assert.match(none.err, /no env file/);
});

test('--set: validates with the proxy\'s rules, writes only its own line, keeps everything else byte for byte, and recreates the proxy', () => {
  const s = setup();
  const r = s.run('--set', ' Staging.Example.org, *.api.example.org ');
  assert.equal(r.status, 0, r.err);
  const lines = s.env().split('\n');
  assert.ok(lines.includes('EGRESS_ALLOW_HOSTS=Staging.Example.org,*.api.example.org'), 'spaces removed; the proxy lower-cases on read');
  for (const keep of OTHER.filter(Boolean)) assert.ok(lines.includes(keep), `kept: ${keep}`);
  assert.match(r.out, /scoped: Staging\.Example\.org,\*\.api\.example\.org \(plus the base list\)/);
  assert.ok(!r.out.includes('sk-not-a-real-key'), 'other lines of the env file are never printed');
  assert.ok(r.calls.some((c) => /^compose --env-file .* -f infra\/docker-compose\.gateway\.yml up -d --no-deps --force-recreate egress-proxy$/.test(c)));
  assert.match(r.out, /applied/);
});

test('--set again replaces the line instead of adding a second one', () => {
  const s = setup({ envFile: `${OTHER.join('\n')}EGRESS_ALLOW_HOSTS=old.example.org\n` });
  assert.equal(s.run('--set', 'new.example.org', '--no-apply').status, 0);
  const matches = s.env().split('\n').filter((l) => l.startsWith('EGRESS_ALLOW_HOSTS='));
  assert.deepEqual(matches, ['EGRESS_ALLOW_HOSTS=new.example.org']);
});

test('--set refuses a bad list and changes nothing: wildcards that are too broad, URLs, ports, empty', () => {
  for (const bad of ['*.com', 'https://example.org', 'example.org:443', 'localhost', 'a b', '*', ' , ']) {
    const s = setup();
    const before = s.env();
    const r = s.run('--set', bad);
    assert.notEqual(r.status, 0, bad);
    assert.equal(s.env(), before, `unchanged for ${JSON.stringify(bad)}`);
    assert.deepEqual(r.calls.filter((c) => c.includes('up -d')), [], 'nothing was recreated');
  }
  assert.match(setup().run('--set', '*.com').err, /EGRESS_ALLOW_HOSTS: "\*\.com" is not usable/);
});

test('--no-apply edits the file and does not touch Docker; --clear removes only the scope line and recreates the proxy', () => {
  const s = setup({ envFile: `${OTHER.join('\n')}EGRESS_ALLOW_HOSTS=a.example.org\n` });
  const n = s.run('--set', 'b.example.org', '--no-apply');
  assert.deepEqual(n.calls, []);
  assert.match(n.out, /not applied/);
  const c = s.run('--clear');
  assert.equal(c.status, 0, c.err);
  assert.ok(!s.env().includes('EGRESS_ALLOW_HOSTS'));
  for (const keep of OTHER.filter(Boolean)) assert.ok(s.env().includes(keep));
  assert.match(c.out, /open: any public host/);
  assert.ok(c.calls.some((x) => x.includes('--force-recreate egress-proxy')));
});

test('--show reports the file and the running proxy, and says when they differ', () => {
  const same = setup({ envFile: 'EGRESS_ALLOW_HOSTS=a.example.org\n', running: 'a.example.org' }).run('--show');
  assert.match(same.out, /env file .*: scoped: a\.example\.org/);
  assert.match(same.out, /running egress proxy: scoped: a\.example\.org/);
  assert.ok(!/differ/.test(same.out));
  const differ = setup({ envFile: 'EGRESS_ALLOW_HOSTS=b.example.org\n', running: 'a.example.org' }).run('--show');
  assert.match(differ.out, /note: they differ/);
  const open = setup({ envFile: 'IDLE_SECONDS=1\n', running: '' }).run('--show');
  assert.match(open.out, /env file .*: open/);
  assert.match(open.out, /running egress proxy: open/);
  assert.deepEqual(open.calls.filter((c) => c.includes('up -d')), []);
});

// ---- --artex: the ARTEX sandboxes' own proxy (strict: an empty list means no scan target) ----
test('--artex --set writes ARTEX_EGRESS_ALLOW_HOSTS only (never the main proxy\'s line), validates the same way, and restarts the runner, which replaces the ARTEX proxies', () => {
  const s = setup({ envFile: [...OTHER, 'EGRESS_ALLOW_HOSTS=main.example.org', ''].join('\n') });
  const r = s.run('--artex', '--set', ' Target.Example.org, *.lab.example.net ');
  assert.equal(r.status, 0, r.err);
  const lines = s.env().split('\n');
  assert.ok(lines.includes('ARTEX_EGRESS_ALLOW_HOSTS=Target.Example.org,*.lab.example.net'));
  assert.ok(lines.includes('EGRESS_ALLOW_HOSTS=main.example.org'), 'the main proxy\'s scope is untouched');
  for (const keep of OTHER.filter(Boolean)) assert.ok(lines.includes(keep), `kept: ${keep}`);
  assert.ok(r.calls.some((c) => /up -d --no-deps --force-recreate sandbox-runner$/.test(c)), 'the runner is restarted: it makes and replaces the ARTEX proxies');
  assert.ok(!r.calls.some((c) => /force-recreate egress-proxy/.test(c)), 'the main proxy is not recreated, and there is no shared ARTEX proxy service any more');
  assert.match(r.out, /the runner was restarted; it replaces each ARTEX sandbox's egress proxy/);
  assert.equal(s.run('--artex', '--set', 'a.example.org').env().split('\n').filter((l) => l.startsWith('ARTEX_EGRESS_ALLOW_HOSTS=')).length, 1, 'a second --set replaces, not adds');
});

test('--artex refuses the same bad lists, naming the ARTEX setting, and changes nothing', () => {
  const s = setup();
  const before = s.env();
  for (const bad of ['*.com', 'http://example.com', 'example.com:8080', 'localhost', ' , ']) {
    const r = s.run('--artex', '--set', bad);
    assert.notEqual(r.status, 0, bad);
    assert.match(r.err, /ARTEX_EGRESS_ALLOW_HOSTS|no hosts/, bad);
    assert.equal(s.env(), before, bad);
  }
});

test('--artex --clear removes only its own line and says what empty means: no scan target, not any public host', () => {
  const s = setup({ envFile: 'ARTEX_EGRESS_ALLOW_HOSTS=a.example.org\nEGRESS_ALLOW_HOSTS=main.example.org\nIDLE_SECONDS=1\n' });
  const r = s.run('--artex', '--clear');
  assert.equal(r.status, 0, r.err);
  assert.equal(s.env(), 'EGRESS_ALLOW_HOSTS=main.example.org\nIDLE_SECONDS=1\n');
  assert.match(r.out, /strict: no scan target, the base list only/);
  assert.ok(!/open: any public host/.test(r.out));
});

test('--artex --show reads its own setting and its own running proxy, and says when they differ', () => {
  const same = setup({ envFile: 'ARTEX_EGRESS_ALLOW_HOSTS=a.example.org\nEGRESS_ALLOW_HOSTS=other.example.org\n', running: 'a.example.org' }).run('--artex', '--show');
  assert.match(same.out, /env file .*: scoped: a\.example\.org/);
  assert.match(same.out, /running ARTEX egress proxies \(1\): scoped: a\.example\.org/);
  assert.ok(same.calls.some((c) => /ps -q --filter label=dsh-cloud\.egress-for$/.test(c)), 'it asked for the ARTEX proxies by their label');
  const empty = setup({ envFile: 'IDLE_SECONDS=1\n', running: '' }).run('--artex', '--show');
  assert.match(empty.out, /env file .*: strict: no scan target/);
  assert.match(empty.out, /running ARTEX egress proxies \(1\): strict/);
  assert.match(setup({ envFile: 'ARTEX_EGRESS_ALLOW_HOSTS=b.example.org\n', running: 'a.example.org' }).run('--artex', '--show').out, /note: they differ; run scripts\/egress-scope\.sh --artex --set/);
});

// ---- PENTEST_TARGET_HOST is always allowed on the ARTEX proxy (infra/docker-compose.gateway.yml) ----
test('--artex --show counts PENTEST_TARGET_HOST in: no false "they differ" when the running proxy has it, and a real one when it does not', () => {
  const env = 'PENTEST_TARGET_HOST=t.example.org\nARTEX_EGRESS_ALLOW_HOSTS=a.example.org\nEGRESS_ALLOW_HOSTS=main.example.org\n';
  const same = setup({ envFile: env, running: 't.example.org,a.example.org' }).run('--artex', '--show');
  assert.match(same.out, /env file .*: scoped: t\.example\.org,a\.example\.org/);
  assert.match(same.out, /includes PENTEST_TARGET_HOST t\.example\.org, which the ARTEX proxy always allows/);
  assert.match(same.out, /running ARTEX egress proxies \(1\): scoped: t\.example\.org,a\.example\.org/);
  assert.doesNotMatch(same.out, /they differ/);
  const onlyPentest = setup({ envFile: 'PENTEST_TARGET_HOST=t.example.org\n', running: 't.example.org,' }).run('--artex', '--show');
  assert.match(onlyPentest.out, /env file .*: scoped: t\.example\.org/); assert.doesNotMatch(onlyPentest.out, /they differ/, 'a trailing comma from compose is not a difference');
  assert.match(setup({ envFile: env, running: 'a.example.org' }).run('--artex', '--show').out, /they differ/, 'an old proxy without the target is still reported');
  assert.doesNotMatch(setup({ envFile: 'ARTEX_EGRESS_ALLOW_HOSTS=a.example.org\n', running: 'a.example.org' }).run('--artex', '--show').out, /PENTEST_TARGET_HOST/, 'nothing to say when it is not set');
});

test('--artex --clear leaves PENTEST_TARGET_HOST allowed and says so; the main proxy ignores PENTEST_TARGET_HOST', () => {
  const s = setup({ envFile: 'PENTEST_TARGET_HOST=t.example.org\nARTEX_EGRESS_ALLOW_HOSTS=a.example.org\n' });
  const r = s.run('--artex', '--clear');
  assert.equal(r.status, 0, r.err);
  assert.equal(s.env(), 'PENTEST_TARGET_HOST=t.example.org\n', 'only the ARTEX list line is removed');
  assert.match(r.out, /scoped: t\.example\.org/); assert.doesNotMatch(r.out, /strict: no scan target/);
  const main = setup({ envFile: 'PENTEST_TARGET_HOST=t.example.org\n', running: '' }).run('--show');
  assert.match(main.out, /env file .*: open: any public host/, 'the main proxy is not narrowed or widened by it');
});

test('--artex --show: with no ARTEX proxy running it says so, and with proxies that disagree it says that instead of picking one', () => {
  const none = setup({ envFile: 'ARTEX_EGRESS_ALLOW_HOSTS=a.example.org\n', artexProxies: 0 }).run('--artex', '--show');
  assert.equal(none.status, 0);
  assert.match(none.out, /running ARTEX egress proxies: none/);
  assert.doesNotMatch(none.out, /they differ/, 'nothing running is not a difference');
  const mixed = setup({ envFile: 'ARTEX_EGRESS_ALLOW_HOSTS=a.example.org\n', running: 'a.example.org', artexProxies: 2 }).run('--artex', '--show');
  assert.match(mixed.out, /running ARTEX egress proxies \(2\): they do not all hold the same list/);
  assert.match(mixed.out, /note: they differ/);
  const same = setup({ envFile: 'ARTEX_EGRESS_ALLOW_HOSTS=a.example.org\n', running: 'a.example.org', artexProxies: 1 }).run('--artex', '--show');
  assert.doesNotMatch(same.out, /do not all hold/);
});
