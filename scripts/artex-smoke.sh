#!/bin/sh
# Smoke test of the ARTEX sandbox image (sandbox-artex/, docs/research-artex.md): builds it, runs it the way the sandbox runner runs a sandbox
# (gVisor, read-only root, no capabilities, no new privileges, internal network, named volumes), and checks that it starts with its own
# database, that the first-run setup and a sign-in work, that nothing is printed that should not be, and that its data survives a stop and a start.
#
#   scripts/artex-smoke.sh              build, run the checks, clean up
#   scripts/artex-smoke.sh --no-build   use the image already tagged $IMAGE
#   scripts/artex-smoke.sh --keep       leave the container, volumes and network for looking at (remove them with --clean)
#   scripts/artex-smoke.sh --clean      remove what an earlier run left, and stop
#   scripts/artex-smoke.sh --help
#
# Needs: a Docker daemon with the gVisor runtime (runsc) registered, and about 20 GB free for the first build (the base image is 8.8 GB; a
# failed pull or build on a full disk can leave the daemon at 100%, so check `docker system df` first). It follows the current Docker
# context, so point it at the Lima VM (scripts/lima/docker-context.sh) on a Mac. It creates only objects named dsh-artex-smoke*, uses a
# throwaway password, and never touches the stack's own containers, volumes or networks. The built image is left in place (it is large and
# slow to pull); remove it with `docker rmi $IMAGE`.
set -eu

IMAGE=${IMAGE:-dsh-artex-smoke:latest}
NAME=dsh-artex-smoke
NET=dsh-artex-smoke-net
VOLS="dsh-artex-smoke-data dsh-artex-smoke-ws"
PW='Smoke-Only-Pw-1234!'
HERE=$(cd "$(dirname "$0")/.." && pwd)

build=1 keep=0 clean=0
for a in "$@"; do
  case $a in
    --no-build) build=0 ;;
    --keep) keep=1 ;;
    --clean) clean=1 ;;
    -h|--help) sed -n '2,17p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown option: $a (try --help)" >&2; exit 2 ;;
  esac
done

command -v docker >/dev/null 2>&1 || { echo "docker is not installed or not on PATH" >&2; exit 2; }
docker info >/dev/null 2>&1 || { echo "cannot reach a Docker daemon (is the right context selected?)" >&2; exit 2; }

cleanup() {
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  for v in $VOLS; do docker volume rm "$v" >/dev/null 2>&1 || true; done
  docker network rm "$NET" >/dev/null 2>&1 || true
}
if [ "$clean" -eq 1 ]; then cleanup; echo "removed $NAME, its volumes and its network"; exit 0; fi

docker info --format '{{json .Runtimes}}' | grep -q runsc || { echo "refusing: this daemon has no runsc (gVisor) runtime, so it would not test the isolation a sandbox gets" >&2; exit 2; }
if docker inspect "$NAME" >/dev/null 2>&1; then echo "refusing: $NAME already exists (run with --clean first)" >&2; exit 2; fi

fail=0
ok() { echo "ok:   $1"; }
bad() { echo "FAIL: $1" >&2; fail=1; }
x() { docker exec "$NAME" "$@"; }
trap '[ "$keep" -eq 1 ] || cleanup' EXIT

if [ "$build" -eq 1 ]; then docker build -q -t "$IMAGE" "$HERE/sandbox-artex" >/dev/null; fi
docker image inspect "$IMAGE" >/dev/null 2>&1 || { echo "no image $IMAGE (run without --no-build)" >&2; exit 2; }

docker network create --internal "$NET" >/dev/null
start() {
  docker run -d --name "$NAME" --network "$NET" --runtime runsc --read-only --cap-drop ALL --security-opt no-new-privileges \
    --memory 1g --memory-swap 1g --cpus 1 --pids-limit 256 --tmpfs /tmp:rw,exec,nosuid,nodev,size=256m,uid=10001,gid=10001 \
    -v dsh-artex-smoke-data:/data/artex -v dsh-artex-smoke-ws:/app/data "$IMAGE" >/dev/null
}
ready() {
  i=0
  until x curl -fsS -o /dev/null http://127.0.0.1:8787/api/health 2>/dev/null; do
    i=$((i + 1)); [ $i -le 90 ] || return 1
    [ "$(docker inspect -f '{{.State.Running}}' "$NAME")" = true ] || return 1
    sleep 1
  done
}

start
if ready; then ok "starts and answers /api/health (one container: ARTEX and its database)"; else bad "did not become ready"; docker logs "$NAME" 2>&1 | tail -15 >&2; exit 1; fi

[ "$(x id -u)" = 10001 ] && ok "runs as the unprivileged user (uid 10001)" || bad "does not run as uid 10001"
x sh -c 'ls /proc/1/status >/dev/null && grep -q "^CapEff:.0000000000000000" /proc/1/status' && ok "no effective capabilities" || bad "effective capabilities are not empty"

[ "$(x curl -s http://127.0.0.1:8787/api/auth/status)" = '{"initialized":false}' ] && ok "first run is not set up yet" || bad "unexpected first-run status"
tok=$(docker logs "$NAME" 2>&1 | grep -ao 'Setup token for the /setup page: [0-9a-f]*' | tail -1 | awk '{print $NF}')
[ -n "$tok" ] && ok "prints a one-time setup token" || bad "no setup token in the log"
r=$(x curl -s -X POST -H 'content-type: application/json' -d "{\"password\":\"$PW\",\"setup_token\":\"$tok\"}" http://127.0.0.1:8787/api/auth/init)
jwt=$(printf '%s' "$r" | sed -n 's/.*"token":"\([^"]*\)".*/\1/p')
[ -n "$jwt" ] && ok "first-run setup returns a session token" || bad "setup did not return a token"
[ "$(x curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:8787/api/tasks)" = 401 ] && ok "the API refuses a caller without the token" || bad "the API answered without a token"
[ "$(x curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $jwt" http://127.0.0.1:8787/api/tasks)" = 200 ] && ok "the API answers with the token (database reachable)" || bad "the API did not answer with the token"
x curl -s -H "Authorization: Bearer $jwt" http://127.0.0.1:8787/api/health | grep -q '"mode":"degraded"' && ok "reports its own isolation as degraded (expected: the sandbox is the boundary, docs/research-artex.md)" || bad "isolation is not reported as degraded: the image's settings changed"
x curl -sI http://127.0.0.1:8787/ | grep -qi "frame-ancestors 'self'" && ok "can be framed by a page of the same origin" || bad "frame headers changed"
x curl -s -m 5 -o /dev/null https://example.com && bad "reached the internet from an internal network" || ok "has no route to the internet"
docker logs "$NAME" 2>&1 | grep -aq "$PW" && bad "the password appears in the log" || ok "the password is not in the log"
db_pw=$(x cat /data/artex/db-password)
docker logs "$NAME" 2>&1 | grep -aq "$db_pw" && bad "the database password appears in the log" || ok "the database password is not in the log"

docker stop "$NAME" >/dev/null
[ "$(docker inspect -f '{{.State.ExitCode}}' "$NAME")" = 0 ] && ok "stops cleanly (exit 0)" || bad "did not stop cleanly"
docker start "$NAME" >/dev/null
if ready; then ok "starts again from its volumes"; else bad "did not come back after a restart"; fail=1; fi
[ "$(x curl -s http://127.0.0.1:8787/api/auth/status)" = '{"initialized":true}' ] && ok "setup survived the restart (database on the volume)" || bad "setup did not survive the restart"
login_body="{\"username\":\"ARTEX\",\"password\":\"$PW\"}"
code=$(x curl -s -o /dev/null -w '%{http_code}' -X POST -H 'content-type: application/json' -d "$login_body" http://127.0.0.1:8787/api/auth/login)
[ "$code" = 200 ] && ok "signs in with the same password (keys survived)" || bad "sign-in after the restart failed (HTTP $code)"
[ "$(docker logs "$NAME" 2>&1 | grep -ac 'creating the database')" = 1 ] && ok "the database was created once, not again" || bad "the database was created again"

[ "$fail" -eq 0 ] && echo "all checks passed" || { echo "some checks failed" >&2; exit 1; }
