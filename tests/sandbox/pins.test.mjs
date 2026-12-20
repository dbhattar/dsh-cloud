// E3: what makes a rebuild reproducible. No Docker needed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, readdirSync, writeFileSync, mkdtempSync, mkdirSync, cpSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const read = (p) => readFileSync(join(ROOT, p), 'utf8');

test('every base image in the Dockerfiles and compose files is pinned by tag and digest', () => {
  const out = execFileSync(join(ROOT, 'scripts/pin-images.sh'), ['--check'], { encoding: 'utf8' });
  assert.match(out, /images are pinned by digest/);
});

test('the pin check fails on a floating tag', () => {
  const copy = mkdtempSync(join(tmpdir(), 'pins-'));
  cpSync(join(ROOT, 'scripts'), join(copy, 'scripts'), { recursive: true });
  cpSync(join(ROOT, 'runner'), join(copy, 'runner'), { recursive: true });
  const f = join(copy, 'runner', 'Dockerfile');
  writeFileSync(f, readFileSync(f, 'utf8').replace(/FROM node:[^ \n]+/, 'FROM node:24-slim'));
  const r = spawnSync(join(copy, 'scripts/pin-images.sh'), ['--check'], { encoding: 'utf8' });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /runner\/Dockerfile: node:24-slim/);
});

test('all service images share one Node base, and CI uses the same Node version', () => {
  const froms = ['runner', 'gateway', 'llm-proxy', 'egress-proxy', 'sandbox']
    .flatMap((d) => [...read(`${d}/Dockerfile`).matchAll(/^FROM (node:[^ \n]+)/gm)].map((m) => m[1]));
  assert.equal(new Set(froms).size, 1, `one pinned Node base everywhere: ${[...new Set(froms)]}`);
  const version = /node:(\d+\.\d+\.\d+)-slim@/.exec(froms[0])[1];
  assert.match(read('.github/workflows/ci.yml'), new RegExp(`node-version: ${version.replace(/\./g, '\\.')}`));
});

test('sandbox/harness.lock records commit, version and a content hash', () => {
  const lock = read('sandbox/harness.lock');
  assert.match(lock, /^commit=[0-9a-f]{40}$/m);
  assert.match(lock, /^source_hash=[0-9a-f]{64}$/m);
  assert.match(lock, /^version=\S+$/m);
});

test('CI pins its actions by commit and runs the unit suites; every workflow job has a timeout', () => {
  const ci = read('.github/workflows/ci.yml');
  for (const m of ci.matchAll(/uses: (\S+)/g)) assert.match(m[1], /@[0-9a-f]{40}$/, `action not pinned by commit: ${m[1]}`);
  assert.match(ci, /tests\/run\.sh unit/);
  const jobs = ci.slice(ci.indexOf('\njobs:')).split(/^  (?=[a-z]+:[ \t]*\n)/m).slice(1);
  assert.ok(jobs.length >= 4);
  for (const j of jobs) assert.match(j, /timeout-minutes:/, j.split('\n')[0]);
  assert.ok(readdirSync(join(ROOT, '.github')).includes('dependabot.yml'));
});

test('the images workflow: actions pinned by commit, a timeout, the harness fetched at the locked commit and built --locked, pushed by script, never to a floating tag', () => {
  const y = read('.github/workflows/images.yml');
  for (const m of y.matchAll(/uses: (\S+)/g)) assert.match(m[1], /@[0-9a-f]{40}$/, `action not pinned by commit: ${m[1]}`);
  assert.match(y, /timeout-minutes:/);
  assert.match(y, /ref: \$\{\{ steps\.lock\.outputs\.commit \}\}/);
  assert.match(y, /scripts\/build-harness\.sh --locked/);
  assert.match(y, /scripts\/publish-images\.sh --registry/);
  assert.match(y, /persist-credentials: false/);
  assert.doesNotMatch(y, /:latest/);
  assert.doesNotMatch(y, /pull_request/, 'nothing that runs on a pull request may push images or see the harness token');
});

test('the deploy job: approval through the production environment, main only, least privilege, secrets only there, a pinned host key, nothing inline in scripts', () => {
  const y = read('.github/workflows/images.yml');
  const at = y.indexOf('\n  deploy:');
  assert.ok(at > 0, 'there is a deploy job');
  const build = y.slice(y.indexOf('\njobs:'), at), deploy = y.slice(at); // the build job's own lines: the header comment names the settings
  // who can reach it, and what it waits for
  assert.match(deploy, /needs: publish/);
  assert.match(deploy, /if: github\.event_name == 'push' \|\| inputs\.deploy/, 'only a release tag, or a manual run that asked for it');
  assert.match(y, /tags: \['v\*'\]/);
  assert.match(deploy, /environment: production/, 'the production environment is where required reviewers are set');
  assert.match(deploy, /concurrency:\n\s+group: deploy-production\n\s+cancel-in-progress: false/, 'one deploy at a time, and a running one is never cancelled');
  assert.match(deploy, /git merge-base --is-ancestor "\$GITHUB_SHA" origin\/main/, 'a commit that is not on main is refused');
  assert.match(deploy, /fetch-depth: 0/);
  assert.doesNotMatch(y, /workflow_run|pull_request/, 'nothing triggers it from a pull request or from another workflow');
  // least privilege: nothing can write by default, only the build job may push packages
  assert.match(y, /^permissions:\n  contents: read\n/m);
  assert.match(build, /publish:[\s\S]*permissions:\n\s+contents: read\n\s+packages: write/);
  assert.match(deploy, /permissions:\n\s+contents: read\n/);
  assert.doesNotMatch(deploy, /packages: write|contents: write|id-token/);
  // secrets: the deploy key lives in the deploy job only, and the build job's token never goes near the server
  assert.ok(!build.includes('DEPLOY_'), 'the build job never sees a deploy secret or variable');
  assert.ok(!deploy.includes('HARNESS_REPO_TOKEN') && !deploy.includes('github.token'), 'the deploy job holds neither the harness token nor the registry login');
  assert.match(deploy, /secrets\.DEPLOY_SSH_KEY/);
  // SSH: a pinned host key, keys only, one command, the digests on stdin, and the key is removed whatever happens
  assert.match(deploy, /StrictHostKeyChecking=yes/);
  assert.match(deploy, /UserKnownHostsFile="\$HOME\/\.ssh\/known_hosts"/);
  assert.match(deploy, /BatchMode=yes/);
  assert.match(deploy, /IdentitiesOnly=yes/);
  assert.doesNotMatch(y, /StrictHostKeyChecking=(no|accept-new)|UserKnownHostsFile=\/dev\/null|ssh-keyscan/, 'the host key is pinned in advance, never trusted on first use in CI');
  assert.match(deploy, /deploy < images\.env/);
  assert.match(deploy, /if: always\(\)\n\s+run: rm -f "\$HOME\/\.ssh\/deploy_key"/);
  assert.match(deploy, /scripts\/smoke\.sh --domain "\$DEPLOY_DOMAIN"/);
  // the digests are checked here too, before they leave the runner
  assert.match(deploy, /images\.env must hold exactly five lines/);
  assert.match(deploy, /@sha256:\[0-9a-f\]\{64\}/);
  // no expression inside a script: values reach scripts through env, so a variable cannot become shell code
  for (const block of y.matchAll(/^( +)run: \|\n((?:\1 .*\n|\s*\n)+)/gm)) assert.doesNotMatch(block[2], /\$\{\{/, `an expression inside a run block:\n${block[2].slice(0, 160)}`);
  for (const line of y.split('\n').filter((l) => /^\s+run: [^|]/.test(l))) assert.doesNotMatch(line, /\$\{\{/, `an expression inside a one-line run: ${line.trim()}`);
});

test('the ARTEX image workflow: manual only, actions pinned by commit, nothing from a pull request, the same approval and key rules as the images workflow, one digest line checked before it leaves the runner', () => {
  const y = read('.github/workflows/artex-image.yml');
  for (const m of y.matchAll(/uses: (\S+)/g)) assert.match(m[1], /@[0-9a-f]{40}$/, `action not pinned by commit: ${m[1]}`);
  assert.match(y, /^on:\n  workflow_dispatch:/m);
  assert.doesNotMatch(y, /pull_request|workflow_run|\n  push:|schedule:/, 'only a person starting it can build or deploy it');
  assert.doesNotMatch(y, /:latest/);
  assert.doesNotMatch(y, /HARNESS_REPO_TOKEN/, 'the ARTEX build needs no harness and no harness token');
  assert.match(y, /persist-credentials: false/);
  assert.match(y, /scripts\/publish-images\.sh --artex --registry/);
  const at = y.indexOf('\n  deploy:');
  const build = y.slice(y.indexOf('\njobs:'), at), deploy = y.slice(at);
  for (const j of [build, deploy]) assert.match(j, /timeout-minutes:/);
  assert.match(y, /^permissions:\n  contents: read\n/m);
  assert.match(build, /publish:[\s\S]*permissions:\n\s+contents: read\n\s+packages: write/);
  assert.doesNotMatch(deploy, /packages: write|contents: write|id-token/);
  assert.ok(!build.includes('DEPLOY_'), 'the build job never sees a deploy secret or variable');
  assert.ok(!deploy.includes('github.token'), 'the deploy job holds no registry login');
  assert.match(deploy, /needs: publish/);
  assert.match(deploy, /if: inputs\.deploy/);
  assert.match(deploy, /environment: production/);
  assert.match(deploy, /concurrency:\n\s+group: deploy-production\n\s+cancel-in-progress: false/, 'it shares the lock with the other deploy: never two at once');
  assert.match(deploy, /git merge-base --is-ancestor "\$GITHUB_SHA" origin\/main/);
  assert.match(deploy, /StrictHostKeyChecking=yes/);
  assert.match(deploy, /BatchMode=yes/);
  assert.doesNotMatch(y, /StrictHostKeyChecking=(no|accept-new)|UserKnownHostsFile=\/dev\/null|ssh-keyscan/);
  assert.match(deploy, /artex-image < artex\.env/);
  assert.match(deploy, /artex\.env must hold exactly one line/);
  assert.match(deploy, /ARTEX_SANDBOX_IMAGE=\$\{repo\}-sandbox-artex@sha256:\[0-9a-f\]\{64\}/);
  assert.match(deploy, /if: always\(\)\n\s+run: rm -f "\$HOME\/\.ssh\/deploy_key"/);
  for (const block of y.matchAll(/^( +)run: \|\n((?:\1 .*\n|\s*\n)+)/gm)) assert.doesNotMatch(block[2], /\$\{\{/, `an expression inside a run block:\n${block[2].slice(0, 160)}`);
  for (const line of y.split('\n').filter((l) => /^\s+run: [^|]/.test(l))) assert.doesNotMatch(line, /\$\{\{/, `an expression inside a one-line run: ${line.trim()}`);
});

test('the ARTEX egress proxy in compose: the same image, strict scope, its own role, no published port, targets and ports from ARTEX settings and the one target of the automatic scan only, and the runner is told to use it', () => {
  const yml = read('infra/docker-compose.gateway.yml');
  const block = (name) => { const m = new RegExp(`\\n  ${name}:\\n([\\s\\S]*?)(?=\\n  [a-z][a-z-]*:\\n|\\n[a-z]|$)`).exec(yml); assert.ok(m, `service ${name}`); return m[1]; };
  const artex = block('egress-proxy-artex');
  assert.match(artex, /image: \$\{EGRESS_PROXY_IMAGE:-dshcloud-egress-proxy:latest\}/, 'the same image as the other proxy: one more image to pin or release is not needed');
  assert.match(artex, /EGRESS_SCOPE_STRICT: "1"/, 'strict: an empty target list means no target');
  assert.match(artex, /dsh-cloud\.role: egress-proxy-artex/);
  assert.match(artex, /EGRESS_ALLOW_HOSTS: \$\{PENTEST_TARGET_HOST:-\},\$\{ARTEX_EGRESS_ALLOW_HOSTS:-\}/, 'the ARTEX list, plus the one host the automatic scan is set up to test');
  assert.match(artex, /ALLOWED_PORTS: \$\{ARTEX_EGRESS_ALLOWED_PORTS:-80,443\}/);
  assert.doesNotMatch(artex, /\$\{EGRESS_ALLOW_HOSTS|\$\{EGRESS_ALLOWED_PORTS/, 'the main proxy\'s scope never leaks into the ARTEX one');
  assert.doesNotMatch(artex, /\n    ports:/, 'no published port');
  assert.match(artex, /<<: \*hardening/);
  assert.match(artex, /expose:\n      - "3128"/);
  assert.match(block('sandbox-runner'), /ARTEX_EGRESS_PROXY_URL: http:\/\/egress-proxy-artex:3128/);
  assert.doesNotMatch(block('egress-proxy'), /EGRESS_SCOPE_STRICT/, 'the main proxy is not strict');
  assert.match(read('scripts/vps/deploy.sh'), /SERVICES="[^"]*\begress-proxy-artex\b/, 'a deploy waits for it too');
});

test('compose takes the five images from the environment (registry digests on a server) and defaults to the local names', () => {
  const yml = read('infra/docker-compose.gateway.yml');
  for (const v of ['GATEWAY_IMAGE', 'RUNNER_IMAGE', 'LLM_PROXY_IMAGE', 'EGRESS_PROXY_IMAGE']) assert.match(yml, new RegExp(`image: \\$\\{${v}:-dshcloud-[a-z-]+:latest\\}`), v);
  assert.match(yml, /image: \$\{SANDBOX_IMAGE:-dsh-sandbox:latest\}/);
  assert.match(yml, /SANDBOX_IMAGE: \$\{SANDBOX_IMAGE:-dsh-sandbox:latest\}/);
});

test('the sandbox image refuses a harness that was not built from a commit when asked to', () => {
  const d = read('sandbox/Dockerfile');
  assert.match(d, /ARG REQUIRE_CLEAN_HARNESS=0\nRUN \[ "\$REQUIRE_CLEAN_HARNESS" = 0 \] \|\| grep -qx 'dirty=no' \/opt\/dsh\/BUILD_INFO/);
});

test('the pin check exempts only our own five locally built images: a floating base in a compose image variable still fails', () => {
  const copy = mkdtempSync(join(tmpdir(), 'pins-'));
  cpSync(join(ROOT, 'scripts'), join(copy, 'scripts'), { recursive: true });
  mkdirSync(join(copy, 'infra'));
  writeFileSync(join(copy, 'infra', 'docker-compose.x.yml'), 'services:\n  a:\n    image: ${GATEWAY_IMAGE:-dshcloud-gateway:latest}\n  b:\n    image: ${OTHER_IMAGE:-node:latest}\n');
  const r = spawnSync(join(copy, 'scripts/pin-images.sh'), ['--check'], { encoding: 'utf8' });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /OTHER_IMAGE/);
  assert.doesNotMatch(r.stderr, /GATEWAY_IMAGE/);
});

test('build-harness.sh copies the build out of an image, not with the local exporter that stalled on this tree, and stages the locked commit when --locked', () => {
  const s = read('scripts/build-harness.sh').split('\n').filter((l) => !l.trim().startsWith('#')).join('\n');
  assert.doesNotMatch(s, /--output/);
  assert.match(s, /docker cp "\$CID:\/\." "\$OUT\.tmp"/);
  assert.match(s, /stage-harness\.sh --commit "\$\(sed -n 's\/\^commit=\/\/p' sandbox\/harness\.lock\)"/);
});
