# Deploying dsh-cloud to a VPS, step by step

Written 2026-12-01 for the first deployment, done by hand; updated 2026-12-03 after the first real run reached the firewall phase (the firewall error below), and with the registry token, second-factor and `PUBLIC_URL` notes. It joins the pieces that already exist: the CI image build ([deploy-images.md](deploy-images.md)), the server bootstrap script ([vps-setup.md](vps-setup.md)), the settings ([production-config.md](production-config.md)) and backups ([backup.md](backup.md)). The automatic pipeline (a deploy workflow that does steps 2, 7 and 8 for you) is not built yet; doing the manual run once is how its steps get proven. See "What is verified" at the end before you start: several of these steps have never run on a real server, so each one says what you should see and when to stop.

Time: about 2 hours the first time, most of it waiting (the image build, DNS, the certificate). Cost: the VPS, a domain name, and model tokens once you use the workspace.

Placeholders: `cloud.example.com` is your domain, `<VPS_IP>` the server's address, `dbhattar` the GitHub account that owns this repository. Never paste a secret, key or `.env` into a chat, ticket or commit.

## 0. Decide first

| Decision | Suggestion |
| --- | --- |
| Server | A KVM virtual machine (Ubuntu 24.04 or Debian 12, amd64 or arm64). The documented minimum is 2 GB of memory and 20 GB of disk; a sandbox may use 1 GB and a user 2 GB, so **4 GB, 2 vCPUs and 40 GB or more** is a better start for a handful of users (my estimate). Container-style VPS products often cannot run gVisor: check this in step 5, and be ready to delete the server if it cannot (hourly billing helps). |
| Domain | One name you control, for example `cloud.example.com`. |
| Model provider | An OpenRouter (or other OpenAI-compatible) API key. **Set a spend limit in the provider's own dashboard.** The default model is the free router: do not use it for confidential client material. |
| Who gets access | Sign-ups stay off. You create invites. Keep the first group small and trusted: [security-review.md](security-review.md) still lists open items (SEC-14 llm-proxy metering, SEC-15 admin origin and CSP, SEC-16 and 17 egress, SEC-19, SEC-20). |

## 1. Buy the server and point DNS

1. Create the server with your **SSH public key** (or a root password for now: step 6 turns passwords off).
2. At your DNS provider add an **A record** for `cloud.example.com` to `<VPS_IP>` (and an AAAA record if the server has IPv6). Do this now: the certificate in step 8 needs it.
3. On your laptop make a key for the deploy user:
   ```
   ssh-keygen -t ed25519 -f ~/.ssh/dsh-vps -C "dsh-vps deploy"
   ```
4. **Check:** `dig +short cloud.example.com` prints `<VPS_IP>` (it can take a few minutes) and `ssh root@<VPS_IP>` works.

## 2. Build the images on GitHub

The server never builds images: CI builds them from the pinned harness commit and you deploy them by digest.

1. On GitHub open the repository, **Actions**, workflow **images**, **Run workflow**, branch `main`. It takes a while (the limit is 60 minutes).
2. The harness repository is public, so no `HARNESS_REPO_TOKEN` is needed (if you make it private later, add that secret: [deploy-images.md](deploy-images.md)).
3. When it finishes, open the run: the summary has an **Image digests** block with five lines (`GATEWAY_IMAGE=ghcr.io/dbhattar/dsh-cloud-gateway@sha256:...` and four more). Download the `images-env` artifact, or copy the block, into a file `images.env` on your laptop. Do not commit it (the repository's `.gitignore` lists it: each release has new digests).
4. **Check:** five lines, each ending in `@sha256:` and 64 hex characters. **If the workflow fails** (this is its first run on GitHub), read the failing step, and tell me the step name and the error: do not edit around it.

The packages are private by default. Either keep them private and log in from the server (step 6), or make them public in the GitHub package settings.

## 3. Get the repository onto the server

As root on the server:

```
apt-get update && apt-get install -y git
git clone https://github.com/dbhattar/dsh-cloud.git /opt/dsh-cloud
cd /opt/dsh-cloud
```

From your laptop, copy the deploy **public** key (never the private one):

```
scp ~/.ssh/dsh-vps.pub root@<VPS_IP>:/root/dsh-vps.pub
```

## 4. Prepare the server (dry run first)

Still in `/opt/dsh-cloud` on the server:

```
scripts/vps/setup.sh --dry-run --domain cloud.example.com --ssh-key-file /root/dsh-vps.pub
```

It prints everything it would do and changes nothing. Read it: it installs Docker and gVisor from their signed repositories, writes `/etc/docker/daemon.json`, enables the firewall (22, 80, 443 only, and the sandbox network pool denied access to the host), creates the user `dsh` and a new `.env`. If it stops on the Docker address pool (the host already uses 10.x), add `--docker-pool 172.28.0.0/14` (or another range the host does not use; it must be a valid network, aligned to its prefix length).

## 5. Run the setup

```
scripts/vps/setup.sh --domain cloud.example.com --ssh-key-file /root/dsh-vps.pub --yes
```

`--yes` lets it restart Docker if the configuration changed; nothing is running yet, so that is safe now (never use it later on a running stack: a Docker restart stops every sandbox). It asks for your model provider key with hidden typing; press Enter to add it later by hand.

**Check:** the last phase, `verify`, must report that `runsc` is registered **and that a container under it runs on gVisor's kernel**, and what is listening. **If it says gVisor does not work on this server, stop:** the stack refuses to run sandboxes without it, and this plan cannot host dsh-cloud. Delete the server, pick another plan, and tell me which one failed.

**If the firewall phase stops with `ERROR: Invalid position '1'`** (it did on the first real run, 2026-12-03): your copy of the script is older than the fix. The failed run only set ufw's default policies; the firewall was never enabled, so SSH is unaffected, and the phases after it did not run. Either `git pull` in `/opt/dsh-cloud` (the fix is on `main`) and run the same command again, or, without pulling, run this once and then the same command again:
```
ufw deny from 10.200.0.0/14 comment 'dsh-cloud: sandboxes may not reach this host'
```
(use your own range if you passed `--docker-pool`). Running the script again is safe: every phase checks before it acts and skips what is already in place. Cause and checks: [vps-setup.md](vps-setup.md), "What was checked".

Then hand the files to the deploy user:

```
chown -R dsh:dsh /opt/dsh-cloud
```

## 6. Log in as the deploy user, then lock SSH down

1. **In a second terminal** (keep the root session open): `ssh -i ~/.ssh/dsh-vps dsh@<VPS_IP>`. It must work.
2. Only then, back in the root session: `scripts/vps/setup.sh --only ssh --harden-ssh` (no password logins, no root login; it checks the new config with `sshd -t` first).
3. Open a third terminal and confirm `ssh -i ~/.ssh/dsh-vps dsh@<VPS_IP>` still works and `ssh root@<VPS_IP>` is refused. Keep the provider's **web console** at hand in case you lock yourself out.
4. From now on work as `dsh`, in `/opt/dsh-cloud`.

## 7. Add the images and log in to the registry

On your laptop copy the digests over:

```
scp images.env dsh@<VPS_IP>:/opt/dsh-cloud/images.env
```

On the server, as `dsh`:

```
cd /opt/dsh-cloud
cat images.env >> .env && rm images.env && chmod 600 .env
grep -c '_IMAGE=' .env            # 5 (a count; do not print the file)
grep -Ec '^(RUNNER_SECRET|LLM_ADMIN_SECRET|UPSTREAM_API_KEY|DOMAIN|PUBLIC_URL|CADDYFILE)=.' .env    # 6
docker login ghcr.io -u dbhattar  # for private packages: the password is a GitHub token with read:packages
```

**Creating the token.** On GitHub open **Settings, Developer settings, Personal access tokens, Tokens (classic), Generate new token (classic)**; this link should pre-select the scope: `https://github.com/settings/tokens/new?scopes=read:packages&description=dsh-cloud-vps`. Tick **only `read:packages`**, set an expiry (90 days is reasonable), generate it, and copy it at once (GitHub shows it once). As far as I know, fine-grained tokens do not cover container packages; if the fine-grained page now offers a Packages permission, that works too (I have not verified this against GitHub today). Paste the token at the hidden password prompt of `docker login`, never into a chat, a commit or a file in the repository.

**Two-factor on your GitHub account.** `docker login` never asks for a second factor: the **token** is the password. With 2FA on, your account password is refused ("unauthorized"); that is the sign you typed the wrong secret. GitHub may ask for your authenticator or passkey in the browser while you create the token; complete it there.

**Without a token:** if you make the five packages public (each package's settings page, **Change visibility**), the server needs no login. The catch is that the sandbox image, which holds the harness build and the tool binaries (no secrets: those live only in `.env` and the volumes), becomes downloadable by anyone.

**If you keep a token:** `docker login` stores it unencrypted in `~/.docker/config.json` on the server, so keep it read-only and expiring, and revoke it on GitHub if the server is ever compromised. It never reaches the sandboxes.

If the second count above is lower than 6, the missing value is `UPSTREAM_API_KEY` (you skipped it in step 5): add the line with an editor, not an echo, so it stays out of the shell history.

**`PUBLIC_URL` must be the address you browse to.** It is `https://cloud.example.com/` (https, your domain, trailing slash). The gateway refuses a sign-in or WebSocket whose browser origin is another host, so reaching the site by an IP, `localhost` or a Tailscale name while `PUBLIC_URL` says something else gives 403 on sign-in and a workspace that cannot connect (seen on 2026-12-03 with a Tailscale name in `PUBLIC_URL` and the browser on `localhost`). After changing it, run `$DC up -d --no-build` and remove each user's workspace container (`docker rm -f dsh-sbx-<id>`; the volumes stay): a workspace keeps the old address in its environment until it is recreated.

## 8. Start the stack

```
DC="docker compose --env-file .env -f infra/docker-compose.gateway.yml"
$DC pull
$DC up -d --no-build
$DC ps
```

`--no-build` matters: without it compose would try to build from the repository instead of using the digests. **Check:** after a minute or two every service is `healthy` (gateway, llm-proxy, egress-proxy, sandbox-runner) and Caddy is up. Watch Caddy get the certificate:

```
$DC logs proxy | tail -20          # look for "certificate obtained successfully"
```

If it cannot get one (DNS wrong, port 80 blocked, or Let's Encrypt rate limits after repeated tries), fix the cause and do not hammer `up`: see the table at the end.

## 9. Confirm it is reachable, from outside

From your **laptop**, not the server:

```
curl -sS https://cloud.example.com/gw/healthz           # no -k: the certificate must be valid
curl -sSI http://cloud.example.com/ | head -3           # redirects to https
curl -sSI https://cloud.example.com/ | grep -i strict-transport
nmap -Pn -p 22,80,443,8080,8081,8090,3128,2375,2376 <VPS_IP>
```

**Check:** health answers; the redirect works; HSTS is present; only **22, 80 and 443** are open. Open `https://cloud.example.com/gw/login` in a browser: a valid padlock and the sign-in page. Anything else open is a firewall problem: stop and tell me.

## 10. Create your account and become the admin

On the server (sign-ups are off, so you need an invite):

```
scripts/invite.sh create --link          # prints a sign-up link
```

Open the link, sign up with your email and a password of at least 10 characters. Then:

```
scripts/make-admin.sh you@example.com
```

Sign in again and open `https://cloud.example.com/gw/admin`. Start your workspace and send one message (this uses model tokens). **Check:** it replies, and the sandbox really runs under gVisor:

```
docker ps --filter name=dsh-sbx --format '{{.Names}}'          # e.g. dsh-sbx-1
docker inspect dsh-sbx-1 -f '{{.HostConfig.Runtime}}'          # runsc
```

## 11. Before you invite anyone

1. **Spend caps.** The provider-side limit from step 0, and `GLOBAL_DAILY_TOKEN_BUDGET` in `.env` (default 5,000,000 tokens a day for everyone; `DAILY_TOKEN_QUOTA` and `MONTHLY_TOKEN_QUOTA` per user).
2. **Where sandboxes can go on the web.** Set `EGRESS_ALLOW_HOSTS` in `.env` to the sites your users need (`scripts/egress-scope.sh` edits it); otherwise any public host on ports 80 and 443 is reachable (SEC-16).
3. **Apply a `.env` change:** `$DC up -d --no-build` recreates only what changed.
4. **Backups, encrypted, off the server.**
   - On your laptop: `age-keygen -pq=false -o dsh-backup-key.txt` (keep this **private key** in your password manager and **off the server**). It prints a public key starting `age1`, 62 characters long. `-pq=false` asks for the classic key that the server's `age` can encrypt to; if your `age-keygen` rejects the flag it is old and makes that key already (details: [deploy-pipeline.md](deploy-pipeline.md), step 2 of the one-time setup).
   - On the server: `scripts/backup.sh --encrypt-to age1...` once, and note that its restore check passes. Also keep the public key in `.env` as `DSH_BACKUP_RECIPIENT=age1...`: the deploy pipeline uses it to back up before every release.
   - Daily at 03:00: `crontab -e` and add `0 3 * * * cd /opt/dsh-cloud && scripts/backup.sh --encrypt-to age1... --keep-days 30`.
   - Copy the files off the server regularly, for example from your laptop: `scp 'dsh@<VPS_IP>:dsh-backups/*.tar.age' ~/dsh-backups-vps/`. A backup that only lives on the server is lost with it. Try a restore (`scripts/restore.sh --check` with the key) on a machine that is not the server.
5. **Second factor.** dsh-cloud has none of its own: sign-in is email and password (10 characters or more, rate limited, invite-only). It is listed as not done in [plan-phase-5.md](plan-phase-5.md) (item 29), with the question of whether admins need one before the panel is on the internet. Until then use a long unique password for the admin account, keep sign-ups off, and turn on 2FA or passkeys where it matters most: your **GitHub** account (it builds and publishes the images), the **VPS provider** console (it can reset the server) and your **domain registrar**. For SSH the key is the factor: give it a passphrase.
6. **Invite people one at a time:** `scripts/invite.sh create --link --note "name"`. Revoke with `scripts/invite.sh revoke ID`. Keep `ALLOW_SIGNUP=false`.
7. Optional: email for password resets ([email.md](email.md)).
8. Watch it: `scripts/audit.sh` for failed logins and refused requests; `scripts/usage.sh` for tokens; `df -h` for disk.

## 12. Updating and rolling back

**The usual way is the pipeline** ([deploy-pipeline.md](deploy-pipeline.md)): once it is set up, pushing a release tag builds the images, waits for your approval, deploys with a backup and an automatic rollback, and smoke-tests the site. Set it up after the first deployment above works. By hand, the same steps look like this.

Update: run the **images** workflow again (step 2), then on the server:

```
scripts/backup.sh --encrypt-to age1...                    # always first
cp .env ~/env-before-$(date +%Y%m%d)                      # keeps the old digests; the file holds secrets, so keep it mode 600 and off any share
# replace the five *_IMAGE= lines in .env with the new ones, using an editor
$DC pull && $DC up -d --no-build && $DC ps
```

Then repeat the checks of steps 9 and 10. **Roll back:** put the old five lines back (from the copy) and run the same `pull` and `up -d --no-build`. If a release changed the databases and the old version cannot read them, restore the backup taken before it ([backup.md](backup.md), "Restoring for real").

## 13. If something goes wrong

| Symptom | Likely cause and what to do |
| --- | --- |
| `docker compose pull` says denied or unauthorized | Not logged in to `ghcr.io`, the token lacks `read:packages`, or the package is private under another account. Log in again, or make the packages public. |
| Compose starts building images | A `*_IMAGE=` line is missing from `.env`, or `--no-build` was left out. Check `grep -c '_IMAGE=' .env` is 5. |
| Caddy has no certificate | The DNS name does not point at the server yet, port 80 or 443 is blocked (provider firewall too), or Let's Encrypt rate limits apply after many tries (wait an hour). Look at `$DC logs proxy`. |
| A service is unhealthy | `$DC logs gateway` (or `llm-proxy`, `sandbox-runner`). A secret shorter than 24 characters or with fewer than 10 different ones is refused at start. |
| The runner refuses to start | The runtime is `runc` or gVisor is not registered: `setup.sh --only verify`. Do not set `ALLOW_INSECURE_RUNTIME`: under `runc` a sandbox shares the host's kernel. |
| A workspace does not start | `docker logs dsh-sbx-<id>` and `$DC logs sandbox-runner`; check memory (`free -m`) and disk (`df -h`). |
| The firewall phase stops with `ERROR: Invalid position '1'` | An older `setup.sh`. `git pull` and run it again, or add the first ufw rule by hand (step 5). |
| Sign-in returns 403, or a workspace shows "refused to connect" or never connects | `PUBLIC_URL` is not the address in the browser's address bar (step 7). Fix `.env`, `$DC up -d --no-build`, remove the workspace containers. |
| `ssh: connect ... Connection refused` on port 22, while `systemctl status ssh` shows sshd running | Probably fail2ban banning **your own address** after a few failed logins (a ban shows as a refusal, not a timeout). In the provider's web console: `fail2ban-client status sshd`, then `fail2ban-client set sshd unbanip <your address>`. Details and background: [fail2ban.md](fail2ban.md). |
| Locked out of SSH | Use the provider's web console; `/etc/ssh/sshd_config.d/50-dsh-cloud.conf` is the file `--harden-ssh` wrote (the previous file is saved beside it as `.dsh-bak-*`). |

## What is verified, and what is not

Verified: the pieces in isolation. `setup.sh` has 14 tests against a fake root and a dry run on the Lima VM; the image build and publish scripts have tests and a local build of the locked harness commit; `backup.sh` and `restore.sh` ran for real on the Lima stack; the production Caddy file passes `caddy validate`; the compose file starts with image digests in place of local names.

**Run for real (the owner's reports, not re-checked by me):** `setup.sh` first stopped on the `ufw insert 1` bug (found on 2026-12-03, fixed and checked against a real ufw in a container, [vps-setup.md](vps-setup.md)). Since then the server has been set up and the pipeline has deployed to it: on 2026-12-12 the deploy job reached the server, deployed, an invite was created and a sign-in worked ([deploy-pipeline.md](deploy-pipeline.md)), and on 2026-12-15 a deploy on a full disk failed and rolled back (the `.env` bug it showed is fixed). So the **images** workflow, the server pulling images from `ghcr.io` and the public site answering have worked on a real server. Which individual `setup.sh` phases ran cleanly was not written down at the time.

**Still never seen for real, so expect surprises:** a per-phase record of `setup.sh` on a real server (the firewall once enabled, `upgrades`, `user`, the SSH change, `env`, `verify`), the Docker and gVisor repository keys (the Docker key fingerprint in the script is from memory and the script stops if it is wrong), HTTP/3 on 443/udp, the firewall keeping out the other published ports (Docker publishes around `ufw`; step 9's scan is how you find out), the runner on a host where the Docker socket belongs to `root:docker` (only Lima was tried on its own), and the sandbox network pool being unable to reach the host (SEC-20: from a workspace, `nc <host bridge ip> 22` should fail).

When a step does not match what it says you will see, **stop and send me the step number and the output** (with secrets removed). Each surprise becomes a fix, a test and a line in this guide.

## After this works

The by-hand parts are automated by the pipeline in [deploy-pipeline.md](deploy-pipeline.md): a deploy job that runs after the image build, waits for your approval in a GitHub Environment, connects with an SSH key that can run one command, and takes the backup, pulls, starts, health-checks and, if needed, rolls back for you, then smoke-tests the site from outside. It needs steps 7 to 11 here to have worked first, and `DSH_IMAGE_PREFIX` and `DSH_BACKUP_RECIPIENT` in the server's `.env` (the pipeline's setup step adds them).
