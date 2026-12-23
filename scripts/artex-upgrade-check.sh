#!/bin/sh
# Checks that a new ARTEX sandbox image starts on the volumes a sandbox made with the old one (docs/research-artex.md, "Upgrade from 0.7.1 to 0.7.2"):
# it starts the OLD image on fresh volumes, sets ARTEX up and signs in, stops it, starts the NEW image on the same volumes, and checks that it
# becomes ready, that the same password still signs in, that the setup did not run again, and that the database was not recreated. It prints how
# many seconds each start took until /api/health answered.
#
#   scripts/artex-upgrade-check.sh OLD_IMAGE NEW_IMAGE     for example spk-artex:0.7.1 spk-artex:0.7.2 (both must already exist locally)
#   scripts/artex-upgrade-check.sh --clean                 remove what an earlier run left, and stop
#   scripts/artex-upgrade-check.sh --help
#
# Needs: a Docker daemon with the gVisor runtime (runsc) registered. It follows the current Docker context, so point it at the Lima VM on a Mac.
# It creates only objects named dsh-artex-upgrade* (one container, one network, two volumes), uses a throwaway password, runs the container the way the
# runner runs a sandbox (gVisor, read-only root, no capabilities, internal network) and removes everything it made when it ends. It never touches
# the stack's own containers, volumes or networks, and it pulls and builds nothing. Exit 0 only when every check passed.
set -eu

NAME=dsh-artex-upgrade
NET=dsh-artex-upgrade-net
VOLS="dsh-artex-upgrade-data dsh-artex-upgrade-ws"
PW='Upgrade-Check-Pw-1234!'

usage() { sed -n '2,13p' "$0" | sed 's/^# \{0,1\}//'; }
cleanup() {
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  for v in $VOLS; do docker volume rm "$v" >/dev/null 2>&1 || true; done
  docker network rm "$NET" >/dev/null 2>&1 || true
}

case "${1:-}" in
  -h|--help) usage; exit 0 ;;
  --clean) command -v docker >/dev/null 2>&1 || { echo "docker is not installed or not on PATH" >&2; exit 2; }; cleanup; echo "removed $NAME, its volumes and its network"; exit 0 ;;
  '') usage >&2; exit 2 ;;
esac
[ "$#" -eq 2 ] || { usage >&2; exit 2; }
OLD=$1 NEW=$2
command -v docker >/dev/null 2>&1 || { echo "docker is not installed or not on PATH" >&2; exit 2; }
docker info >/dev/null 2>&1 || { echo "cannot reach a Docker daemon (is the right context selected?)" >&2; exit 2; }
docker info --format '{{json .Runtimes}}' | grep -q runsc || { echo "refusing: this daemon has no runsc (gVisor) runtime, so it would not test the isolation a sandbox gets" >&2; exit 2; }
for i in "$OLD" "$NEW"; do docker image inspect "$i" >/dev/null 2>&1 || { echo "no image $i here (this script pulls and builds nothing)" >&2; exit 2; }; done
if docker inspect "$NAME" >/dev/null 2>&1; then echo "refusing: $NAME already exists (run with --clean first)" >&2; exit 2; fi

fail=0
ok() { echo "ok:   $1"; }
bad() { echo "FAIL: $1" >&2; fail=1; }
x() { docker exec "$NAME" "$@"; }
trap cleanup EXIT

docker network create --internal "$NET" >/dev/null
start() { # $1 = image
  docker run -d --name "$NAME" --network "$NET" --runtime runsc --read-only --cap-drop ALL --security-opt no-new-privileges \
    --memory 1g --memory-swap 1g --cpus 1 --pids-limit 256 --tmpfs /tmp:rw,exec,nosuid,nodev,size=256m,uid=10001,gid=10001 \
    -v dsh-artex-upgrade-data:/data/artex -v dsh-artex-upgrade-ws:/app/data "$1" >/dev/null
}
ready() { # prints the seconds it took; non-zero when it never answered
  t0=$(date +%s); i=0
  until x curl -fsS -o /dev/null http://127.0.0.1:8787/api/health 2>/dev/null; do
    i=$((i + 1)); [ $i -le 120 ] || return 1
    [ "$(docker inspect -f '{{.State.Running}}' "$NAME")" = true ] || return 1
    sleep 1
  done
  echo $(( $(date +%s) - t0 ))
}
post() { x curl -s -X POST -H 'content-type: application/json' -d "$2" "http://127.0.0.1:8787$1"; }

start "$OLD"
if secs=$(ready); then ok "old image ($OLD) ready after about ${secs}s"; else bad "old image did not become ready"; docker logs "$NAME" 2>&1 | tail -15 >&2; exit 1; fi
tok=$(docker logs "$NAME" 2>&1 | grep -ao 'Setup token for the /setup page: [0-9a-f]*' | tail -1 | awk '{print $NF}')
jwt=$(post /api/auth/init "{\"password\":\"$PW\",\"setup_token\":\"$tok\"}" | sed -n 's/.*"token":"\([^"]*\)".*/\1/p')
[ -n "$jwt" ] && ok "old image: first-run setup done" || { bad "old image: setup failed"; exit 1; }
docker stop "$NAME" >/dev/null && docker rm "$NAME" >/dev/null

start "$NEW"
if secs=$(ready); then ok "new image ($NEW) ready after about ${secs}s on the old image's volumes"; else bad "new image did not become ready on the old volumes"; docker logs "$NAME" 2>&1 | tail -25 >&2; exit 1; fi
[ "$(x curl -s http://127.0.0.1:8787/api/auth/status)" = '{"initialized":true}' ] && ok "the setup survived: the account is still initialised" || bad "the new image sees an uninitialised database"
code=$(x curl -s -o /dev/null -w '%{http_code}' -X POST -H 'content-type: application/json' -d "{\"username\":\"ARTEX\",\"password\":\"$PW\"}" http://127.0.0.1:8787/api/auth/login)
[ "$code" = 200 ] && ok "the old password signs in on the new image (keys and database migrated)" || bad "sign-in on the new image failed (HTTP $code)"
tok2=$(docker logs "$NAME" 2>&1 | grep -ac 'Setup token for the /setup page' || true)
[ "$tok2" = 0 ] && ok "no new setup token was printed" || bad "the new image asked for a first-run setup again"
[ "$(docker logs "$NAME" 2>&1 | grep -ac 'creating the database')" = 0 ] && ok "the database was not created again" || bad "the database was created again"
jwt2=$(x curl -s -X POST -H 'content-type: application/json' -d "{\"username\":\"ARTEX\",\"password\":\"$PW\"}" http://127.0.0.1:8787/api/auth/login | sed -n 's/.*"token":"\([^"]*\)".*/\1/p')
[ "$(x curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $jwt2" http://127.0.0.1:8787/api/tasks)" = 200 ] && ok "the API answers with the new session token" || bad "the API refused the new session token"
docker logs "$NAME" 2>&1 | grep -aq "$PW" && bad "the password appears in the log" || ok "the password is not in the log"

[ "$fail" -eq 0 ] && echo "all checks passed" || { echo "some checks failed" >&2; exit 1; }
