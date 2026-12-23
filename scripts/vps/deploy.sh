#!/bin/sh
# Deploy one release on this server, from the five image digests the CI image build produced (docs/deploy-pipeline.md). It is the FORCED COMMAND of
# the CI deploy key (scripts/vps/setup.sh --deploy-key-file): that key can run this script and nothing else, and this script takes nothing from the
# caller but a verb and the five digest lines, which it checks before it touches anything.
#
# Called by CI over SSH (the verb is what the client asked for; the command line is otherwise ignored):
#   ssh dsh@server deploy < images.env      deploy the release named by the five lines of images.env
#   ssh dsh@server rollback                 put the previous release back
#   ssh dsh@server status                   which release runs, the previous one, service health, the last log lines
#   ssh dsh@server artex-image < artex.env  put the ARTEX sandbox image (one line, ARTEX_SANDBOX_IMAGE=<prefix>-sandbox-artex@sha256:...) in place
#   ssh dsh@server restart SERVICE          recreate ONE service so it reads the current .env again: gateway, sandbox-runner, llm-proxy, egress-proxy or proxy (Caddy)
# Called by hand on the server, in the checkout:
#   scripts/vps/deploy.sh deploy < images.env | rollback | status | artex-image < artex.env | restart SERVICE | --help
#
# What `deploy` does, in order, and what it refuses:
#   0. brings the checkout up to date first: git fetch origin main and a fast-forward only (refused with nothing changed when the checkout has local changes,
#      is not on main, has diverged or cannot reach origin), then starts itself again when the scripts moved. See update_checkout; DEPLOY_GIT_PULL=0 skips it;
#   1. takes a lock (one deploy at a time) and checks .env (mode 600, DOMAIN set, DSH_IMAGE_PREFIX set, gVisor registered, the runtime not weakened)
#      and that the disk has room (DEPLOY_MIN_FREE_MB, default 6144, on Docker's and containerd's directories and the checkout; when short it first removes
#      this project's old images that no saved release and no container needs, and the build cache, never volumes, and looks again), then keeps a copy
#      of the good .env in .deploy/env.last-good; any of these failing refuses with nothing changed (exit 3);
#   2. checks every input line: exactly GATEWAY_IMAGE, RUNNER_IMAGE, LLM_PROXY_IMAGE, EGRESS_PROXY_IMAGE and SANDBOX_IMAGE, each
#      <DSH_IMAGE_PREFIX>-<service>@sha256:<64 hex>, so a deploy can only name this project's images, by digest, never a tag or another registry;
#   3. when the stack already holds data, takes an encrypted backup first (DSH_BACKUP_RECIPIENT in .env is required) and stops if that fails, with
#      nothing changed;
#   4. saves the five lines now in .env as the previous release, writes the new ones (every other line of .env is kept, the file stays mode 600).
#      The new .env is built beside the old one and checked line for line (a checksum of every kept line, and of the lines added) before it replaces
#      it, so a full disk or any other failed write leaves the old .env as it was and refuses (exit 3) instead of leaving a truncated one;
#   5. `docker compose pull`, `up -d --no-build`, waits for the services to be healthy, then asks the gateway for /gw/healthz through Caddy over
#      HTTPS (a valid certificate, no -k);
#   6. if any of 5 fails, puts the previous digests back and starts them again (exit 4); with no previous release it says so (exit 5).
# `artex-image` is a release of its own (the 9 GB ARTEX sandbox image is not one of the five, so an ordinary release never carries it): it checks the one
# line the same way (<DSH_IMAGE_PREFIX>-sandbox-artex@sha256:<64 hex>), pulls the image first and changes nothing if the pull fails, writes
# ARTEX_SANDBOX_IMAGE into .env (the other lines are kept, mode 600), recreates ONLY the runner so it starts new ARTEX sandboxes from that image (running
# sandboxes are separate containers and are not touched), waits for health, and on failure puts the previous value back (exit 4). The image is about
# 9 GB, so this verb wants DEPLOY_ARTEX_MIN_FREE_MB (default 12288) free before it pulls. After the pull and before anything is written it takes the same encrypted backup as `deploy`
# (a stack that holds data needs DSH_BACKUP_RECIPIENT; a failed backup refuses with nothing changed), because ARTEX sandboxes are recreated from the new image at their next
# start and ARTEX migrates its database forward there, one way. It says how many ARTEX sandboxes are running at that moment; they are not stopped.
# `restart SERVICE` is for a setting that lives in .env or in the compose file and that a running container never re-reads (a limit, a model name, a
# timeout): it takes the lock, runs the same checks as a deploy, and runs `docker compose up -d --no-build --no-deps --force-recreate SERVICE` for that one
# service. No image is pulled, no image line and no other line of .env is changed, no other service is touched, and no sandbox is stopped (sandboxes are
# separate containers, not compose services). The service name must be one of the five exact words above: anything else, and any extra word, is refused
# before anything runs. It then waits for the service to be healthy and for the gateway to answer over HTTPS (exit 4 when it does not; there is nothing to
# roll back, because nothing in .env changed). Restarting `gateway` ends open sessions for a few seconds; `proxy` drops open connections.
# It never prints .env, never reads it with the shell (single keys are picked out with grep), and never builds an image.
#
# Exit codes: 0 deployed, 2 bad call or bad input, 3 refused before anything changed, 4 failed and rolled back, 5 failed and could not roll back.
# Settings for tests: DSH_DEPLOY_ROOT (the checkout, default this script's), DEPLOY_POLLS (how many times to check for health before giving up,
# default 60), DEPLOY_POLL_SECONDS (the pause between checks, default 3: three minutes in all), DEPLOY_MIN_FREE_MB, DEPLOY_ARTEX_MIN_FREE_MB and
# DEPLOY_ROLLBACK_MIN_FREE_MB (free disk wanted by deploy, artex-image and rollback; 0 switches the check off), DEPLOY_AUTO_PRUNE (0 stops the script from
# removing old images of this project and the build cache when the disk is short; see reclaim_space).
set -eu

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="${DSH_DEPLOY_ROOT:-$(cd "$HERE/../.." && pwd)}"
ENV_FILE="$ROOT/.env"
STATE="$ROOT/.deploy"
POLLS="${DEPLOY_POLLS:-60}"
POLL="${DEPLOY_POLL_SECONDS:-3}"
VARS="GATEWAY_IMAGE RUNNER_IMAGE LLM_PROXY_IMAGE EGRESS_PROXY_IMAGE SANDBOX_IMAGE"
SERVICES="gateway sandbox-runner llm-proxy egress-proxy"

usage() { sed -n '2,/^set -eu/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'; }
say() { printf '==> %s\n' "$*"; }
note() { printf '    %s\n' "$*"; }
die() { code="$1"; shift; printf 'deploy: %s\n' "$*" >&2; exit "$code"; }

# The verb: what the SSH client asked for (the forced command ignores the rest), or the first argument when run by hand. Exact words only.
verb="${SSH_ORIGINAL_COMMAND:-${1:-}${2:+ $2}}"
case "$verb" in
  deploy|rollback|status|artex-image) ;;
  # The service is one of the compose services this script manages, spelled out: no pattern, so nothing else can get through.
  "restart gateway"|"restart sandbox-runner"|"restart llm-proxy"|"restart egress-proxy"|"restart proxy") RESTART_SERVICE="${verb#restart }"; verb=restart ;;
  restart|restart\ *) die 2 "restart needs one service: gateway, sandbox-runner, llm-proxy, egress-proxy or proxy" ;;
  -h|--help|help) usage; exit 0 ;;
  '') usage >&2; exit 2 ;;
  *) die 2 "unknown command (allowed: deploy, rollback, status, artex-image, restart SERVICE)" ;;
esac

# ---- reading .env without sourcing it ----
envval() { # the last value of KEY in .env, without surrounding quotes; nothing when absent
  [ -f "$ENV_FILE" ] || return 0
  grep -E "^[[:space:]]*$1=" "$ENV_FILE" 2>/dev/null | tail -n 1 | sed -e "s/^[[:space:]]*$1=//" -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'\$/\1/" || true
}
mode_ok() { [ "$(ls -ld "$1" | cut -c5-10)" = "------" ]; } # no access for group or others

COMPOSE_FILE="$ROOT/infra/docker-compose.gateway.yml"
compose() { docker compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE" "$@"; }

# ---- the lock: one deploy at a time ----
acquire_lock() {
  mkdir -p "$STATE"; chmod 700 "$STATE"
  if ! mkdir "$STATE/lock" 2>/dev/null; then
    holder="$(cat "$STATE/lock/pid" 2>/dev/null || true)"
    if [ -n "$holder" ] && kill -0 "$holder" 2>/dev/null; then die 3 "another deploy is running (pid $holder)"; fi
    rm -rf "$STATE/lock"; mkdir "$STATE/lock" || die 3 "cannot take the deploy lock"
  fi
  echo $$ > "$STATE/lock/pid"
  trap 'rm -rf "$STATE/lock"' EXIT
}

# ---- the digest lines ----
valid_prefix() { printf '%s' "$1" | grep -Eq '^[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:[0-9]+)?(/[a-z0-9]([a-z0-9._-]*[a-z0-9])?)+$'; }
repo_suffix() { # the repository name each variable must point at, after the prefix
  case "$1" in
    GATEWAY_IMAGE) echo gateway ;; RUNNER_IMAGE) echo sandbox-runner ;; LLM_PROXY_IMAGE) echo llm-proxy ;;
    EGRESS_PROXY_IMAGE) echo egress-proxy ;; SANDBOX_IMAGE) echo sandbox ;;
  esac
}
# check_lines FILE PREFIX: every one of the five variables exactly once, each <prefix>-<service>@sha256:<64 hex>, nothing else in the file.
check_lines() {
  f="$1"; prefix="$2"
  [ "$(grep -c . "$f")" = 5 ] || return 1
  for v in $VARS; do
    [ "$(grep -c "^$v=" "$f")" = 1 ] || return 1
    want="$prefix-$(repo_suffix "$v")"
    got="$(sed -n "s/^$v=//p" "$f")"
    case "$got" in "$want@sha256:"*) ;; *) return 1 ;; esac
    printf '%s' "${got#"$want@sha256:"}" | grep -Eq '^[0-9a-f]{64}$' || return 1
  done
}
current_lines() { # the five lines now in .env, as a file's content
  for v in $VARS; do l="$(grep -E "^$v=" "$ENV_FILE" 2>/dev/null | tail -n 1 || true)"; [ -z "$l" ] || printf '%s\n' "$l"; done
}
# rewrite_env PATTERN FILE|"": .env without the lines that match PATTERN (an ERE), then the lines of FILE (when given). Built in a new file beside .env,
# mode 600, nothing printed. The new file replaces .env only after it has been checked: the lines kept are exactly the lines that were there and the
# lines added are exactly FILE's. A write that fails (a full disk makes grep and cat fail part way) or comes out short returns 1 and leaves .env as it was.
# (An earlier version ignored grep's exit status and moved whatever was written over .env: on a full disk that left it empty.)
rewrite_env() {
  new="$ENV_FILE.new.$$"; rm -f "$new"
  if ! ( umask 077
         rc=0; grep -Ev "$1" "$ENV_FILE" > "$new" || rc=$?
         [ "$rc" -le 1 ] || exit 1
         [ -z "$2" ] || cat "$2" >> "$new" ); then rm -f "$new"; return 1; fi
  kept_old="$(grep -Ev "$1" "$ENV_FILE" | cksum)"; kept_new="$(grep -Ev "$1" "$new" | cksum)"
  added_new="$(grep -E "$1" "$new" | cksum)"; if [ -n "$2" ]; then added_want="$(cksum < "$2")"; else added_want="$(printf '' | cksum)"; fi
  if [ "$kept_old" != "$kept_new" ] || [ "$added_new" != "$added_want" ]; then rm -f "$new"; return 1; fi
  chmod 600 "$new" && mv "$new" "$ENV_FILE" || { rm -f "$new"; return 1; }
}
ENV_WRITE_FAILED=".env could not be rewritten safely (is the disk full? df -h): it was left exactly as it was"
# write_env FILE: .env without any of the five variables, then the five lines of FILE.
write_env() { rewrite_env '^[[:space:]]*(GATEWAY_IMAGE|RUNNER_IMAGE|LLM_PROXY_IMAGE|EGRESS_PROXY_IMAGE|SANDBOX_IMAGE)=' "$1"; }

# ---- waiting for the stack ----
service_state() { # healthy, unhealthy, starting, running (no health check), or absent
  id="$(compose ps -q "$1" 2>/dev/null | head -n 1 || true)"
  [ -n "$id" ] || { echo absent; return; }
  docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$id" 2>/dev/null || echo absent
}
wait_healthy() {
  n=0
  while :; do
    bad=""
    for s in $SERVICES; do
      case "$(service_state "$s")" in healthy|running) ;; *) bad="$bad $s" ;; esac
    done
    [ -n "$bad" ] || return 0
    n=$((n + 1))
    [ "$n" -lt "$POLLS" ] || { note "not healthy after $POLLS checks:$bad"; return 1; }
    sleep "$POLL"
  done
}
smoke_local() { # the gateway through Caddy on this host: the real certificate for DOMAIN, no -k
  domain="$(envval DOMAIN)"; n=0
  while :; do
    if curl -fsS --max-time 10 -o /dev/null --resolve "$domain:443:127.0.0.1" "https://$domain/gw/healthz" 2>/dev/null; then return 0; fi
    n=$((n + 1))
    [ "$n" -lt "$POLLS" ] || { note "https://$domain/gw/healthz did not answer with a valid certificate"; return 1; }
    sleep "$POLL"
  done
}
start_release() { compose pull >/dev/null && compose up -d --no-build --remove-orphans >/dev/null && wait_healthy && smoke_local; }
# A release that ran here before has its images on this disk: start those first, and pull only if they are gone, so a rollback still works
# while the registry is unreachable (the usual day for needing one).
start_known_release() {
  { compose up -d --no-build --remove-orphans >/dev/null 2>&1 || { compose pull >/dev/null && compose up -d --no-build --remove-orphans >/dev/null; }; } && wait_healthy && smoke_local
}

record_release() { # $1 = file with the five lines now running
  mkdir -p "$STATE/releases"; chmod 700 "$STATE/releases"
  ( umask 077; cp "$1" "$STATE/current.env"; cp "$1" "$STATE/releases/$(date -u +%Y%m%dT%H%M%SZ).env" )
  ls -1t "$STATE/releases" 2>/dev/null | tail -n +21 | while read -r old; do rm -f "$STATE/releases/$old"; done
  printf '%s release %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$(cat "$1" | { sha256sum 2>/dev/null || shasum -a 256; } | cut -c1-12)" >> "$STATE/log"
}

# ---- the checkout: scripts, compose files and Caddy config come from it, so a deploy brings it up to date first ----
# update_checkout: fast-forwards the checkout to origin/main and sets CHECKOUT_MOVED=1 when the commit changed. It takes nothing from the caller (the branch and the
# remote are fixed; a deploy sends only five digest lines). It refuses, with nothing changed, when the checkout has local changes, is not on main, cannot be
# fast-forwarded (local commits are never merged, reset or discarded), or origin cannot be reached. `rollback` and `status` never call it: a rollback has to work
# on the day GitHub does not. DEPLOY_GIT_PULL=0 (environment or .env) switches it off. A directory that is not a git checkout is left as it is.
CHECKOUT_MOVED=0
update_checkout() {
  [ "${DEPLOY_GIT_PULL:-$(envval DEPLOY_GIT_PULL)}" != 0 ] || { note "DEPLOY_GIT_PULL=0: the checkout is not updated"; return 0; }
  [ -e "$ROOT/.git" ] || { note "$ROOT is not a git checkout: not updated"; return 0; }
  command -v git >/dev/null 2>&1 || die 3 "git is not installed (apt-get install git), and the checkout cannot be updated without it. Nothing was changed; DEPLOY_GIT_PULL=0 skips the update"
  say "updating the checkout from origin/main"
  branch="$(git -C "$ROOT" symbolic-ref --short -q HEAD || true)"
  [ "$branch" = main ] || die 3 "the checkout is on '${branch:-a detached commit}', not main: switch it back (git switch main) and run the deploy again. Nothing was changed"
  [ -z "$(git -C "$ROOT" status --porcelain --untracked-files=no 2>/dev/null)" ] || die 3 "the checkout has local changes (git status): commit them elsewhere or undo them, then run the deploy again. Nothing was changed"
  before="$(git -C "$ROOT" rev-parse HEAD)"
  GIT_TERMINAL_PROMPT=0 git -C "$ROOT" fetch --quiet origin main || die 3 "could not fetch origin main (network, or this server cannot read the repository). Nothing was changed; DEPLOY_GIT_PULL=0 skips the update"
  git -C "$ROOT" merge --ff-only --quiet FETCH_HEAD || die 3 "the checkout cannot be fast-forwarded to origin/main (it has commits of its own?). Nothing was changed"
  after="$(git -C "$ROOT" rev-parse HEAD)"
  if [ "$before" != "$after" ]; then CHECKOUT_MOVED=1; note "checkout moved $(printf '%s' "$before" | cut -c1-7) -> $(printf '%s' "$after" | cut -c1-7)"; else note "checkout already at $(printf '%s' "$after" | cut -c1-7)"; fi
}

# ---- room on the disk, and a copy of .env ----
# free_mb DIR: megabytes free on the filesystem holding DIR (empty when df cannot say).
free_mb() { df -Pk "$1" 2>/dev/null | awk 'NR==2 { print int($4 / 1024) }'; }
# lacking MB: prints "DIR HAVE" for the first of Docker's directory, containerd's and the checkout with less than MB free; prints nothing when all have enough.
lacking() {
  want="$1"
  droot="$(docker info --format '{{.DockerRootDir}}' 2>/dev/null || true)"
  for d in "$droot" /var/lib/docker /var/lib/containerd "$ROOT"; do
    case "$d" in /*) [ -d "$d" ] || continue ;; *) continue ;; esac
    have="$(free_mb "$d")"; [ -n "$have" ] || continue
    [ "$have" -ge "$want" ] || { printf '%s %s\n' "$d" "$have"; return 0; }
  done
}
# reclaim_space: frees disk by removing only what this project no longer needs: its OWN images (<DSH_IMAGE_PREFIX>-*) that are not in .env now, not in a saved
# release (a rollback starts from those) and not the ARTEX image (not one of the five, and 9 GB to fetch again), plus the build cache. docker refuses to remove an
# image a container uses (no -f here), and nothing else is touched: not volumes (they hold people's files), not other images, not containers. This is deliberately
# narrower than `docker image prune -a`, which would also delete the previous release and the ARTEX image whenever no container happens to use them.
reclaim_space() {
  keep="$STATE/keep.$$"; mkdir -p "$STATE"
  ( umask 077; : > "$keep"
    for f in "$ENV_FILE" "$STATE/current.env" "$STATE/previous.env" "$STATE/before.env" "$STATE/artex-current.env" "$STATE/artex-previous.env" "$STATE/artex-before.env"; do
      [ -f "$f" ] && grep -E '^[A-Z_]+_IMAGE=.*@sha256:[0-9a-f]{64}' "$f" | sed -e 's/^[A-Z_]*=//' -e 's/^"//' -e 's/"$//' >> "$keep" || true
    done )
  if [ -n "${PREFIX:-}" ] && [ -s "$keep" ]; then
    docker image ls --digests --no-trunc --format '{{.Repository}}@{{.Digest}}' 2>/dev/null | grep -E '@sha256:[0-9a-f]{64}$' | sort -u \
      | awk -v p="$PREFIX-" 'index($0, p) == 1' | grep -vxFf "$keep" > "$keep.old" || true
    while read -r ref; do
      [ -n "$ref" ] || continue
      if docker rmi "$ref" >/dev/null 2>&1; then note "removed the old image $ref"; fi
    done < "$keep.old"
  else
    note "no saved release found, so no old image was removed"
  fi
  docker builder prune -f >/dev/null 2>&1 || true
  rm -f "$keep" "$keep.old"
}
# need_disk MB: refuses (exit 3, nothing changed) when Docker's directory, containerd's or the checkout has less than MB free. 0 switches it off.
# Before refusing it frees space once with reclaim_space (DEPLOY_AUTO_PRUNE=0 switches that off) and looks again.
need_disk() {
  want="$1"; [ "$want" -gt 0 ] 2>/dev/null || return 0
  short="$(lacking "$want")"; [ -n "$short" ] || return 0
  if [ "${DEPLOY_AUTO_PRUNE:-1}" != 0 ]; then
    note "only ${short#* } MB free on ${short%% *}, and this needs $want MB: removing this project's old unused images and the build cache first (volumes are never touched)"
    reclaim_space
    short="$(lacking "$want")"; [ -n "$short" ] || { note "enough room now"; return 0; }
  fi
  die 3 "only ${short#* } MB free on ${short%% *}, and this needs $want MB: free space first (never prune volumes, they hold people's files; docker image prune -a -f would also remove the previous release and the ARTEX image), then run it again. Nothing was changed"
}
# save_env_copy: .env as it is now, in .deploy/env.last-good (mode 600, the same trust as .env itself), so a damaged .env can be put back by hand.
save_env_copy() {
  mkdir -p "$STATE"; chmod 700 "$STATE" 2>/dev/null || true
  ( umask 077; rm -rf "$STATE/env.last-good.new"; cp "$ENV_FILE" "$STATE/env.last-good.new" && cmp -s "$ENV_FILE" "$STATE/env.last-good.new" && mv "$STATE/env.last-good.new" "$STATE/env.last-good" ) \
    || { rm -rf "$STATE/env.last-good.new" 2>/dev/null || true; die 3 "could not save a copy of .env in $STATE (is the disk full?). Nothing was changed"; }
}

# ---- the backup that comes first ----
# Over existing data an encrypted backup is taken before anything changes (DSH_BACKUP_RECIPIENT is required then, and a failed backup refuses with nothing
# changed, exit 3). On a server with no data yet there is nothing to back up. Used by deploy and by artex-image.
backup_first() { # $1 = what is about to change, for the refusal text
  if docker volume inspect dshcloud_gateway-data >/dev/null 2>&1; then
    say "encrypted backup before touching anything"
    recipient="$(envval DSH_BACKUP_RECIPIENT)"
    [ -n "$recipient" ] || die 3 "DSH_BACKUP_RECIPIENT is not set in .env: refusing to $1 over existing data without an encrypted backup (nothing was changed)"
    "$ROOT/scripts/backup.sh" --encrypt-to "$recipient" >/dev/null || die 3 "the backup failed; nothing was changed"
    note "backup taken and verified"
  else
    note "no data on this server yet: no backup needed"
  fi
}

# ---- common checks ----
preflight() {
  [ -f "$ENV_FILE" ] || die 3 "$ENV_FILE does not exist (create it first: docs/deploy-first-vps.md)"
  mode_ok "$ENV_FILE" || die 3 ".env must not be readable by group or others (chmod 600)"
  [ -n "$(envval DOMAIN)" ] || die 3 "DOMAIN is not set in .env"
  PREFIX="$(envval DSH_IMAGE_PREFIX)"
  [ -n "$PREFIX" ] || die 3 "DSH_IMAGE_PREFIX is not set in .env (for example ghcr.io/owner/dsh-cloud)"
  valid_prefix "$PREFIX" || die 3 "DSH_IMAGE_PREFIX is not a lower-case registry path"
  docker info >/dev/null 2>&1 || die 3 "Docker is not reachable"
  docker info --format '{{range $k,$v := .Runtimes}}{{$k}} {{end}}' 2>/dev/null | grep -qw runsc || die 3 "gVisor (runsc) is not registered with Docker"
  rt="$(envval SANDBOX_RUNTIME)"; [ -z "$rt" ] || [ "$rt" = runsc ] || die 3 "SANDBOX_RUNTIME in .env is $rt: sandboxes must run under runsc"
  [ "$(envval ALLOW_INSECURE_RUNTIME)" != true ] || die 3 "ALLOW_INSECURE_RUNTIME=true in .env: refusing to deploy a stack that runs sandboxes without gVisor"
}

cmd_status() {
  [ -f "$ENV_FILE" ] || die 3 "$ENV_FILE does not exist"
  say "release running (the five lines in .env)"; current_lines | sed 's/^/    /'
  say "ARTEX sandbox image"; note "$(grep -E '^ARTEX_SANDBOX_IMAGE=' "$ENV_FILE" 2>/dev/null | tail -n 1 || true)"; [ -n "$(envval ARTEX_SANDBOX_IMAGE)" ] || note "none set (ARTEX sandboxes start from the default local tag)"
  say "previous release"; if [ -f "$STATE/previous.env" ]; then sed 's/^/    /' "$STATE/previous.env"; else note "none"; fi
  say "services"; for s in $SERVICES; do note "$s: $(service_state "$s")"; done
  say "last log lines"; if [ -f "$STATE/log" ]; then tail -n 5 "$STATE/log" | sed 's/^/    /'; else note "none"; fi
}

# ---- rolling back ----
# restore_previous: the saved lines go back into .env and are started again. Returns non-zero when it could not.
restore_previous() {
  [ -s "$STATE/previous.env" ] || return 1
  write_env "$STATE/previous.env" || return 1
  start_known_release
}

cmd_deploy() {
  acquire_lock; preflight
  need_disk "${DEPLOY_MIN_FREE_MB:-6144}"; save_env_copy
  say "checking the release"
  input="$STATE/input.$$"; ( umask 077; head -c 4096 > "$input" )
  trap 'rm -f "$input"; rm -rf "$STATE/lock"' EXIT
  grep -Ev '^[[:space:]]*$' "$input" > "$input.clean" || true; mv "$input.clean" "$input"
  check_lines "$input" "$PREFIX" || die 2 "the input must be exactly the five lines GATEWAY_IMAGE, RUNNER_IMAGE, LLM_PROXY_IMAGE, EGRESS_PROXY_IMAGE and SANDBOX_IMAGE, each $PREFIX-<service>@sha256:<64 hex digits>"
  sed 's/^/    /' "$input"

  first=0
  ( umask 077; current_lines > "$STATE/before.env" )
  [ -s "$STATE/before.env" ] && check_lines "$STATE/before.env" "$PREFIX" || first=1
  if cmp -s "$input" "$STATE/before.env" 2>/dev/null; then note "these digests are already the release in .env; the stack is brought up to date anyway"; fi

  backup_first deploy

  say "writing the release into .env and starting it"
  write_env "$input" || die 3 "$ENV_WRITE_FAILED; nothing was changed"
  if [ "$first" = 0 ]; then ( umask 077; cp "$STATE/before.env" "$STATE/previous.env" ); else rm -f "$STATE/previous.env"; fi
  if start_release; then
    record_release "$input"
    say "deployed"; note "services healthy and the gateway answers over HTTPS on $(envval DOMAIN)"
    exit 0
  fi
  say "the release did not come up"
  if [ "$first" = 1 ]; then die 5 "failed, and there is no previous release to go back to (the stack is left as it is: docker compose ps and logs)"; fi
  say "rolling back to the previous release"
  if restore_previous; then
    record_release "$STATE/previous.env"
    die 4 "the new release failed its checks; the previous release is running again"
  fi
  die 5 "the new release failed and the previous one did not come up either: check docker compose ps and logs; the previous digests are in $STATE/previous.env"
}

cmd_rollback() {
  acquire_lock; preflight
  need_disk "${DEPLOY_ROLLBACK_MIN_FREE_MB:-200}"; save_env_copy
  [ -s "$STATE/previous.env" ] || die 3 "there is no previous release saved (nothing to roll back to)"
  PREFIX="$(envval DSH_IMAGE_PREFIX)"
  check_lines "$STATE/previous.env" "$PREFIX" || die 3 "the saved previous release does not pass the checks"
  say "rolling back"
  ( umask 077; current_lines > "$STATE/before.env" )
  if docker volume inspect dshcloud_gateway-data >/dev/null 2>&1 && [ -n "$(envval DSH_BACKUP_RECIPIENT)" ]; then
    "$ROOT/scripts/backup.sh" --encrypt-to "$(envval DSH_BACKUP_RECIPIENT)" >/dev/null || die 3 "the backup failed; nothing was changed"
    note "backup taken and verified"
  fi
  cp "$STATE/previous.env" "$STATE/target.env"
  write_env "$STATE/target.env" || { rm -f "$STATE/target.env"; die 3 "$ENV_WRITE_FAILED; nothing was changed"; }
  if start_known_release; then
    # What was running is now the one to go back to, so a second rollback undoes this one.
    [ ! -s "$STATE/before.env" ] || ( umask 077; cp "$STATE/before.env" "$STATE/previous.env" )
    record_release "$STATE/target.env"; rm -f "$STATE/target.env"
    say "rolled back"; exit 0
  fi
  [ ! -s "$STATE/before.env" ] || { write_env "$STATE/before.env" && { start_known_release || true; }; }
  die 5 "the previous release did not come up; the release that was running before is back in .env: check docker compose ps and logs"
}

# ---- the ARTEX sandbox image: its own release ----
# set_artex FILE|"": .env without any ARTEX_SANDBOX_IMAGE line, then the line in FILE (when given). Atomic, mode 600, nothing printed.
set_artex() { rewrite_env '^[[:space:]]*ARTEX_SANDBOX_IMAGE=' "$1"; }
start_runner() { compose up -d --no-build --no-deps sandbox-runner >/dev/null && wait_healthy && smoke_local; }
cmd_artex_image() {
  acquire_lock; preflight
  need_disk "${DEPLOY_ARTEX_MIN_FREE_MB:-12288}"; save_env_copy
  say "checking the ARTEX image line"
  input="$STATE/artex-input.$$"; ( umask 077; head -c 1024 > "$input" )
  trap 'rm -f "$input"; rm -rf "$STATE/lock"' EXIT
  grep -Ev '^[[:space:]]*$' "$input" > "$input.clean" || true; mv "$input.clean" "$input"
  want="$PREFIX-sandbox-artex"
  [ "$(grep -c . "$input")" = 1 ] && grep -Eq "^ARTEX_SANDBOX_IMAGE=$want@sha256:[0-9a-f]{64}\$" "$input" || die 2 "the input must be exactly one line, ARTEX_SANDBOX_IMAGE=$want@sha256:<64 hex digits>"
  ref="$(sed -n 's/^ARTEX_SANDBOX_IMAGE=//p' "$input")"
  note "$ref"
  ( umask 077; grep -E '^ARTEX_SANDBOX_IMAGE=' "$ENV_FILE" 2>/dev/null | tail -n 1 > "$STATE/artex-before.env" || true )
  if cmp -s "$input" "$STATE/artex-before.env" 2>/dev/null; then note "this is already the image in .env; the runner is brought up to date anyway"; fi
  say "pulling it (nothing changes if this fails)"
  docker pull "$ref" >/dev/null || die 3 "could not pull $ref (nothing was changed)"
  # An ARTEX sandbox that is not running is recreated from the new image at its next start, and ARTEX migrates its database forward then, with no way
  # back (a rollback is a restore), so the backup is taken first. A running sandbox is left alone: it is upgraded after it stops. Its database is copied
  # while it runs (scripts/backup.sh does not stop sandboxes), which the output says; stop it from the dashboard first for a copy that is certain to be clean.
  running="$(docker ps --filter label=dsh-cloud.kind=artex --filter status=running --format '{{.Names}}' 2>/dev/null | grep -c . || true)"
  if [ "${running:-0}" -gt 0 ]; then note "$running ARTEX sandbox(es) running now: their databases are copied while they run, and each is upgraded the next time it starts after it stops"; fi
  backup_first "put a new ARTEX image in place"
  say "writing it into .env and recreating the runner"
  set_artex "$input" || die 3 "$ENV_WRITE_FAILED; the image was pulled but nothing else was changed"
  if start_runner; then
    mkdir -p "$STATE"; ( umask 077; [ ! -s "$STATE/artex-before.env" ] || cp "$STATE/artex-before.env" "$STATE/artex-previous.env"; cp "$input" "$STATE/artex-current.env" )
    printf '%s artex-image %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$(printf '%s' "${ref##*@sha256:}" | cut -c1-12)" >> "$STATE/log"
    say "done"; note "new ARTEX sandboxes start from this image; an existing one that is not running is recreated from it (volumes kept) at its next start, and a running one keeps its container until it stops"
    exit 0
  fi
  say "the runner did not come up with it; putting the previous value back"
  if [ -s "$STATE/artex-before.env" ]; then set_artex "$STATE/artex-before.env" || true; else set_artex "" || true; fi
  if start_runner; then die 4 "the runner failed with the new image; the previous setting is back and healthy"; fi
  die 5 "the runner failed with the new image and did not come up with the previous setting either: check docker compose ps and logs"
}

# ---- restarting one service ----
wait_service() { # healthy or running; gives up after POLLS checks
  n=0
  while :; do
    case "$(service_state "$1")" in healthy|running) return 0 ;; esac
    n=$((n + 1))
    [ "$n" -lt "$POLLS" ] || { note "$1 is not healthy after $POLLS checks"; return 1; }
    sleep "$POLL"
  done
}
cmd_restart() {
  acquire_lock; preflight
  say "recreating $RESTART_SERVICE (same images, same .env; nothing is pulled and no other service is touched)"
  if compose up -d --no-build --no-deps --force-recreate "$RESTART_SERVICE" >/dev/null && wait_service "$RESTART_SERVICE" && smoke_local; then
    mkdir -p "$STATE"; printf '%s restart %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$RESTART_SERVICE" >> "$STATE/log"
    say "done"; note "$RESTART_SERVICE is up and the gateway answers over HTTPS"
    exit 0
  fi
  die 4 "$RESTART_SERVICE did not come back healthy (nothing in .env was changed, so there is nothing to roll back): check docker compose ps and docker compose logs $RESTART_SERVICE"
}

case "$verb" in
  restart) cmd_restart ;;
  artex-image) cmd_artex_image ;;
  deploy)
    # Once per deploy, before the lock: a script that was just replaced on disk must not keep running from its old text, so start it again from the new one.
    if [ -z "${DSH_DEPLOY_UPDATED:-}" ]; then
      update_checkout
      if [ "$CHECKOUT_MOVED" = 1 ]; then DSH_DEPLOY_UPDATED=1 exec sh "$0" "$@"; fi
    fi
    cmd_deploy ;;
  rollback) cmd_rollback ;;
  status) cmd_status ;;
esac
