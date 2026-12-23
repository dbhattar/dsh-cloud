# The deploy pipeline: from a release tag to the server

Written 2026-12-04. It finishes the plan in the "Deployment pipeline and VPS requirements" section of [security-review.md](security-review.md). Read [deploy-images.md](deploy-images.md) (how the images are built and pinned) and [deploy-first-vps.md](deploy-first-vps.md) (the first deployment, by hand) first: this pipeline updates a server that exists, and the first release goes out by hand as that guide says.

**Status: built and tested in isolation; first real run done on 2026-12-12 (the owner's report: the deploy job reached the server and deployed, an invite was created, and a sign-in worked).** It took four fixes to the setup instructions and one to the troubleshooting table, all from that run (the CI key mixed up with the host key, a `known_hosts` line without a host name, `DSH_IMAGE_PREFIX` missing from `.env`, a command run with `sudo`). "What is verified" at the end says exactly what was and was not seen.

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
6. **On the server**, `scripts/vps/deploy.sh` is the *forced command* of that key: whatever the client asks for, only the verbs `deploy`, `rollback`, `status`, `artex-image` and `restart SERVICE` exist. For `deploy` it:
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
2. **Give the public half to the server**, with the settings the deploy script checks. Do this **as the deploy user** (`dsh`), the same way you log in normally; **no root and no `sudo`** are needed for `--only deploy,env`. (The script's root check is in the `preflight` phase, which `--only` skips; the two phases that run write only `~dsh/.ssh/authorized_keys` and `/opt/dsh-cloud/.env`, both owned by `dsh`. `dsh` has no password and no `sudo` rights, so `sudo` would only ask for a password that does not exist.)

   1. From your laptop, copy the public half: `scp -i ~/.ssh/dsh-vps ~/dsh-ci-deploy.pub dsh@<VPS_IP>:/home/dsh/`
   2. On the server, logged in as `dsh`, from `/opt/dsh-cloud`:
   ```
   cd /opt/dsh-cloud
   scripts/vps/setup.sh --only deploy,env --domain <your domain> \
     --deploy-key-file /home/dsh/dsh-ci-deploy.pub \
     --image-prefix ghcr.io/<owner>/dsh-cloud \
     --backup-recipient <your age public key>
   ```
   Delete the copy afterwards (`rm /home/dsh/dsh-ci-deploy.pub`); the key is now in `authorized_keys`.

   *Read from the code, not yet seen on a real server:* the first run of this as `dsh` has not happened. If it stops with `Permission denied` on `.env` or `authorized_keys`, that file is owned by root (for example a `.env` written by the `env` phase before the `dsh` user existed: the script hands the file to `dsh` only if the user is already there). Then fix the owner as root from the provider's web console (`chown dsh:dsh /opt/dsh-cloud/.env`) or run the same command there as root, and tell us so this paragraph can be corrected.

   The angle-bracket values are placeholders; the script validates what it is given and stops with `ERROR: ...` before changing anything if a value is not well formed (`age1...` typed literally is refused, as is a domain with a scheme or a prefix with a tag).

   | Value | What to give | Where it comes from |
   | --- | --- | --- |
   | `--domain` | the public name, lower case, no `https://` and no path, e.g. `cloud.example.com` | the name Caddy serves; the same as `DOMAIN` in `.env` |
   | `--deploy-key-file` | the **public** file `dsh-ci-deploy.pub` (one key, no private key) | step 1. Use the path where you copied it on the server |
   | `--image-prefix` | the registry path of this repository's images, lower case, e.g. `ghcr.io/<owner>/dsh-cloud` (no `https://`, no tag) | your GitHub owner and repository name |
   | `--backup-recipient` | an **age public key**: `age1` and 58 more lower-case letters and digits (62 in all) | made once on your laptop with `age-keygen -pq=false -o dsh-backup-key.txt`, which prints `Public key: age1...`. To show it again later: `age-keygen -y dsh-backup-key.txt`. Keep the **private** file (`dsh-backup-key.txt`) in your password manager and **off the server**; only the public key goes here. [deploy-first-vps.md](deploy-first-vps.md) (backups) and [backup.md](backup.md) cover it. **Why `-pq=false`:** age 1.3 and later make a long post-quantum key (`age1pq1...`, about 2,000 characters) unless told otherwise; use `-pq=false` for the classic 62-character key, which every age version can encrypt to, including the older `age` that `apt` installs on the server (checked with age 1.4.0 on a Mac: `-pq=false` gives a 62-character key and a round trip works; the apt version on the server and a post-quantum key on an old `age` were not tried). Older `age-keygen` has no such flag and already makes the classic key |

   The `env` phase only *adds* a missing setting to your existing `.env`; it never changes one. If you already put `DSH_BACKUP_RECIPIENT` (or `DSH_IMAGE_PREFIX`) in `.env` as the first-deployment guide says, that value stays and the option is not needed. It refuses a private key, several keys, a key with options already in front, and the key you use to log in yourself (that would leave an unrestricted line next to the restricted one). It prints the host key fingerprint of the server. Safe to run again: it says so when the key is already authorised. To see what it would do first, add `--dry-run` (it needs no root).
3. **The host key line for CI.** This is the **server's** key, not the CI key from step 1; the two look alike (both `ssh-ed25519 AAAA...`) and mixing them up gives `REMOTE HOST IDENTIFICATION HAS CHANGED` in the deploy job (seen on 2026-12-12: the line held `dsh-ci-deploy.pub`, whose comment `dsh-cloud CI deploy` gave it away). On the server, print the finished line:
   ```
   echo "<DEPLOY_HOST> $(cut -d' ' -f1,2 /etc/ssh/ssh_host_ed25519_key.pub)"
   ```
   with `<DEPLOY_HOST>` the name exactly as `DEPLOY_HOST` is set (for example `cloud.example.com`). The result is `<DEPLOY_HOST> ssh-ed25519 AAAA...` with **no comment** after the key; that whole line is `DEPLOY_KNOWN_HOSTS`. Compare its fingerprint with the one `setup.sh` printed: `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` on the server. This pins the server in advance, so CI never has to trust it on first connection. If you build the line on another machine, check that its fingerprint (`ssh-keygen -lf` on a file holding the line) equals the server's, and differs from `ssh-keygen -lf ~/dsh-ci-deploy.pub`.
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
scripts/vps/deploy.sh restart llm-proxy   # recreate ONE service so it reads .env again (gateway, sandbox-runner, llm-proxy, egress-proxy or proxy); see below
```

A deploy that fails its checks rolls back by itself and the job fails with the reason (exit 4). If the rollback fails too (exit 5) the previous digests stay in `/opt/dsh-cloud/.deploy/previous.env`; look at `docker compose ps` and `logs`. Releases are also recorded in `.deploy/releases/` (the last twenty) and `.deploy/log`.

**A rollback does not undo data.** It puts the previous code on the current database. That is safe only while schema changes are additive, which they are today (`CREATE ... IF NOT EXISTS` and `ADD COLUMN` with a default, no `DROP` or `RENAME`); `tests/gateway/schema-additive.test.mjs` fails if a change breaks that. To go back to the *data* of before a release, restore the backup the deploy took ([backup.md](backup.md)).

## The ARTEX image

### Restarting one service

A running container never re-reads `.env`: a changed limit, model name or timeout only takes effect when compose creates the container again. `scripts/vps/deploy.sh restart SERVICE` (by hand, or `ssh dsh@server restart SERVICE` with the deploy key) does that for one service and nothing else: `gateway`, `sandbox-runner`, `llm-proxy`, `egress-proxy` or `proxy` (Caddy). It takes the deploy lock, runs the usual checks (`.env` mode, gVisor, Docker), then `docker compose up -d --no-build --no-deps --force-recreate SERVICE`, waits for that service to be healthy and for `/gw/healthz` over HTTPS, and appends a line to `.deploy/log`. It pulls no image, changes no line of `.env` and touches no other service; user sandboxes are separate containers and keep running (to apply a runner-level setting to them, remove the sandbox containers afterwards with `docker rm -f dsh-sbx-ID`, which keeps their volumes, so they are recreated on the owner's next visit). Any other name, no name or an extra word is refused with exit 2 before anything runs; a service that does not come back healthy exits 4 (there is nothing to roll back, `.env` is unchanged). Restarting `gateway` ends open sessions for a few seconds and `proxy` drops open connections. Edit `.env` first (for example `LIMIT_WAIT_SECONDS=45`), then restart the service that reads it.

The ARTEX sandbox image is released on its own (see [deploy-images.md](deploy-images.md#the-artex-image)), so a normal release stays small and keeps its five-line contract. Run the workflow `artex-image` by hand (Actions, "Run workflow"), tick `deploy` to also put it on the server. On the server the verb is:

```
scripts/vps/deploy.sh artex-image < artex.env     # as the CI key does over SSH; one line: ARTEX_SANDBOX_IMAGE=<prefix>-sandbox-artex@sha256:<64 hex>
```

It takes the lock, runs the same preflight as a deploy (`.env` mode, gVisor, prefix), checks the one line (this project's ARTEX repository, by digest, nothing else), **pulls the image before changing anything** (a failed pull, or a full disk, leaves `.env` and the runner as they were; look at `df` first, it needs about 10 GB), writes `ARTEX_SANDBOX_IMAGE` into `.env`, and recreates **only the runner** (`up -d --no-deps`), so running sandboxes of any kind are not touched. An existing ARTEX sandbox that is **not running** is recreated from the new image (volumes kept) the next time it starts, because the runner reports `imageCurrent: false` for it and the gateway acts on that (audit event `sandbox.recreate`, reason `image`); one that is running keeps its container until it stops, so a scan is never cut off. **ARTEX migrates its database forward on that first start and cannot go back** (verified 2026-12-22: a 0.7.1 image refuses a database a 0.7.2 image used, "migration 0025 is applied in the database but missing from this binary"), so `artex-image` takes the same encrypted backup as `deploy` itself, after the pull and before it writes `.env` or recreates the runner (a stack that holds data needs `DSH_BACKUP_RECIPIENT`; a failed backup refuses with exit 3 and nothing changed), and says how many ARTEX sandboxes are running at that moment. It stops none of them: `scripts/backup.sh` copies sandbox volumes while they run, so a running ARTEX database is copied hot and a restore of that copy is not guaranteed to be clean; stop a running sandbox from the dashboard before the deploy when that matters. A rollback of ARTEX is a restore, not an older digest. If the runner does not come up healthy, the previous value (or no line) is put back and the runner started again (exit 4). The previous value is kept in `.deploy/artex-previous.env`; to go back later, run it again with that line. A normal `deploy` or `rollback` leaves the ARTEX line alone. `status` shows it.

## What each credential can do

| Credential | Can | Cannot |
| --- | --- | --- |
| The CI deploy key (forced command, `restrict`) | run `scripts/vps/deploy.sh` with the verbs deploy, rollback, status, artex-image, restart (one of five exact service names); send five digest lines (or the one ARTEX line) | open a shell, forward ports, run any other command, read `.env`, choose a registry or repository, send a tag, run `restart.sh --wipe` or `compose down -v` |
| The GitHub Environment `production` | hold the key and the host settings; decide who approves | be read by the build job, a pull request or another workflow (the secrets exist only for the `deploy` job, after approval) |
| The reviewer | approve or refuse a deploy | skip the checks on the server |
| Whoever controls this repository's workflows and the registry namespace | change what a release contains | nothing below stops this: **there is no image signing or scanning yet**. A compromised GitHub account or a reviewer who approves without looking can deploy bad images under the right names. Turn on 2FA, require reviews on pull requests to `main`, and read the commit and the digests before approving |

The deploy user is in the `docker` group, which is root-equivalent on the host. That is why its key is limited to one command, and why that command checks its input and never builds, evaluates input, sources `.env` or turns certificate checking off (tests enforce each of these).

## If something goes wrong

| Symptom | Likely cause |
| --- | --- |
| The deploy job does not start | It is waiting for a reviewer (the Environment), or the commit is not on `main`, or the Environment settings above are missing. |
| `secret DEPLOY_SSH_KEY is not set` / `variable ... must be` | An Environment setting from step 4 is missing or malformed. |
| `No ED25519 host key is known for <host> and you have requested strict checking` | `DEPLOY_KNOWN_HOSTS` is set but has no entry for that host: usually the raw key line without the host name in front (what `cat /etc/ssh/ssh_host_ed25519_key.pub` prints), a different name from `DEPLOY_HOST`, quotes around the line, or a `host:22` form. It must be exactly `<DEPLOY_HOST> ssh-ed25519 AAAA...` on one line (a trailing comment is allowed). Test the value before re-running: `printf '%s\n' '<value>' > /tmp/kh && ssh-keygen -F <DEPLOY_HOST> -f /tmp/kh && ssh-keygen -lf /tmp/kh` prints a match and the server's fingerprint (checked with ssh-keygen on a Mac for these shapes, 2026-12-12). |
| `Host key verification failed`, or `REMOTE HOST IDENTIFICATION HAS CHANGED` | `DEPLOY_KNOWN_HOSTS` does not match the server: the line holds the wrong key (most often the CI key `dsh-ci-deploy.pub` instead of `/etc/ssh/ssh_host_ed25519_key.pub`; compare fingerprints with `ssh-keygen -lf`), a wrong host name, or the server was rebuilt. Rebuild the line on the server as in step 3 of the setup. |
| `Permission denied (publickey)` | The public key was not installed with the `deploy` phase, or it is not for `DEPLOY_USER`. |
| exit 2, `the input must be exactly the five lines` | `DSH_IMAGE_PREFIX` on the server differs from the registry path of this repository. |
| exit 3 with a reason | Refused before anything changed: `.env` mode or missing setting (for `DSH_IMAGE_PREFIX is not set in .env`, which first showed on 2026-12-12: `deploy.sh` reads only `/opt/dsh-cloud/.env`, and `setup.sh` writes the `.env` of the checkout it is run from, so run step 2 from `/opt/dsh-cloud` and with `--image-prefix`; check with `grep -c '^DSH_IMAGE_PREFIX=.' /opt/dsh-cloud/.env`, which prints a count and no secret), Docker down, gVisor missing, no `DSH_BACKUP_RECIPIENT` over existing data, the backup failed, or another deploy is running; or the checkout cannot be updated (local changes, not on `main`, diverged, `git` missing, origin unreachable: [the checkout is updated first](#the-checkout-is-updated-first)). |
| exit 3, `only N MB free on ...` | The disk is too full to pull the images (default wants 6144 MB; `artex-image` 12288, rollback 200: `DEPLOY_MIN_FREE_MB`, `DEPLOY_ARTEX_MIN_FREE_MB`, `DEPLOY_ROLLBACK_MIN_FREE_MB`; 0 switches a check off). Before refusing, the script itself frees space once (`reclaim_space`, see [Low disk](#low-disk-the-script-frees-space-before-it-refuses)); if it is still short, free more with `journalctl --vacuum-size=200M` or by copying old backups elsewhere. Do not run `docker image prune -a -f` by hand: it also removes the previous release (so a rollback must pull again) and the 9 GB ARTEX image whenever no container uses them. **Never** `docker volume prune` or `system prune --volumes`: the volumes are people's files. See [the full-disk incident](#a-full-disk-and-an-emptied-env-2026-12-15). |
| exit 3, `.env could not be rewritten safely` | The disk filled while the new `.env` was written. `.env` was left as it was. |
| exit 3, `DOMAIN is not set in .env` (or another setting) after a disaster | `.env` was damaged; put it back from `.deploy/env.last-good` (the copy taken before the last change; same trust as `.env`, mode 600) or rebuild it as below. |
| exit 4 | The new release failed its health or HTTPS check and the previous release is running again. Read `docker compose logs` of the new one (they are gone with it: `status` and the log say which digests failed). |
| exit 5 | Failed and could not go back. Read `docker compose ps`; the previous digests are in `.deploy/previous.env`. |
| The smoke test fails after a green deploy | Something outside the server: DNS, a firewall in front of it, or a certificate that is not valid from the internet. The server's own check passed, so nothing was rolled back; look and, if needed, `rollback`. |

## The checkout is updated first

The scripts, the compose file and the Caddy config that a deploy uses come from the checkout in `/opt/dsh-cloud`, not from the images. Found on 2026-12-19: the server's `deploy.sh` was older than `main`, so a fix to `deploy.sh` (the low-disk cleanup) could not run in the very deploy that needed it, and the new gateway image's CLI was called by an older `pentest.sh`.

So `deploy` (and only `deploy`) now starts with `update_checkout`:

- `git fetch origin main` and `git merge --ff-only FETCH_HEAD`. Nothing is taken from the caller: the remote and the branch are fixed in the script, and the deploy still sends only the five digest lines.
- It refuses with exit 3 and **nothing changed** when the checkout has local changes to tracked files, is not on `main`, has commits of its own (it is never merged, reset or discarded), or cannot reach origin. `git` must be installed.
- When the commit moved, the script **starts itself again** (`exec sh "$0"`) so the deploy continues from the new text; a shell script that is replaced on disk while it runs can otherwise break half-way. This happens before the lock is taken.
- `rollback` and `status` never touch git: a rollback has to work on the day GitHub does not.
- `DEPLOY_GIT_PULL=0` (in the environment or as a line in `.env`) skips it. A directory without `.git` is deployed as it is, with a note.

The checkout moves to the **tip of `main`**, which can be newer than the commit that built the images; that is the same tip a person would get from `git pull`. The checkout's `origin` is whatever the operator cloned from (`docs/deploy-first-vps.md` uses the public HTTPS URL, so no credential is needed on the server).

**One manual step the first time:** the `deploy.sh` that is already on the server has no update step. Run `git -C /opt/dsh-cloud switch main && git -C /opt/dsh-cloud pull --ff-only origin main` once, then deploy; every later deploy updates itself.

**Verified** (`tests/scripts/deploy.test.mjs`, real script, real `git` against a local bare origin, stub `docker`): a new upstream commit is in the checkout before anything else runs and the release is deployed once; a replaced `deploy.sh` is the one that runs afterwards (fails without the restart); local changes, another branch, local commits and an unreachable origin each refuse with `.env`, HEAD and Docker untouched (the first and the branch case fail if their check is removed); `DEPLOY_GIT_PULL=0` and a non-git directory skip it; rollback and status do not use git. **Not verified:** a run on the real server, `git` ownership ("dubious ownership") errors when the checkout belongs to another user, and a private origin.

## Low disk: the script frees space before it refuses

Found on 2026-12-19: a deploy was refused with `only 3840 MB free on /var/lib/docker, and this needs 6144 MB`, and the only advice was to run `docker image prune -a -f` by hand. That advice was wrong (see below), so the script now does the safe part itself.

When `deploy`, `artex-image` or `rollback` finds less free space than it wants, `need_disk` calls `reclaim_space` **once** and looks again. `reclaim_space` removes:

- this project's own images (`<DSH_IMAGE_PREFIX>-*`) that are in none of: the image lines of `.env` (including `ARTEX_SANDBOX_IMAGE`), the saved releases in `.deploy/` (`current.env`, `previous.env`, `before.env`, `artex-*.env`), and any container (`docker rmi` without `-f` refuses an image a container uses);
- the build cache (`docker builder prune -f`).

It never touches volumes, containers, other projects' images, or the images of the running and previous release. If no saved release can be read it removes no image (it could not tell which are needed), and if the disk is still short after that it refuses as before, with nothing changed. `DEPLOY_AUTO_PRUNE=0` switches the cleanup off.

Why not `docker image prune -a -f`: it removes every image no container uses right now. That includes the previous release's images (a rollback would have to pull again, which fails on the day the registry is down) and the ARTEX sandbox image (not one of the five, about 9 GB to fetch again, and needs 12 GB free to do it) whenever no ARTEX sandbox container happens to exist.

**Verified:** `tests/scripts/deploy.test.mjs` runs the real script against a stub `docker` and `df`: only the unneeded images are removed (the running, previous and ARTEX images and another project's image are kept), the deploy then goes on; a stuck image or `DEPLOY_AUTO_PRUNE=0` still refuses with nothing changed; with nothing to compare against nothing is removed. Both new tests fail if the keep list is removed. **Not verified:** a run on the real server (stubs only), and how much space this frees there: it frees only old releases of this project, so if the disk is short for another reason (logs, backups, sandbox data) it will still refuse.

## A full disk and an emptied `.env` (2026-12-15)

**What happened (read from the deploy's output, on a real server).** A release's pull stopped with `no space left on device` while extracting a layer under `/var/lib/containerd`. The automatic rollback then rewrote `.env` with `grep ... > .env.new || true; cat ... >> .env.new; mv .env.new .env`: with the disk full both commands failed ("write error"), the `|| true` hid it, and the half-written (empty) file was moved over `.env`. Compose then refused to start anything (`RUNNER_SECRET is missing`), the rollback reported exit 5, and `.env` held no secrets. The stack's data volumes were not touched. A later deploy was refused with `DOMAIN is not set in .env`, which is the preflight working.

**What the script does now** (`scripts/vps/deploy.sh`, tests in `tests/scripts/deploy.test.mjs`): it checks free disk first (Docker's directory, containerd's and the checkout; the numbers are in the table above) and refuses with nothing changed; it keeps `.deploy/env.last-good` (a copy of the good `.env`, mode 600) before any change; and every `.env` rewrite is built beside the old file and compared (a checksum of every kept line and of the lines added) before it replaces `.env`, so a failed or short write returns exit 3 and leaves `.env` byte for byte as it was. Five new tests fail against the old script (a failing `grep`, a silent short write, a rollback that cannot write, the copy, the disk check).

**Recovering a damaged `.env` when there is no copy.** The containers keep the environment they were created with, and a failed deploy that never got as far as recreating them leaves it intact: `docker inspect <container> --format '{{range .Config.Env}}{{println .}}{{end}}'` into a mode-600 file (never into a terminal log or chat), then map the names back with `infra/docker-compose.gateway.yml` (for example the llm-proxy holds `LLM_ADMIN_SECRET` as `ADMIN_SECRET`). `DSH_IMAGE_PREFIX`, `DSH_BACKUP_RECIPIENT`, `CADDYFILE` and `ARTEX_*` are not in any container and come from your own records. When validating, pass the file: `docker compose --env-file .env -f infra/docker-compose.gateway.yml config -q` (without `--env-file`, Compose reads `.env` next to the compose file, in `infra/`, and reports every secret as missing).

**Not verified:** the new checks on a real server with a really full disk (the tests model one with a failing `grep`/`cp` and `DEPLOY_MIN_FREE_MB`); how much a release really needs (6144 MB is a guess, the ARTEX figure follows the 9 GB image); that `df` on the containerd directory is the right measure when it is on another filesystem than Docker's root (it is checked separately when the directory exists).

## What is verified, and what is not

**Verified** (tests in this repository, run on a Mac, no server, no GitHub):
- `scripts/vps/deploy.sh` `restart` (3 tests in `tests/scripts/deploy.test.mjs`: each of the five services, by SSH command and by hand, recreates only that service with no pull, no backup and an unchanged `.env`; fourteen bad forms are refused before any command runs; an unhealthy service or a failing HTTPS check exits 4 and a refused precondition exits 3 with nothing recreated; dropping `--force-recreate` and widening the name check each make a test fail). **Not verified:** a restart on the real server. The text below describes the earlier verbs: `scripts/vps/deploy.sh`, 28 tests, real script in a throwaway checkout with stub `docker`, `curl` and `backup.sh`: only the three verbs are accepted (an `SSH_ORIGINAL_COMMAND` such as `deploy; rm -rf /` is refused before anything runs); 17 kinds of bad input (wrong registry or repository, a tag, bad or long digests, extra lines, injection, CRLF) change nothing; each precondition refuses with nothing changed; an update writes exactly the five lines, keeps the rest of `.env` and its mode, backs up first, pulls, starts without building, checks health and HTTPS without `-k`, and never prints a secret; failure rolls back (also while the registry is down), a first deploy that fails says there is nothing to go back to, a failed rollback says so; the lock; `rollback` and its swap; `status`; and the rewritten `.env` passes the real `docker compose config`. Eleven deliberate breakages of the script each made a test fail (breaking only one of the two layers of the digest check does not, because they overlap; breaking both does).
- `scripts/vps/setup.sh` deploy phase and options: the key line is `restrict,command="/opt/dsh-cloud/scripts/vps/deploy.sh" <key>`, once, mode 600; a private key, several keys, options in front, junk, or the login key reused are refused; settings are added to `.env` but never changed. Six breakages each fail a test. It also found that a value containing a line break passed validation (the same flaw was in the older domain and pool checks): all typed values must now be one line.
- `scripts/smoke.sh`, 5 tests with a stub `curl`: each of its four checks passes and fails for its own reason, only the first is retried, bad input is refused, no certificate check is skipped. Six breakages each fail a test.
- The workflow, by reading its text (`tests/sandbox/pins.test.mjs`): the approval environment, deploy only for a tag or a ticked box, main only, least privilege, secrets only in the deploy job, a pinned host key, no expression inside a script, the key removed always, every action pinned by commit. Nine breakages each fail the test; it also found, and this change fixed, a registry login step that put `${{ github.token }}` straight into a shell command.
- `tests/gateway/schema-additive.test.mjs`: schema changes are additive, so a rollback is safe for the data.

**Seen on a real run, 2026-12-12 (reported by the owner, not from logs I read):** the workflow ran on GitHub as far as the deploy job; the Environment's variables and secret were read; a real `sshd` accepted the CI key and ran the forced command (`deploy.sh` answered with its own checks, exit 3, before the final run); and after the `.env` was completed, the deploy went through, the stack ran, an invite was created and a sign-in worked. Failures on the way were all setup mistakes, listed under "If something goes wrong".

**Not verified** (nothing below was reported or seen):
- **The approval step, `fetch-depth: 0` with the `origin/main` check, and the smoke test's result.** Whether the smoke test passed on that run was not reported.
- **Rollback.** The automatic rollback has run once for real (2026-12-15, a full disk: see above) and showed the `.env` bug that is now fixed; the exit-4 path (a release failing its health check) and `deploy.sh rollback` have not run for real.
- **The `sshd` semantics beyond the first connection:** `restrict` turning off the pty and forwarding was not tried.
- **A server pulling by digest from ghcr.io, and `compose up` on a real stack,** worked as far as the deploy succeeded, but the pull time, the health wait and the rewritten `.env` were not inspected. The tests stub `docker`.
- **The backup step on a real stack** (`backup.sh` is tested elsewhere; the deploy only calls it), including how long it takes with many workspaces, since it runs inside the deploy.
- **The 3 minutes** (60 checks, 3 s apart) it waits for health and the certificate: a guess.
- **A workspace actually starting after a deploy.** The smoke test does not log in; the runner refuses to start sandboxes without gVisor and `deploy.sh` checks the runtime setting, but nothing starts one. A dedicated, rate-limited test account would close this gap.
- **Image signing, an SBOM, and a vulnerability scan** are not done.
- **Notifications:** a failed deploy shows in GitHub Actions only.
