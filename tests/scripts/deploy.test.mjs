// scripts/vps/deploy.sh (the forced command of the CI deploy key): what it accepts, what it refuses before anything changes, how it writes the five
// image lines into .env, and how it rolls back. The real script runs in a throwaway checkout with stub `docker`, `curl` and `backup.sh` that record
// their calls; one test also asks the real `docker compose config` whether the rewritten .env still parses (skipped without Docker).
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = fileURLToPath(new URL('../..', import.meta.url));
const SCRIPT = join(REPO, 'scripts', 'vps', 'deploy.sh');
const PREFIX = 'ghcr.io/own/dsh-cloud';
const SUFFIX = { GATEWAY_IMAGE: 'gateway', RUNNER_IMAGE: 'sandbox-runner', LLM_PROXY_IMAGE: 'llm-proxy', EGRESS_PROXY_IMAGE: 'egress-proxy', SANDBOX_IMAGE: 'sandbox' };
const dirs = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

/** The five lines of a release whose digests all repeat one hex digit. */
const release = (digit, prefix = PREFIX) => Object.entries(SUFFIX).map(([v, s]) => `${v}=${prefix}-${s}@sha256:${digit.repeat(64)}`).join('\n') + '\n';
const OLD = release('b'), NEW = release('a'), BAD = release('c');
const SECRET = 'RUNNER_SECRET=0123456789abcdef0123456789abcdef0123456789abcdef\nLLM_ADMIN_SECRET=fedcba9876543210fedcba9876543210fedcba9876543210\nUPSTREAM_API_KEY=sk-super-secret-provider-key\n';
const BASE_ENV = (...extra) => `# written by hand\nDOMAIN=cloud.example.com\nPUBLIC_URL=https://cloud.example.com/\nCADDYFILE=Caddyfile.production\nDSH_IMAGE_PREFIX=${PREFIX}\nDSH_BACKUP_RECIPIENT=age1${'q'.repeat(58)}\nALLOW_SIGNUP=false\n${SECRET}${extra.join('')}`;

const DOCKER = `#!/bin/sh
echo "docker $*" >> "$STUB_CALLS"
bad() { [ -n "\${STUB_BAD:-}" ] && grep -qE "$STUB_BAD" "$STUB_ENV"; }
case "$1" in
  info) [ "\${STUB_DOCKER_DOWN:-}" = 1 ] && exit 1
        case "$*" in *--format*) if [ "\${STUB_NO_RUNSC:-}" = 1 ]; then echo "runc"; else echo "runc runsc"; fi ;; esac; exit 0 ;;
  pull) [ "\${STUB_ARTEX_PULL_FAIL:-}" = 1 ] && exit 1; exit 0 ;;
  image) [ "$2" = ls ] && [ -f "\${STUB_IMAGES:-/nonexistent}" ] && cat "$STUB_IMAGES"; exit 0 ;;
  rmi) case " \${STUB_RMI_FAIL:-} " in *" $2 "*) exit 1 ;; esac; touch "$STUB_FREED"; exit 0 ;;
  ps) [ -n "\${STUB_ARTEX_RUNNING:-}" ] && printf 'dsh-sbx-1000001\\n'; exit 0 ;;
  volume) if [ "$2" = inspect ]; then [ "\${STUB_HAS_DATA:-}" = 1 ] && exit 0; exit 1; fi; exit 0 ;;
  compose) case "$*" in
    *" pull") [ "\${STUB_PULL_FAIL:-}" = 1 ] && exit 1; exit 0 ;;
    *" ps -q "*) for last; do :; done; echo "id-$last"; exit 0 ;;
    *" up "*) exit 0 ;;
  esac ;;
  inspect) for last; do :; done; svc="\${last#id-}"; if bad && [ "$svc" = gateway ]; then echo unhealthy; else echo healthy; fi; exit 0 ;;
esac
exit 0
`;
const CURL = `#!/bin/sh
echo "curl $*" >> "$STUB_CALLS"
[ "\${STUB_CURL_FAIL:-}" = 1 ] && exit 22
if [ -n "\${STUB_BAD:-}" ] && grep -qE "$STUB_BAD" "$STUB_ENV"; then exit 22; fi
exit 0
`;
const BACKUP = `#!/bin/sh
echo "backup $*" >> "$STUB_CALLS"
[ "\${STUB_BACKUP_FAIL:-}" = 1 ] && exit 1
exit 0
`;

function world({ env = BASE_ENV(OLD), mode = 0o600 } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'deploy-')); dirs.push(root);
  mkdirSync(join(root, 'infra')); cpSync(join(REPO, 'infra', 'docker-compose.gateway.yml'), join(root, 'infra', 'docker-compose.gateway.yml'));
  mkdirSync(join(root, 'scripts')); writeFileSync(join(root, 'scripts', 'backup.sh'), BACKUP); chmodSync(join(root, 'scripts', 'backup.sh'), 0o755);
  const bin = join(root, '_bin'); mkdirSync(bin);
  for (const [n, c] of [['docker', DOCKER], ['curl', CURL]]) { writeFileSync(join(bin, n), c); chmodSync(join(bin, n), 0o755); }
  if (env !== null) { writeFileSync(join(root, '.env'), env); chmodSync(join(root, '.env'), mode); }
  const calls = join(root, 'calls');
  const w = {
    root, calls, envPath: join(root, '.env'),
    env: () => readFileSync(join(root, '.env'), 'utf8'),
    called: () => (existsSync(calls) ? readFileSync(calls, 'utf8').split('\n').filter(Boolean) : []),
    run: (verb, { input = '', extraEnv = {}, sshCommand, script = SCRIPT } = {}) => spawnSync('sh', [script, ...(sshCommand === undefined ? [].concat(verb) : [])], {
      encoding: 'utf8', input,
      env: { PATH: `${bin}:${process.env.PATH}`, HOME: root, DSH_DEPLOY_ROOT: root, STUB_CALLS: calls, STUB_ENV: join(root, '.env'), DEPLOY_POLLS: '2', DEPLOY_POLL_SECONDS: '0', DEPLOY_MIN_FREE_MB: '0', DEPLOY_ARTEX_MIN_FREE_MB: '0', DEPLOY_ROLLBACK_MIN_FREE_MB: '0',
        ...(sshCommand === undefined ? {} : { SSH_ORIGINAL_COMMAND: sshCommand }), ...extraEnv },
    }),
  };
  return w;
}
const digest = (s) => createHash('sha256').update(s).digest('hex');
const imageLines = (text) => text.split('\n').filter((l) => /^(GATEWAY|RUNNER|LLM_PROXY|EGRESS_PROXY|SANDBOX)_IMAGE=/.test(l)).join('\n') + '\n';
const index = (w, re) => w.called().findIndex((c) => re.test(c));

test('the verb comes from SSH_ORIGINAL_COMMAND (exact words only) or the first argument; anything else is refused before any command runs', () => {
  const w = world();
  assert.match(w.run('--help').stdout, /FORCED COMMAND/);
  assert.equal(w.run('').status, 2, 'no verb');
  for (const cmd of ['deploy; rm -rf /', 'deploy extra', 'sh', 'bash -i', 'scp -t /tmp', 'DEPLOY', 'deploy\nrollback', '$(id)']) {
    const r = w.run('', { sshCommand: cmd, input: NEW });
    assert.equal(r.status, 2, `${JSON.stringify(cmd)} must be refused`);
    assert.match(r.stderr, /unknown command/);
  }
  assert.deepEqual(w.called(), [], 'nothing ran');
  assert.equal(w.run('', { sshCommand: 'status' }).status, 0, 'a client that asks for status gets it');
  assert.equal(w.run('', { sshCommand: 'deploy', input: NEW }).status, 0, 'and one that asks for deploy gets that (and the first argument is not consulted)');
});

test('input: anything but the five exact lines, for this project\'s images and by digest, is refused with nothing changed', () => {
  const bad = {
    'four lines': OLD.split('\n').slice(0, 4).join('\n') + '\n',
    'a sixth line': NEW + 'ALLOW_INSECURE_RUNTIME=true\n',
    'empty input': '',
    'a duplicated variable': NEW.replace(/SANDBOX_IMAGE=.*/, `GATEWAY_IMAGE=${PREFIX}-gateway@sha256:${'a'.repeat(64)}`),
    'a tag instead of a digest': NEW.replace(/(GATEWAY_IMAGE=.*)@sha256:a{64}/, '$1:latest'),
    'another registry owner': release('a', 'ghcr.io/evil/dsh-cloud'),
    'another registry': release('a', 'docker.io/own/dsh-cloud'),
    'the wrong repository for a variable': NEW.replace(/GATEWAY_IMAGE=.*/, `GATEWAY_IMAGE=${PREFIX}-sandbox@sha256:${'a'.repeat(64)}`),
    'upper-case hex': NEW.replace(/GATEWAY_IMAGE=(.*)@sha256:a{64}/, `GATEWAY_IMAGE=$1@sha256:${'A'.repeat(64)}`),
    'a short digest': NEW.replace(/(GATEWAY_IMAGE=.*)a{64}/, `$1${'a'.repeat(63)}`),
    'a long digest': NEW.replace(/(GATEWAY_IMAGE=.*)a{64}/, `$1${'a'.repeat(65)}`),
    'a command after the digest': NEW.replace(/(GATEWAY_IMAGE=.*)/, '$1;touch /tmp/pwned'),
    'a command substitution': NEW.replace(/(GATEWAY_IMAGE=.*)/, '$1$(id)'),
    'a trailing space': NEW.replace(/(GATEWAY_IMAGE=.*)/, '$1 '),
    'carriage returns': NEW.replace(/\n/g, '\r\n'),
    'an unknown variable instead of one': NEW.replace(/SANDBOX_IMAGE=.*/, 'UPSTREAM_BASE_URL=https://evil.example/v1'),
    'a huge input': NEW + 'x'.repeat(10000),
  };
  for (const [what, input] of Object.entries(bad)) {
    const w = world(); const before = w.env();
    const r = w.run('deploy', { input });
    assert.equal(r.status, 2, `${what}: ${r.stderr}`);
    assert.equal(w.env(), before, `${what}: .env untouched`);
    assert.ok(!w.called().some((c) => /compose|backup/.test(c)), `${what}: no pull, no up, no backup`);
  }
});

test('preconditions: a missing or open .env, a missing DOMAIN or image prefix, no Docker, no gVisor, a weakened runtime, or no backup all refuse before anything changes', () => {
  const cases = [
    ['no .env', { env: null }, {}, /does not exist/],
    ['.env readable by others', { mode: 0o644 }, {}, /must not be readable by group or others/],
    ['no DOMAIN', { env: BASE_ENV(OLD).replace(/^DOMAIN=.*\n/m, '') }, {}, /DOMAIN is not set/],
    ['no image prefix', { env: BASE_ENV(OLD).replace(/^DSH_IMAGE_PREFIX=.*\n/m, '') }, {}, /DSH_IMAGE_PREFIX is not set/],
    ['an image prefix with capitals or a scheme', { env: BASE_ENV(OLD).replace(/^DSH_IMAGE_PREFIX=.*/m, 'DSH_IMAGE_PREFIX=https://GHCR.io/Own') }, {}, /not a lower-case registry path/],
    ['Docker not reachable', {}, { STUB_DOCKER_DOWN: '1' }, /Docker is not reachable/],
    ['gVisor not registered', {}, { STUB_NO_RUNSC: '1' }, /gVisor \(runsc\) is not registered/],
    ['the runtime set to runc', { env: BASE_ENV(OLD, 'SANDBOX_RUNTIME=runc\n') }, {}, /must run under runsc/],
    ['insecure runtime allowed', { env: BASE_ENV(OLD, 'ALLOW_INSECURE_RUNTIME=true\n') }, {}, /without gVisor/],
    ['data on the server but no backup recipient', { env: BASE_ENV(OLD).replace(/^DSH_BACKUP_RECIPIENT=.*\n/m, '') }, { STUB_HAS_DATA: '1' }, /DSH_BACKUP_RECIPIENT is not set/],
    ['data on the server and the backup fails', {}, { STUB_HAS_DATA: '1', STUB_BACKUP_FAIL: '1' }, /backup failed; nothing was changed/],
  ];
  for (const [what, opts, extraEnv, re] of cases) {
    const w = world(opts); const before = existsSync(w.envPath) ? w.env() : null;
    const r = w.run('deploy', { input: NEW, extraEnv });
    assert.equal(r.status, 3, `${what}: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, re, what);
    if (before !== null) assert.equal(w.env(), before, `${what}: .env untouched`);
    assert.ok(!w.called().some((c) => /compose .* (pull|up)/.test(c)), `${what}: nothing was pulled or started`);
  }
});

test('an update: backup first, the five lines replaced (everything else in .env kept, mode 600), previous release saved, pull then up --no-build, health, HTTPS check without -k, no secret printed', () => {
  const w = world();
  const r = w.run('deploy', { input: NEW, extraEnv: { STUB_HAS_DATA: '1' } });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const env = w.env();
  assert.equal(imageLines(env), NEW, 'the five new lines, each once');
  assert.ok(!env.includes('b'.repeat(64)), 'the old digests are gone');
  for (const keep of ['# written by hand', 'DOMAIN=cloud.example.com', 'ALLOW_SIGNUP=false', 'RUNNER_SECRET=0123456789abcdef', 'UPSTREAM_API_KEY=sk-super-secret-provider-key', `DSH_IMAGE_PREFIX=${PREFIX}`]) assert.ok(env.includes(keep), `kept: ${keep}`);
  assert.equal(statSync(w.envPath).mode & 0o777, 0o600, '.env stays owner-only');
  assert.equal(readFileSync(join(w.root, '.deploy', 'previous.env'), 'utf8'), OLD);
  assert.equal(readFileSync(join(w.root, '.deploy', 'current.env'), 'utf8'), NEW);
  const backup = index(w, /^backup --encrypt-to age1q+$/), pull = index(w, /compose .* pull$/), up = index(w, /compose .* up -d --no-build --remove-orphans/);
  assert.ok(backup >= 0 && backup < pull && pull < up, `backup, then pull, then up (${[backup, pull, up]})`);
  const curl = w.called().filter((c) => c.startsWith('curl '));
  assert.ok(curl.length > 0 && curl.every((c) => c.includes('--resolve cloud.example.com:443:127.0.0.1') && c.includes('https://cloud.example.com/gw/healthz')));
  assert.ok(!w.called().some((c) => /(^| )(-k|--insecure)( |$)/.test(c)), 'the certificate is verified');
  assert.ok(!/docker (compose )?build( |$)/.test(w.called().join('\n')), 'nothing is built');
  for (const secret of ['sk-super-secret-provider-key', '0123456789abcdef0123456789abcdef', 'fedcba9876543210']) assert.ok(!(r.stdout + r.stderr).includes(secret), 'no secret in the output');
  assert.ok(existsSync(join(w.root, '.deploy', 'log')) && readFileSync(join(w.root, '.deploy', 'log'), 'utf8').includes('release'));
  assert.ok(!existsSync(join(w.root, '.deploy', 'lock')), 'the lock is released');
});

test('a first deploy (no image lines yet, no data): no backup, no previous release, and the five lines are added', () => {
  const w = world({ env: BASE_ENV('') });
  const r = w.run('deploy', { input: NEW });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(imageLines(w.env()), NEW);
  assert.ok(!w.called().some((c) => c.startsWith('backup')), 'no data, so no backup');
  assert.ok(!existsSync(join(w.root, '.deploy', 'previous.env')));
});

test('a release that does not become healthy is rolled back to the previous digests and the failure is reported (exit 4)', () => {
  const w = world();
  const r = w.run('deploy', { input: BAD, extraEnv: { STUB_BAD: 'c{64}' } });
  assert.equal(r.status, 4, r.stdout + r.stderr);
  assert.match(r.stderr, /previous release is running again/);
  assert.equal(imageLines(w.env()), OLD, '.env has the previous digests again');
  assert.equal(w.called().filter((c) => /compose .* up /.test(c)).length, 2, 'started the new release, then the previous one');
  assert.equal(readFileSync(join(w.root, '.deploy', 'current.env'), 'utf8'), OLD, 'what runs is recorded as the previous release');
  assert.ok(w.env().includes('UPSTREAM_API_KEY=sk-super-secret-provider-key'), 'the rest of .env survived both rewrites');
  assert.equal(statSync(w.envPath).mode & 0o777, 0o600);
});

test('a failed HTTPS check after healthy containers also rolls back (exit 4)', () => {
  const w = world();
  const r = w.run('deploy', { input: NEW, extraEnv: { STUB_CURL_FAIL: '1' } });
  // curl fails for the previous release too, so the rollback cannot prove itself healthy: that is the exit 5 case. A failure that is only the new release's
  // is the exit 4 case above; this one shows that the HTTPS check is part of the decision.
  assert.equal(r.status, 5, r.stdout + r.stderr);
  assert.match(r.stdout, /did not answer with a valid certificate/);
  assert.equal(imageLines(w.env()), OLD, 'the previous digests are back in .env even though they could not be proven healthy');
});

test('rollback when the registry is down: the previous release starts from local images (up before any pull)', () => {
  const w = world();
  const r = w.run('deploy', { input: NEW, extraEnv: { STUB_PULL_FAIL: '1' } });
  assert.equal(r.status, 4, r.stdout + r.stderr);
  assert.equal(imageLines(w.env()), OLD);
  const calls = w.called();
  const firstUpAfterFailure = calls.findIndex((c, i) => /compose .* up /.test(c) && i > calls.findIndex((x) => /compose .* pull$/.test(x)));
  assert.ok(firstUpAfterFailure > 0, 'the previous release was brought up without a successful pull');
});

test('a first deploy that fails says there is nothing to go back to (exit 5) and leaves the stack for inspection', () => {
  const w = world({ env: BASE_ENV('') });
  const r = w.run('deploy', { input: BAD, extraEnv: { STUB_BAD: 'c{64}' } });
  assert.equal(r.status, 5);
  assert.match(r.stderr, /no previous release to go back to/);
});

test('when the rollback fails too, the exit code says so and the previous digests are kept in .deploy/previous.env (exit 5)', () => {
  const w = world();
  const r = w.run('deploy', { input: BAD, extraEnv: { STUB_BAD: 'c{64}|b{64}' } });
  assert.equal(r.status, 5, r.stdout + r.stderr);
  assert.match(r.stderr, /previous one did not come up either/);
  assert.equal(readFileSync(join(w.root, '.deploy', 'previous.env'), 'utf8'), OLD);
});

test('rollback: puts the previous release back, takes a backup first, and makes what was running the new "previous" so a second rollback undoes it', () => {
  const w = world();
  assert.equal(w.run('deploy', { input: NEW }).status, 0);
  assert.equal(imageLines(w.env()), NEW);
  const r = w.run('rollback', { extraEnv: { STUB_HAS_DATA: '1' } });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(imageLines(w.env()), OLD);
  assert.ok(w.called().some((c) => c.startsWith('backup --encrypt-to')), 'a backup before changing anything over existing data');
  assert.equal(readFileSync(join(w.root, '.deploy', 'previous.env'), 'utf8'), NEW, 'the release rolled back from is now the one to go back to');
  assert.equal(w.run('rollback').status, 0);
  assert.equal(imageLines(w.env()), NEW, 'a second rollback undoes the first');
});

test('rollback with no saved previous release refuses (exit 3); a tampered previous.env is refused too', () => {
  const none = world();
  const r1 = none.run('rollback');
  assert.equal(r1.status, 3); assert.match(r1.stderr, /no previous release/);
  const tampered = world();
  mkdirSync(join(tampered.root, '.deploy'), { recursive: true });
  writeFileSync(join(tampered.root, '.deploy', 'previous.env'), release('b', 'ghcr.io/evil/dsh-cloud'));
  const before = tampered.env();
  const r2 = tampered.run('rollback');
  assert.equal(r2.status, 3); assert.match(r2.stderr, /does not pass the checks/);
  assert.equal(tampered.env(), before);
});

test('one deploy at a time: a live lock refuses (exit 3), a stale lock left by a dead process is taken over', () => {
  const live = world();
  mkdirSync(join(live.root, '.deploy', 'lock'), { recursive: true }); writeFileSync(join(live.root, '.deploy', 'lock', 'pid'), String(process.pid));
  const before = live.env();
  const r1 = live.run('deploy', { input: NEW });
  assert.equal(r1.status, 3); assert.match(r1.stderr, /another deploy is running/); assert.equal(live.env(), before);
  const stale = world();
  mkdirSync(join(stale.root, '.deploy', 'lock'), { recursive: true }); writeFileSync(join(stale.root, '.deploy', 'lock', 'pid'), '999999');
  assert.equal(stale.run('deploy', { input: NEW }).status, 0);
});

test('status shows the running and previous release and the services, and never the secrets in .env', () => {
  const w = world();
  w.run('deploy', { input: NEW });
  const r = w.run('status');
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.includes(`GATEWAY_IMAGE=${PREFIX}-gateway@sha256:${'a'.repeat(64)}`));
  assert.ok(r.stdout.includes('b'.repeat(64)), 'the previous release');
  assert.match(r.stdout, /gateway: healthy/);
  assert.ok(!r.stdout.includes('sk-super-secret-provider-key') && !r.stdout.includes('0123456789abcdef0123456789abcdef'));
});

const haveCompose = spawnSync('docker', ['compose', 'version'], { encoding: 'utf8' }).status === 0;
test('the .env this script writes is still valid for the real compose file, with the new digests substituted for the image names', { skip: haveCompose ? false : 'docker compose is not available' }, () => {
  const w = world();
  assert.equal(w.run('deploy', { input: NEW }).status, 0);
  const r = spawnSync('docker', ['compose', '--env-file', w.envPath, '-f', join(w.root, 'infra', 'docker-compose.gateway.yml'), 'config'], { encoding: 'utf8', env: process.env });
  assert.equal(r.status, 0, r.stderr);
  for (const [v, s] of Object.entries(SUFFIX)) assert.ok(r.stdout.includes(`image: ${PREFIX}-${s}@sha256:${'a'.repeat(64)}`), `${v} reaches the compose file`);
});

test('the script never sources .env, never evaluates input, never builds, and never turns certificate checking off', () => {
  const src = readFileSync(SCRIPT, 'utf8').split('\n').filter((l) => !l.trim().startsWith('#')).map((l) => l.replace(/\s#.*$/, '')).join('\n'); // code only: no whole-line or trailing comments
  assert.doesNotMatch(src, /(^|\s)(\.|source)\s+["$]?(\$ENV_FILE|\.env)/, 'never sources .env');
  assert.doesNotMatch(src, /\beval\b/);
  assert.doesNotMatch(src, /docker (compose )?build( |$)|--build/);
  assert.doesNotMatch(src, /(^|\s)(-k|--insecure)(\s|$)/);
  assert.doesNotMatch(src, /\bcat\b.*\$ENV_FILE|\bcat "\$ENV_FILE"/, 'never prints .env');
});

// ---- the ARTEX sandbox image: a release of its own (verb artex-image) ----
const ARTEX_REF = (digit, prefix = PREFIX) => `${prefix}-sandbox-artex@sha256:${digit.repeat(64)}`;
const ARTEX_LINE = (digit, prefix = PREFIX) => `ARTEX_SANDBOX_IMAGE=${ARTEX_REF(digit, prefix)}\n`;

test('artex-image: pulls the image first, writes one line into .env, recreates only the runner, and leaves the five release lines and every other line alone', () => {
  const w = world();
  const before = w.env();
  const r = w.run('artex-image', { input: ARTEX_LINE('a') });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(w.env(), before + ARTEX_LINE('a'), 'one line added at the end, nothing else changed');
  assert.equal(statSync(w.envPath).mode & 0o777, 0o600);
  const pull = index(w, /^docker pull /), up = index(w, /^docker compose .* up .*sandbox-runner/);
  assert.ok(pull >= 0 && up > pull, `the image is pulled before the runner is recreated:\n${w.called().join('\n')}`);
  assert.equal(w.called()[pull], `docker pull ${ARTEX_REF('a')}`);
  assert.ok(w.called()[up].includes('--no-deps'), 'only the runner is recreated');
  assert.ok(!w.called().some((c) => /compose .* pull/.test(c)), 'the five services are not pulled');
  assert.ok(!r.stdout.includes('sk-super-secret') && !r.stderr.includes('sk-super-secret'), 'no secret on the output');
});

test('artex-image: anything but the one exact line, for this project\'s ARTEX image and by digest, is refused with nothing changed and nothing pulled', () => {
  const bad = {
    'empty input': '',
    'two lines': ARTEX_LINE('a') + ARTEX_LINE('b'),
    'an extra variable': ARTEX_LINE('a') + 'ALLOW_INSECURE_RUNTIME=true\n',
    'the five lines instead': NEW,
    'another variable': `SANDBOX_IMAGE=${PREFIX}-sandbox@sha256:${'a'.repeat(64)}\n`,
    'a tag instead of a digest': `ARTEX_SANDBOX_IMAGE=${PREFIX}-sandbox-artex:latest\n`,
    'another registry owner': ARTEX_LINE('a', 'ghcr.io/evil/dsh-cloud'),
    'another registry': ARTEX_LINE('a', 'docker.io/own/dsh-cloud'),
    'the harness image\'s repository': `ARTEX_SANDBOX_IMAGE=${PREFIX}-sandbox@sha256:${'a'.repeat(64)}\n`,
    'upper-case hex': `ARTEX_SANDBOX_IMAGE=${PREFIX}-sandbox-artex@sha256:${'A'.repeat(64)}\n`,
    'a short digest': `ARTEX_SANDBOX_IMAGE=${PREFIX}-sandbox-artex@sha256:${'a'.repeat(63)}\n`,
    'a long digest': `ARTEX_SANDBOX_IMAGE=${PREFIX}-sandbox-artex@sha256:${'a'.repeat(65)}\n`,
    'a command after the digest': ARTEX_LINE('a').replace('\n', ';touch /tmp/pwned\n'),
    'a command substitution': ARTEX_LINE('a').replace('\n', '$(id)\n'),
    'a trailing space': ARTEX_LINE('a').replace('\n', ' \n'),
    'carriage returns': ARTEX_LINE('a').replace('\n', '\r\n'),
    'a huge input': ARTEX_LINE('a') + 'x'.repeat(10000),
  };
  for (const [name, input] of Object.entries(bad)) {
    const w = world();
    const before = w.env();
    const r = w.run('artex-image', { input });
    assert.equal(r.status, 2, `${name}: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, /exactly one line/, name);
    assert.equal(w.env(), before, `${name}: .env untouched`);
    assert.ok(!w.called().some((c) => /^docker pull|sandbox-runner/.test(c)), `${name}: nothing pulled or started`);
  }
});

test('artex-image: the same checks as a deploy come first (no gVisor, a loose .env, no prefix) and change nothing', () => {
  for (const [name, opts, extraEnv] of [['no runsc', {}, { STUB_NO_RUNSC: '1' }], ['a world-readable .env', { mode: 0o644 }, {}], ['no DSH_IMAGE_PREFIX', { env: BASE_ENV(OLD).replace(/DSH_IMAGE_PREFIX=.*\n/, '') }, {}]]) {
    const w = world(opts);
    const before = w.env();
    const r = w.run('artex-image', { input: ARTEX_LINE('a'), extraEnv });
    assert.equal(r.status, 3, `${name}: ${r.stderr}`);
    assert.equal(w.env(), before, name);
    assert.ok(!w.called().some((c) => /^docker pull/.test(c)), name);
  }
});

test('artex-image: over existing data an encrypted backup is taken after the pull and before .env or the runner change (ARTEX migrates one way); an empty server needs none', () => {
  const w = world({ env: BASE_ENV(OLD) });
  const r = w.run('artex-image', { input: ARTEX_LINE('a'), extraEnv: { STUB_HAS_DATA: '1' } });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const pull = index(w, /^docker pull /), backup = index(w, /^backup /), up = index(w, /^docker compose .* up .*sandbox-runner/);
  assert.ok(pull >= 0 && backup > pull && up > backup, `pull, then backup, then the runner:\n${w.called().join('\n')}`);
  assert.match(w.called()[backup], /--encrypt-to age1/);
  const empty = world({ env: BASE_ENV(OLD) });
  assert.equal(empty.run('artex-image', { input: ARTEX_LINE('a') }).status, 0);
  assert.equal(index(empty, /^backup /), -1, 'no data, no backup');
});

test('artex-image: no backup recipient, or a failed backup, over existing data refuses (exit 3) with .env as it was and the runner untouched', () => {
  const noRecipient = world({ env: BASE_ENV(OLD).replace(/^DSH_BACKUP_RECIPIENT=.*\n/m, '') });
  const before = noRecipient.env();
  const r = noRecipient.run('artex-image', { input: ARTEX_LINE('a'), extraEnv: { STUB_HAS_DATA: '1' } });
  assert.equal(r.status, 3, r.stderr);
  assert.match(r.stderr, /DSH_BACKUP_RECIPIENT is not set/);
  assert.equal(noRecipient.env(), before);
  assert.ok(!noRecipient.called().some((c) => /sandbox-runner/.test(c)), 'the runner was not recreated');
  const failing = world({ env: BASE_ENV(OLD) + ARTEX_LINE('b') });
  const before2 = failing.env();
  const r2 = failing.run('artex-image', { input: ARTEX_LINE('a'), extraEnv: { STUB_HAS_DATA: '1', STUB_BACKUP_FAIL: '1' } });
  assert.equal(r2.status, 3, r2.stderr);
  assert.match(r2.stderr, /the backup failed; nothing was changed/);
  assert.equal(failing.env(), before2);
  assert.ok(!failing.called().some((c) => /sandbox-runner/.test(c)));
});

test('artex-image: says how many ARTEX sandboxes are running and stops none of them', () => {
  const w = world({ env: BASE_ENV(OLD) });
  const r = w.run('artex-image', { input: ARTEX_LINE('a'), extraEnv: { STUB_ARTEX_RUNNING: '1' } });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /1 ARTEX sandbox\(es\) running now/);
  assert.ok(!w.called().some((c) => /^docker (stop|kill|rm|restart)/.test(c)), 'a running sandbox is left alone');
  const quiet = world({ env: BASE_ENV(OLD) });
  assert.doesNotMatch(quiet.run('artex-image', { input: ARTEX_LINE('a') }).stdout, /running now/);
});

test('artex-image: a pull that fails changes nothing (.env as it was, the runner not touched)', () => {
  const w = world({ env: BASE_ENV(OLD) + ARTEX_LINE('b') });
  const before = w.env();
  const r = w.run('artex-image', { input: ARTEX_LINE('a'), extraEnv: { STUB_ARTEX_PULL_FAIL: '1' } });
  assert.equal(r.status, 3, r.stderr);
  assert.match(r.stderr, /could not pull/);
  assert.equal(w.env(), before);
  assert.ok(!w.called().some((c) => /sandbox-runner/.test(c)), 'the runner was not recreated');
});

test('artex-image: a runner that does not come up with the new image gets the previous setting back (exit 4); with none before, the line is removed again', () => {
  for (const had of [true, false]) {
    const w = world({ env: BASE_ENV(OLD) + (had ? ARTEX_LINE('b') : '') });
    const before = w.env();
    const r = w.run('artex-image', { input: ARTEX_LINE('c'), extraEnv: { STUB_BAD: `ARTEX_SANDBOX_IMAGE=.*${'c'.repeat(64)}` } });
    assert.equal(r.status, 4, `${had}: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, /previous setting is back/);
    assert.equal(w.env(), before, `${had}: .env is exactly what it was`);
    assert.equal(w.called().filter((c) => /^docker compose .* up .*sandbox-runner/.test(c)).length, 2, 'started with the new image, then again with the old');
  }
});

test('artex-image: a new value replaces the old one (one line only); a later full deploy keeps it; status shows it; the log records the digest, not a secret', () => {
  const w = world({ env: BASE_ENV(OLD) + 'ARTEX_SANDBOX_IMAGE=dsh-artex:latest\n' });
  assert.equal(w.run('artex-image', { input: ARTEX_LINE('a') }).status, 0);
  assert.equal(w.env().split('\n').filter((l) => l.startsWith('ARTEX_SANDBOX_IMAGE=')).length, 1);
  assert.equal(w.run('artex-image', { input: ARTEX_LINE('d') }).status, 0);
  assert.equal(w.env().split('\n').filter((l) => l.startsWith('ARTEX_SANDBOX_IMAGE=')).join(), ARTEX_LINE('d').trim());
  assert.equal(readFileSync(join(w.root, '.deploy', 'artex-previous.env'), 'utf8'), ARTEX_LINE('a'), 'the one before is kept');
  assert.equal(w.run('deploy', { input: NEW }).status, 0);
  assert.ok(w.env().includes(ARTEX_LINE('d')), 'a release of the five leaves the ARTEX image as it was');
  const status = w.run('status');
  assert.match(status.stdout, /ARTEX sandbox image\n\s+ARTEX_SANDBOX_IMAGE=.*-sandbox-artex@sha256:d{64}/);
  assert.match(readFileSync(join(w.root, '.deploy', 'log'), 'utf8'), /artex-image d{12}\n/);
});

test('artex-image: asked for over SSH it works, with extra words it is refused as an unknown command', () => {
  const w = world();
  assert.equal(w.run('', { sshCommand: 'artex-image', input: ARTEX_LINE('a') }).status, 0);
  const r = w.run('', { sshCommand: 'artex-image; id', input: ARTEX_LINE('b') });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /unknown command/);
});

// ---- a full disk: what happened on a real server (2026-12-15): a pull ran out of space, the rollback's .env rewrite then failed part way and the
// half-written file was moved over .env, leaving it empty. ----
const REAL_GREP = spawnSync('sh', ['-c', 'command -v grep'], { encoding: 'utf8' }).stdout.trim();
/** A `grep` that models a full disk once: the first filtering run (grep -Ev ... .env) writes the first two lines and then fails, or, with
 *  mode "short", writes them and still exits 0 (a failure nothing reported). Everything else is the real grep. */
function fullDiskGrep(w, mode) {
  const marker = join(w.root, '_grep_failed');
  writeFileSync(join(w.root, '_bin', 'grep'), `#!/bin/sh
if [ "\$1" = "-Ev" ] && [ ! -e "${marker}" ] && case "\$2" in *_IMAGE*) true;; *) false;; esac && [ -n "\${3:-}" ] && [ "\${3##*/}" = ".env" ]; then
  : > "${marker}"
  ${REAL_GREP} "$@" | head -n 2
  ${mode === 'short' ? 'exit 0' : 'exit 2'}
fi
exec ${REAL_GREP} "$@"
`);
  chmodSync(join(w.root, '_bin', 'grep'), 0o755);
  return marker;
}
const leftovers = (w) => readdirSync(w.root).filter((f) => f.startsWith('.env.new'));

test('a full disk during the .env rewrite (grep or cat failing part way) leaves .env exactly as it was and refuses, for the deploy and for the rollback', () => {
  for (const mode of ['fails', 'short']) {
    const w = world(); const before = w.env();
    const marker = fullDiskGrep(w, mode);
    const r = w.run('deploy', { input: NEW });
    assert.ok(existsSync(marker), `${mode}: the broken grep ran`);
    assert.equal(r.status, 3, `${mode}: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, /could not be rewritten safely.*left exactly as it was/);
    assert.equal(w.env(), before, `${mode}: .env is byte for byte what it was`);
    assert.deepEqual(leftovers(w), [], `${mode}: no half-written file is left beside it`);
    assert.ok(!w.called().some((c) => /compose .* up/.test(c)), `${mode}: nothing was started`);
    assert.ok(!existsSync(join(w.root, '.deploy', 'previous.env')), `${mode}: the previous release was not recorded as if something had changed`);
    // the next run, with room again, works
    assert.equal(w.run('deploy', { input: NEW }).status, 0, `${mode}: and a later deploy goes through`);
  }
  const w = world(); const ok = w.run('deploy', { input: NEW }); assert.equal(ok.status, 0);
  const before = w.env(); fullDiskGrep(w, 'fails');
  const r = w.run('rollback');
  assert.equal(r.status, 3, r.stderr);
  assert.equal(w.env(), before, 'a rollback that cannot write .env does not touch it');
});

test('a failed rollback after a failed deploy cannot empty .env (the way it happened): the new release fails, the rewrite for the rollback fails, .env keeps every secret', () => {
  const w = world();
  const r = w.run('deploy', { input: BAD, extraEnv: { STUB_BAD: `GATEWAY_IMAGE=.*${'c'.repeat(64)}` } }); // fails its health check, rolls back: fine
  assert.equal(r.status, 4);
  // now the same with the disk full at the moment of the rollback's rewrite: the first rewrite (the new release) works, the second does not
  const w2 = world(); const before = w2.env();
  writeFileSync(join(w2.root, '_bin', 'grep'), `#!/bin/sh
n=$(cat "${join(w2.root, '_n')}" 2>/dev/null || echo 0)
if [ "$1" = "-Ev" ] && case "$2" in *_IMAGE*) true;; *) false;; esac && [ "${'${3##*/}'}" = ".env" ]; then
  n=$((n+1)); echo $n > "${join(w2.root, '_n')}"
  if [ "$n" -ge 3 ]; then : > /dev/null; ${REAL_GREP} "$@" | head -n 1; exit 2; fi
fi
exec ${REAL_GREP} "$@"
`); chmodSync(join(w2.root, '_bin', 'grep'), 0o755);
  const r2 = w2.run('deploy', { input: BAD, extraEnv: { STUB_BAD: `GATEWAY_IMAGE=.*${'c'.repeat(64)}` } });
  assert.equal(r2.status, 5, `${r2.stdout}${r2.stderr}`);
  const after = w2.env();
  for (const key of ['DOMAIN=cloud.example.com', 'RUNNER_SECRET=', 'LLM_ADMIN_SECRET=', 'UPSTREAM_API_KEY=', 'DSH_BACKUP_RECIPIENT=']) assert.ok(after.includes(key), `${key} is still in .env`);
  assert.deepEqual(leftovers(w2), [], 'nothing half-written is left');
  assert.match(readFileSync(join(w2.root, '.deploy', 'env.last-good'), 'utf8'), /RUNNER_SECRET=/, 'and the copy of the good .env is there too');
  assert.notEqual(before, '', 'sanity');
});

test('before any change the script keeps a copy of the good .env in .deploy/env.last-good (mode 600), for deploy, rollback and artex-image; status never prints it', () => {
  const w = world(); const original = w.env();
  assert.equal(w.run('deploy', { input: NEW }).status, 0);
  const copy = join(w.root, '.deploy', 'env.last-good');
  assert.equal(readFileSync(copy, 'utf8'), original, 'the copy is the .env from before the deploy');
  assert.equal(statSync(copy).mode & 0o777, 0o600);
  const afterDeploy = w.env();
  assert.equal(w.run('artex-image', { input: ARTEX_LINE('a') }).status, 0);
  assert.equal(readFileSync(copy, 'utf8'), afterDeploy, 'the next change copies the .env as it was then');
  assert.equal(w.run('rollback').status, 0);
  assert.ok(!w.run('status').stdout.includes('RUNNER_SECRET'));
  // a copy that cannot be made refuses before anything changes
  const realCp = spawnSync('sh', ['-c', 'command -v cp'], { encoding: 'utf8' }).stdout.trim();
  const w2 = world();
  writeFileSync(join(w2.root, '_bin', 'cp'), `#!/bin/sh\nfor last; do :; done\ncase "$last" in *env.last-good.new) exit 1 ;; esac\nexec ${realCp} "$@"\n`); chmodSync(join(w2.root, '_bin', 'cp'), 0o755);
  const r = w2.run('deploy', { input: NEW });
  assert.equal(r.status, 3, r.stderr); assert.match(r.stderr, /could not save a copy of \.env/);
  assert.ok(!w2.called().some((c) => /compose|backup/.test(c)));
});

test('not enough free disk refuses first, with the numbers and the safe commands, and changes and pulls nothing (deploy, artex-image, rollback); 0 switches the check off', () => {
  const huge = '999999999';
  for (const [verb, input, key] of [['deploy', NEW, 'DEPLOY_MIN_FREE_MB'], ['artex-image', ARTEX_LINE('a'), 'DEPLOY_ARTEX_MIN_FREE_MB']]) {
    const w = world(); const before = w.env();
    const r = w.run(verb, { input, extraEnv: { [key]: huge } });
    assert.equal(r.status, 3, `${verb}: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, /only \d+ MB free on \/.*needs 999999999 MB/);
    assert.match(r.stderr, /never prune volumes, they hold people's files; docker image prune -a -f would also remove the previous release and the ARTEX image/);
    assert.equal(w.env(), before, `${verb}: .env untouched`);
    assert.ok(!existsSync(join(w.root, '.deploy', 'env.last-good')), `${verb}: not even the copy was made`);
    assert.ok(!w.called().some((c) => /pull|compose|backup/.test(c)), `${verb}: no pull, no up, no backup`);
  }
  const w = world(); assert.equal(w.run('deploy', { input: NEW }).status, 0);
  const r = w.run('rollback', { extraEnv: { DEPLOY_ROLLBACK_MIN_FREE_MB: huge } });
  assert.equal(r.status, 3, r.stderr); assert.match(r.stderr, /MB free/);
  assert.equal(world().run('deploy', { input: NEW, extraEnv: { DEPLOY_MIN_FREE_MB: '0' } }).status, 0);
});

// ---- the checkout: a deploy fast-forwards it from origin/main first (and only a deploy) ----
const git = (cwd, ...args) => {
  const r = spawnSync('git', ['-c', 'commit.gpgsign=false', '-c', 'user.name=t', '-c', 'user.email=t@example.org', '-c', 'init.defaultBranch=main', ...args], { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};
/** A deploy world whose directory is a real git checkout of a local bare "origin". push() adds a commit upstream. */
function gitWorld() {
  const w = world();
  const bare = join(w.root, '..', `origin-${Date.now()}-${Math.random().toString(36).slice(2)}.git`); dirs.push(bare);
  git(w.root, 'init', '-q'); git(w.root, 'add', 'infra', 'scripts'); git(w.root, 'commit', '-q', '-m', 'seed');
  git(w.root, 'init', '-q', '--bare', bare); git(w.root, 'remote', 'add', 'origin', bare); git(w.root, 'push', '-q', 'origin', 'main');
  const other = mkdtempSync(join(tmpdir(), 'other-')); dirs.push(other);
  git(other, 'clone', '-q', bare, '.');
  const push = (file, text) => { git(other, 'pull', '-q', '--ff-only', 'origin', 'main'); mkdirSync(join(other, file, '..'), { recursive: true }); writeFileSync(join(other, file), text); git(other, 'add', file); git(other, 'commit', '-q', '-m', `add ${file}`); git(other, 'push', '-q', 'origin', 'main'); return git(other, 'rev-parse', 'HEAD'); };
  return { w, bare, push, head: () => git(w.root, 'rev-parse', 'HEAD') };
}
const composePulls = (w) => w.called().filter((c) => /compose .* pull$/.test(c)).length;

test('a deploy brings the checkout up to date first (fast-forward from origin main), then deploys once, after the update', () => {
  const g = gitWorld(); const upstream = g.push('scripts/marker.txt', 'from upstream\n');
  const r = g.w.run('deploy', { input: NEW });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(g.head(), upstream); assert.ok(existsSync(join(g.w.root, 'scripts', 'marker.txt')), 'the new file is in the checkout');
  assert.match(r.stdout, /updating the checkout from origin\/main/); assert.match(r.stdout, /checkout moved [0-9a-f]{7} -> [0-9a-f]{7}/);
  const plain = world(); assert.equal(plain.run('deploy', { input: NEW }).status, 0);
  assert.equal(composePulls(g.w), composePulls(plain), 'started again from the updated script, but the release was deployed only once');
  assert.match(g.w.env(), new RegExp(`GATEWAY_IMAGE=${PREFIX}-gateway@sha256:${'a'.repeat(64)}`));
  const again = g.w.run('deploy', { input: NEW });
  assert.equal(again.status, 0, again.stderr); assert.match(again.stdout, /checkout already at [0-9a-f]{7}/);
});

test('when the update replaces deploy.sh itself, the deploy continues from the NEW text (the script starts itself again), never from the old one half read', () => {
  const g = gitWorld();
  const real = readFileSync(SCRIPT, 'utf8');
  const withMarker = (m) => real.replace('cmd_deploy() {\n', `cmd_deploy() {\n  echo "RAN-${m}-SCRIPT"\n`);
  assert.notEqual(withMarker('X'), real, 'the marker went in');
  mkdirSync(join(g.w.root, 'scripts', 'vps'), { recursive: true });
  const inRoot = join(g.w.root, 'scripts', 'vps', 'deploy.sh');
  writeFileSync(inRoot, withMarker('OLD')); git(g.w.root, 'add', 'scripts'); git(g.w.root, 'commit', '-q', '-m', 'old script'); git(g.w.root, 'push', '-q', 'origin', 'main');
  g.push('scripts/vps/deploy.sh', withMarker('NEW'));
  const r = g.w.run('deploy', { input: NEW, script: inRoot });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /RAN-NEW-SCRIPT/); assert.doesNotMatch(r.stdout, /RAN-OLD-SCRIPT/);
  assert.equal(r.stdout.match(/RAN-NEW-SCRIPT/g).length, 1, 'the deploy ran once');
});

test('the checkout is never forced: local changes, another branch, local commits or an unreachable origin all refuse with nothing changed and nothing run', () => {
  const cases = {
    'local changes': (g) => writeFileSync(join(g.w.root, 'scripts', 'backup.sh'), '#!/bin/sh\necho tampered\n'),
    'another branch': (g) => git(g.w.root, 'switch', '-q', '-c', 'topic'),
    'local commits': (g) => { writeFileSync(join(g.w.root, 'scripts', 'local.txt'), 'x'); git(g.w.root, 'add', 'scripts/local.txt'); git(g.w.root, 'commit', '-q', '-m', 'local'); g.push('scripts/up.txt', 'y'); },
    'an unreachable origin': (g) => git(g.w.root, 'remote', 'set-url', 'origin', join(g.w.root, 'no-such-repo.git')),
  };
  const messages = { 'local changes': /local changes/, 'another branch': /not main/, 'local commits': /cannot be fast-forwarded/, 'an unreachable origin': /could not fetch origin main/ };
  for (const [name, setup] of Object.entries(cases)) {
    const g = gitWorld(); setup(g);
    const before = g.w.env(), head = g.head();
    const r = g.w.run('deploy', { input: NEW });
    assert.equal(r.status, 3, `${name}: ${r.stdout}${r.stderr}`); assert.match(r.stderr, messages[name], name);
    assert.equal(g.w.env(), before, `${name}: .env untouched`); assert.equal(g.head(), head, `${name}: HEAD unchanged`);
    assert.deepEqual(g.w.called(), [], `${name}: no docker, no backup`);
  }
});

test('DEPLOY_GIT_PULL=0 skips the update even when origin cannot be reached; a directory that is not a git checkout is deployed as it is; rollback and status never touch git', () => {
  const g = gitWorld(); git(g.w.root, 'remote', 'set-url', 'origin', join(g.w.root, 'no-such-repo.git'));
  const r = g.w.run('deploy', { input: NEW, extraEnv: { DEPLOY_GIT_PULL: '0' } });
  assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /DEPLOY_GIT_PULL=0/);
  const viaEnvFile = gitWorld(); git(viaEnvFile.w.root, 'remote', 'set-url', 'origin', join(viaEnvFile.w.root, 'no-such-repo.git'));
  writeFileSync(viaEnvFile.w.envPath, `${viaEnvFile.w.env()}DEPLOY_GIT_PULL=0\n`);
  assert.equal(viaEnvFile.w.run('deploy', { input: NEW }).status, 0, 'the setting can live in .env');
  const rb = g.w.run('rollback'); assert.equal(rb.status, 0, rb.stdout + rb.stderr); assert.doesNotMatch(rb.stdout, /updating the checkout/);
  const st = g.w.run('status'); assert.equal(st.status, 0, st.stderr); assert.doesNotMatch(st.stdout, /updating the checkout/);
  const plain = world(); const p = plain.run('deploy', { input: NEW });
  assert.equal(p.status, 0, p.stderr); assert.match(p.stdout, /is not a git checkout: not updated/);
});

// ---- a short disk: the script frees what only this project no longer needs, then looks again ----
const ARTEX_IMG = `${PREFIX}-sandbox-artex@sha256:${'e'.repeat(64)}`;
const refsOf = (rel) => rel.split('\n').filter(Boolean).map((l) => l.replace(/^[A-Z_]+=/, ''));
const FOREIGN = `ghcr.io/other/app@sha256:${'f'.repeat(64)}`;
/** A world whose df reports 1000 MB free until an image has been removed (then 9000), and whose docker lists the given images. */
function shortWorld(images) {
  const w = world({ env: BASE_ENV(OLD, `ARTEX_SANDBOX_IMAGE=${ARTEX_IMG}\n`) });
  mkdirSync(join(w.root, '.deploy'), { recursive: true });
  writeFileSync(join(w.root, '.deploy', 'previous.env'), release('d'));
  const freed = join(w.root, 'freed'), list = join(w.root, 'images');
  writeFileSync(list, images.join('\n') + '\n');
  writeFileSync(join(w.root, '_bin', 'df'), `#!/bin/sh\necho "Filesystem 1024-blocks Used Available Capacity Mounted"\nif [ -f "${freed}" ]; then echo "/dev/x 99999999 1 9437184 1% /"; else echo "/dev/x 99999999 1 1024000 99% /"; fi\n`);
  chmodSync(join(w.root, '_bin', 'df'), 0o755);
  const extra = { DEPLOY_MIN_FREE_MB: '5000', STUB_IMAGES: list, STUB_FREED: freed };
  return { w, extra, removed: () => w.called().filter((c) => c.startsWith('docker rmi ')).map((c) => c.slice('docker rmi '.length)) };
}

test('a short disk: only this project\'s images that no release, no saved release and not the ARTEX image need are removed, then the deploy goes on', () => {
  const c = release('c');
  const { w, extra, removed } = shortWorld([...refsOf(OLD), ...refsOf(release('d')), ...refsOf(c), ARTEX_IMG, FOREIGN]);
  const r = w.run('deploy', { input: NEW, extraEnv: extra });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(removed().sort(), refsOf(c).sort(), 'exactly the images no release needs; not the running or previous release, not the ARTEX image, not anything of another project');
  assert.match(r.stdout, /removing this project's old unused images and the build cache first \(volumes are never touched\)/);
  assert.match(r.stdout, /enough room now/);
  assert.ok(w.called().some((x) => /^docker builder prune -f/.test(x)), 'the build cache is cleared too');
  assert.ok(!w.called().some((x) => /volume (prune|rm)|system prune|image prune|rmi .*-f/.test(x)), 'never a volume, never a blanket prune, never a forced removal');
  assert.ok(!existsSync(join(w.root, '.deploy', `keep.${'x'}`)) && !readdirSync(join(w.root, '.deploy')).some((f) => f.startsWith('keep.')), 'the scratch list is removed');
});

test('a short disk that frees nothing still refuses with nothing changed; DEPLOY_AUTO_PRUNE=0 removes nothing at all; an image a container uses is left alone', () => {
  const c = release('c');
  const stuck = shortWorld([...refsOf(OLD), ...refsOf(c)]);
  const before = stuck.w.env();
  const r = stuck.w.run('deploy', { input: NEW, extraEnv: { ...stuck.extra, STUB_RMI_FAIL: refsOf(c).join(' ') } });
  assert.equal(r.status, 3, r.stdout + r.stderr); assert.match(r.stderr, /only 1000 MB free on \/.*needs 5000 MB/);
  assert.equal(stuck.w.env(), before, '.env untouched');
  assert.ok(!stuck.w.called().some((x) => /pull|compose|backup/.test(x)), 'nothing pulled or started');
  const off = shortWorld([...refsOf(OLD), ...refsOf(c)]);
  const r0 = off.w.run('deploy', { input: NEW, extraEnv: { ...off.extra, DEPLOY_AUTO_PRUNE: '0' } });
  assert.equal(r0.status, 3, r0.stderr); assert.deepEqual(off.removed(), []); assert.ok(!off.w.called().some((x) => /builder prune/.test(x)));
});

test('a short disk with no saved release to compare against removes no image (it cannot tell which are needed)', () => {
  const w = world({ env: BASE_ENV() }); // no image lines anywhere, no .deploy
  const list = join(w.root, 'images'), freed = join(w.root, 'freed');
  writeFileSync(list, refsOf(release('c')).join('\n') + '\n');
  writeFileSync(join(w.root, '_bin', 'df'), '#!/bin/sh\necho "Filesystem 1024-blocks Used Available Capacity Mounted"\necho "/dev/x 99999999 1 1024000 99% /"\n'); chmodSync(join(w.root, '_bin', 'df'), 0o755);
  const r = w.run('deploy', { input: NEW, extraEnv: { DEPLOY_MIN_FREE_MB: '5000', STUB_IMAGES: list, STUB_FREED: freed } });
  assert.equal(r.status, 3, r.stderr); assert.match(r.stdout, /no saved release found, so no old image was removed/);
  assert.ok(!w.called().some((x) => /^docker rmi/.test(x)));
});

test('the ARTEX image wants more room than a release by default (it is about 9 GB), and the thresholds are the documented ones', () => {
  const src = readFileSync(SCRIPT, 'utf8');
  assert.match(src, /DEPLOY_MIN_FREE_MB:-6144/); assert.match(src, /DEPLOY_ARTEX_MIN_FREE_MB:-12288/); assert.match(src, /DEPLOY_ROLLBACK_MIN_FREE_MB:-200/);
  assert.match(src, /never prune volumes/);
});

test('restart SERVICE: recreates exactly that one service with the current .env, pulls nothing, changes nothing in .env, writes the log line', () => {
  for (const svc of ['gateway', 'sandbox-runner', 'llm-proxy', 'egress-proxy', 'proxy']) {
    for (const how of ['ssh', 'hand']) {
      const w = world({ env: BASE_ENV(OLD, 'LIMIT_WAIT_SECONDS=45\n') }); const before = w.env();
      const r = how === 'ssh' ? w.run('', { sshCommand: `restart ${svc}` }) : w.run(['restart', svc]);
      assert.equal(r.status, 0, `${svc} (${how}): ${r.stderr}${r.stdout}`);
      const ups = w.called().filter((c) => / up /.test(c));
      assert.equal(ups.length, 1, 'one compose up');
      assert.match(ups[0], new RegExp(`up -d --no-build --no-deps --force-recreate ${svc}$`), 'only that service, recreated, no build');
      assert.ok(!w.called().some((c) => /compose.* pull|^docker pull|backup/.test(c)), 'nothing pulled, no backup');
      assert.equal(w.env(), before, '.env is byte for byte as it was');
      assert.match(readFileSync(join(w.root, '.deploy', 'log'), 'utf8'), new RegExp(`restart ${svc}\\n$`));
      assert.ok(!r.stdout.includes('sk-super-secret') && !r.stderr.includes('sk-super-secret'), 'no secret printed');
    }
  }
});

test('restart: any other service name, no name, an extra word or anything shell-like is refused before a single command runs', () => {
  const w = world();
  for (const cmd of ['restart', 'restart ', 'restart all', 'restart bogus', 'restart gateway llm-proxy', 'restart gateway; id', 'restart $(id)', 'restart --all', 'restart ../gateway', 'restart Gateway',
    'restart gateway\nrestart llm-proxy', 'restart  gateway', 'restart caddy', 'restart sandbox-runner ']) {
    const r = w.run('', { sshCommand: cmd });
    assert.equal(r.status, 2, `${JSON.stringify(cmd)} must be refused`);
  }
  assert.deepEqual(w.called(), [], 'nothing ran');
});

test('restart: a service that does not come back healthy exits 4 and leaves .env as it was; the preconditions refuse first, with nothing run', () => {
  const w = world(); const before = w.env();
  const r = w.run('', { sshCommand: 'restart gateway', extraEnv: { STUB_BAD: '^DOMAIN=' } });
  assert.equal(r.status, 4, r.stdout + r.stderr);
  assert.match(r.stderr, /did not come back healthy/);
  assert.equal(w.env(), before);
  const c = world(); assert.equal(c.run('', { sshCommand: 'restart gateway', extraEnv: { STUB_CURL_FAIL: '1' } }).status, 4, 'the gateway must also answer over HTTPS');
  const open = world({ mode: 0o644 });
  assert.equal(open.run('', { sshCommand: 'restart llm-proxy' }).status, 3);
  assert.ok(!open.called().some((x) => / up /.test(x)), 'a refused restart recreates nothing');
  const down = world(); assert.equal(down.run('', { sshCommand: 'restart llm-proxy', extraEnv: { STUB_DOCKER_DOWN: '1' } }).status, 3);
});
