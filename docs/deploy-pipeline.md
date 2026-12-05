# The deploy pipeline: from a release tag to the server

Written 2026-12-04. It finishes the plan in the "Deployment pipeline and VPS requirements" section of [security-review.md](security-review.md). Read [deploy-images.md](deploy-images.md) (how the images are built and pinned) and [deploy-first-vps.md](deploy-first-vps.md) (the first deployment, by hand) first: this pipeline updates a server that exists, and the first release goes out by hand as that guide says.

**Status: built and tested in isolation; never run on GitHub or on a real server.** "What is verified" at the end says exactly what that means. Expect the first real run to show something the tests could not.

## How a release reaches the server

```
 git tag v0.2.0  ──▶  images workflow: build the five images from the locked harness, push them by digest ──▶ images.env (five digest lines)
                                                                                                                │
                      reviewer approves in the GitHub Environment "production"  ◀── the deploy job waits ◀──────┘
                                   │
                                   ▼
        deploy job: is the commit on main? are the five lines well formed?  ──ssh (pinned host key, one key)──▶  server: scripts/vps/deploy.sh
                                                                                                                   │ lock, checks, encrypted backup,
        smoke test from outside: HTTPS health, redirect, HSTS, WebSocket refused without a session  ◀──────────── pull, up --no-build, wait healthy,
                                                                                                                   │ HTTPS check on the server; roll back on failure
```

1. **Trigger.** Pushing a tag `v*` builds and then deploys. Running the **images** workflow by hand builds, and deploys only if its **Deploy** box is ticked. A pull request never builds, publishes or deploys.
2. **Build** (the existing `publish` job): the harness at the commit in `sandbox/harness.lock`, the five images, pushed to ghcr.io; the digests are saved as the artifact `images-env`.
3. **Approval.** The `deploy` job is in the GitHub Environment `production`, which holds the deploy secrets and the list of required reviewers. Until a reviewer approves, the job does not start and nothing reaches the server. Look at the commit and the digests in the run summary before approving.
4. **Checks before anything is sent.** The commit must be reachable from `origin/main` (a tag or a manual run on another branch is refused); the five lines must be exactly `GATEWAY_IMAGE`, `RUNNER_IMAGE`, `LLM_PROXY_IMAGE`, `EGRESS_PROXY_IMAGE`, `SANDBOX_IMAGE`, each `ghcr.io/<this repository>-<service>@sha256:<64 hex>`; `DEPLOY_HOST`, `DEPLOY_USER` and `DEPLOY_DOMAIN` must look like a host, a user and a domain (so a variable cannot become an ssh option).
5. **SSH.** The deploy key is written for this job only, the server's host key comes from the variable `DEPLOY_KNOWN_HOSTS` (`StrictHostKeyChecking=yes`, never trust-on-first-use), and the key is deleted at the end whatever happens. The five lines go over standard input to the command `deploy`.
6. **On the server**, `scripts/vps/deploy.sh` is the *forced command* of that key: whatever the client asks for, only the three verbs `deploy`, `rollback` and `status` exist. For `deploy` it:
   1. takes a lock (one deploy at a time) and checks `.env` (mode 600; `DOMAIN` and `DSH_IMAGE_PREFIX` set; gVisor registered; `SANDBOX_RUNTIME` not weakened; `ALLOW_INSECURE_RUNTIME` not `true`);
   2. re-checks the five lines against `DSH_IMAGE_PREFIX` in the **server's** `.env`, so even a stolen key or a compromised workflow can only name this project's images, by digest;
   3. when the stack already holds data, takes an **encrypted, restore-checked backup** (`DSH_BACKUP_RECIPIENT`); if that fails or the recipient is missing it stops with nothing changed;
   4. saves the five lines now in `.env` as the previous release, and writes the new ones (everything else in `.env` is kept, mode 600, never printed);
   5. `docker compose pull`, `up -d --no-build --remove-orphans`, waits until gateway, runner, llm-proxy and egress-proxy are healthy, then asks the gateway for `/gw/healthz` through Caddy with the **real certificate**;
   6. if anything in 5 fails, puts the previous digests back and starts them (from the images already on the disk first, so it works while the registry is down) and exits 4; with no previous release it says so (exit 5).
7. **Smoke test from outside** (`scripts/smoke.sh`, run by the job against `DEPLOY_DOMAIN`): health over HTTPS with a valid certificate, the HTTP to HTTPS redirect, HSTS, and an unauthenticated WebSocket upgrade answered 401. It starts no workspace and sends no credentials.

## One-time setup

Do these once, after the first by-hand deployment works ([deploy-first-vps.md](deploy-first-vps.md)).

1. **Make a key for CI** on your laptop, with no passphrase (CI cannot type one; the key is only useful through the forced command):
   ```
   ssh-keygen -t ed25519 -f ~/dsh-ci-deploy -C "dsh-cloud CI deploy" -N ""
   ```
2. **Give the public half to the server**, with the settings the deploy script checks. Copy `~/dsh-ci-deploy.pub` to the server, then as root in `/opt/dsh-cloud` (replace the values; the `env` phase only *adds* a missing setting to your existing `.env`, it never changes one):
   ```
   scripts/vps/setup.sh --only deploy,env --domain cloud.example.com \
     --deploy-key-file /root/dsh-ci-deploy.pub \
     --image-prefix ghcr.io/dbhattar/dsh-cloud \
     --backup-recipient age1...
   ```
   It refuses a private key, several keys, a key with options already in front, and the key you use to log in yourself (that would leave an unrestricted line next to the restricted one). It prints the host key fingerprint of the server.
3. **The host key line for CI.** On the server: `cat /etc/ssh/ssh_host_ed25519_key.pub`. Build one line, `<DEPLOY_HOST> ssh-ed25519 AAAA...` (the host as CI will connect to it, then the first two fields of that file), and compare its fingerprint with the one `setup.sh` printed (`ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`). This pins the server in advance, so CI never has to trust it on first connection.
4. **GitHub: the Environment.** Repository **Settings, Environments, New environment**, name `production`:
   - **Required reviewers:** yourself (and anyone else who may approve a deploy). Tick *Prevent self-review* only if there is a second reviewer.
   - **Deployment branches and tags:** selected, `main` and the tag pattern `v*`.
   - **Environment secret** `DEPLOY_SSH_KEY`: the whole contents of `~/dsh-ci-deploy` (the private key).
   - **Environment variables:** `DEPLOY_HOST` (the server's name or address), `DEPLOY_USER` (`dsh`), `DEPLOY_DOMAIN` (`cloud.example.com`), `DEPLOY_KNOWN_HOSTS` (the line from step 3).
5. **Protect release tags.** Repository **Settings, Rules, Rulesets**: a tag ruleset for `v*` so that only admins can create them. Approval already gates the deploy; this stops anyone else from asking for one.
6. **Delete `~/dsh-ci-deploy`** from your laptop once the secret is saved.
7. If the **images** run has never succeeded, do that first ([deploy-first-vps.md](deploy-first-vps.md), step 2): the deploy job needs its artifact.

## Releasing

```
git switch main && git pull --ff-only origin main
git tag v0.2.0 && git push origin v0.2.0
```

The images build (tens of minutes), GitHub asks the reviewers to approve the deploy, and after approval the job deploys and smoke-tests. A green run means: new digests in the server's `.env`, services healthy, the site answering over HTTPS from outside. Without a tag: **Actions, images, Run workflow** on `main` with **Deploy** ticked.

## Looking, and rolling back

On the server, as the deploy user, in `/opt/dsh-cloud` (your own login key; the CI key cannot run these as a shell):

```
scripts/vps/deploy.sh status      # the release running, the previous one, service health, the last log lines
scripts/vps/deploy.sh rollback    # put the previous release back (takes a backup first, then swaps: a second rollback undoes the first)
```

A deploy that fails its checks rolls back by itself and the job fails with the reason (exit 4). If the rollback fails too (exit 5) the previous digests stay in `/opt/dsh-cloud/.deploy/previous.env`; look at `docker compose ps` and `logs`. Releases are also recorded in `.deploy/releases/` (the last twenty) and `.deploy/log`.

**A rollback does not undo data.** It puts the previous code on the current database. That is safe only while schema changes are additive, which they are today (`CREATE ... IF NOT EXISTS` and `ADD COLUMN` with a default, no `DROP` or `RENAME`); `tests/gateway/schema-additive.test.mjs` fails if a change breaks that. To go back to the *data* of before a release, restore the backup the deploy took ([backup.md](backup.md)).

## What each credential can do

| Credential | Can | Cannot |
| --- | --- | --- |
| The CI deploy key (forced command, `restrict`) | run `scripts/vps/deploy.sh` with the verbs deploy, rollback, status; send five digest lines | open a shell, forward ports, run any other command, read `.env`, choose a registry or repository, send a tag, run `restart.sh --wipe` or `compose down -v` |
| The GitHub Environment `production` | hold the key and the host settings; decide who approves | be read by the build job, a pull request or another workflow (the secrets exist only for the `deploy` job, after approval) |
| The reviewer | approve or refuse a deploy | skip the checks on the server |
| Whoever controls this repository's workflows and the registry namespace | change what a release contains | nothing below stops this: **there is no image signing or scanning yet**. A compromised GitHub account or a reviewer who approves without looking can deploy bad images under the right names. Turn on 2FA, require reviews on pull requests to `main`, and read the commit and the digests before approving |

The deploy user is in the `docker` group, which is root-equivalent on the host. That is why its key is limited to one command, and why that command checks its input and never builds, evaluates input, sources `.env` or turns certificate checking off (tests enforce each of these).

## If something goes wrong

| Symptom | Likely cause |
| --- | --- |
| The deploy job does not start | It is waiting for a reviewer (the Environment), or the commit is not on `main`, or the Environment settings above are missing. |
| `secret DEPLOY_SSH_KEY is not set` / `variable ... must be` | An Environment setting from step 4 is missing or malformed. |
| `Host key verification failed` | `DEPLOY_KNOWN_HOSTS` does not match the server (wrong host name in the line, or the server was rebuilt). Rebuild the line from the server's current host key. |
| `Permission denied (publickey)` | The public key was not installed with the `deploy` phase, or it is not for `DEPLOY_USER`. |
| exit 2, `the input must be exactly the five lines` | `DSH_IMAGE_PREFIX` on the server differs from the registry path of this repository. |
| exit 3 with a reason | Refused before anything changed: `.env` mode or missing setting, Docker down, gVisor missing, no `DSH_BACKUP_RECIPIENT` over existing data, the backup failed, or another deploy is running. |
| exit 4 | The new release failed its health or HTTPS check and the previous release is running again. Read `docker compose logs` of the new one (they are gone with it: `status` and the log say which digests failed). |
| exit 5 | Failed and could not go back. Read `docker compose ps`; the previous digests are in `.deploy/previous.env`. |
| The smoke test fails after a green deploy | Something outside the server: DNS, a firewall in front of it, or a certificate that is not valid from the internet. The server's own check passed, so nothing was rolled back; look and, if needed, `rollback`. |

## What is verified, and what is not

**Verified** (tests in this repository, run on a Mac, no server, no GitHub):
- `scripts/vps/deploy.sh`, 16 tests, real script in a throwaway checkout with stub `docker`, `curl` and `backup.sh`: only the three verbs are accepted (an `SSH_ORIGINAL_COMMAND` such as `deploy; rm -rf /` is refused before anything runs); 17 kinds of bad input (wrong registry or repository, a tag, bad or long digests, extra lines, injection, CRLF) change nothing; each precondition refuses with nothing changed; an update writes exactly the five lines, keeps the rest of `.env` and its mode, backs up first, pulls, starts without building, checks health and HTTPS without `-k`, and never prints a secret; failure rolls back (also while the registry is down), a first deploy that fails says there is nothing to go back to, a failed rollback says so; the lock; `rollback` and its swap; `status`; and the rewritten `.env` passes the real `docker compose config`. Eleven deliberate breakages of the script each made a test fail (breaking only one of the two layers of the digest check does not, because they overlap; breaking both does).
- `scripts/vps/setup.sh` deploy phase and options: the key line is `restrict,command="/opt/dsh-cloud/scripts/vps/deploy.sh" <key>`, once, mode 600; a private key, several keys, options in front, junk, or the login key reused are refused; settings are added to `.env` but never changed. Six breakages each fail a test. It also found that a value containing a line break passed validation (the same flaw was in the older domain and pool checks): all typed values must now be one line.
- `scripts/smoke.sh`, 5 tests with a stub `curl`: each of its four checks passes and fails for its own reason, only the first is retried, bad input is refused, no certificate check is skipped. Six breakages each fail a test.
- The workflow, by reading its text (`tests/sandbox/pins.test.mjs`): the approval environment, deploy only for a tag or a ticked box, main only, least privilege, secrets only in the deploy job, a pinned host key, no expression inside a script, the key removed always, every action pinned by commit. Nine breakages each fail the test; it also found, and this change fixed, a registry login step that put `${{ github.token }}` straight into a shell command.
- `tests/gateway/schema-additive.test.mjs`: schema changes are additive, so a rollback is safe for the data.

**Not verified** (nothing here has run for real):
- **The workflow has never run on GitHub**, neither the build nor the deploy job. The `images-env` artifact download, the Environment's approval and variables, and `fetch-depth: 0` with the `origin/main` check are untried.
- **A real `sshd` with `restrict,command=...`.** The semantics (the forced command replaces the client's command, `SSH_ORIGINAL_COMMAND` holds the request, `restrict` turns off the pty and forwarding) are from the `sshd(8)` documentation and not tried; a first connection will show.
- **A server pulling by digest from ghcr.io, and `compose up` on a real stack.** The tests stub `docker`. The rewritten `.env` was checked with `docker compose config` only.
- **The backup step on a real stack** (`backup.sh` is tested elsewhere; the deploy only calls it), including how long it takes with many workspaces, since it runs inside the deploy.
- **The 3 minutes** (60 checks, 3 s apart) it waits for health and the certificate: a guess.
- **A workspace actually starting after a deploy.** The smoke test does not log in; the runner refuses to start sandboxes without gVisor and `deploy.sh` checks the runtime setting, but nothing starts one. A dedicated, rate-limited test account would close this gap.
- **Image signing, an SBOM, and a vulnerability scan** are not done.
- **Notifications:** a failed deploy shows in GitHub Actions only.
