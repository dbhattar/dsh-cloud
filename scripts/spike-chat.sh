#!/bin/sh
# Chat-delivery spike harness (docs/research-chat-delivery.md): a throwaway sandbox that looks like a production one
# (gVisor, read-only root, capabilities dropped, 1 GiB, names via --add-host) next to a fake model server, so a program
# outside the browser can be tried against the harness with no real model, key or user data.
#
# Usage: scripts/spike-chat.sh up                     create the network, volumes, fake model and sandbox (recreates containers)
#        scripts/spike-chat.sh prompt [--session ID] TEXT   send TEXT over ACP inside the sandbox; prints the updates
#                                                     (TEXT of the form "RUN: <command>" makes the fake model call the shell tool)
#        scripts/spike-chat.sh mux [--session ID] [--interactions none|answer] [--answer allowed-once|rejected] TEXT
#                                                     send TEXT through the web process's own API, as a second client of the
#                                                     session the browser uses (spikes/chat-delivery/mux-client.mjs, runs on the
#                                                     host with node 22+); "ASK: <command>" makes the fake model ask for approval
#        scripts/spike-chat.sh status                 containers and sessions on disk
#        scripts/spike-chat.sh down [--wipe]          remove the containers; --wipe also deletes the spk-data and spk-ws volumes
#        scripts/spike-chat.sh --help
# Needs: docker (the current context; use DOCKER_CONTEXT=lima-dsh-linux for gVisor), the sandbox image (SPIKE_IMAGE, default
#        dsh-sandbox:latest). Touches only objects named spk-*; never the compose project or user volumes. The web UI is
#        published on 127.0.0.1:3080 (SPIKE_PORT) for browser checks with spikes/chat-delivery/web-send.mjs.
set -eu

IMAGE="${SPIKE_IMAGE:-dsh-sandbox:latest}"
PORT="${SPIKE_PORT:-3080}"
RUNTIME="${SPIKE_RUNTIME:-runsc}"
HERE="$(cd "$(dirname "$0")/.." && pwd)/spikes/chat-delivery"
MODEL='["openrouter","openrouter/free"]'

usage() { sed -n '2,/^set -eu/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'; }
die() { echo "spike-chat: $*" >&2; exit 1; }
need_docker() { docker version >/dev/null 2>&1 || die "docker is not reachable (check DOCKER_CONTEXT)"; }

up() {
  need_docker
  docker image inspect "$IMAGE" >/dev/null 2>&1 || die "image $IMAGE not found (build it, or set SPIKE_IMAGE)"
  [ -f "$HERE/fake-llm.mjs" ] || die "missing $HERE/fake-llm.mjs"
  docker network inspect spk-net >/dev/null 2>&1 || docker network create spk-net >/dev/null
  docker volume create spk-data >/dev/null
  docker volume create spk-ws >/dev/null
  docker rm -f spk-web spk-llm >/dev/null 2>&1 || true
  # --label: the image carries the compose project label, and restore.sh and backup.sh treat a container with it as part of the stack
  # (a restore refused to run while these were up). Overriding the value keeps the spike out of that.
  docker run -d --name spk-llm --network spk-net --label com.docker.compose.project=dsh-spike --entrypoint node -v "$HERE/fake-llm.mjs:/fake-llm.mjs:ro" "$IMAGE" /fake-llm.mjs >/dev/null
  ip=$(docker inspect spk-llm -f '{{(index .NetworkSettings.Networks "spk-net").IPAddress}}')
  [ -n "$ip" ] || die "the fake model has no address"
  # Same shape as runner/src/spec.js: gVisor cannot use Docker's DNS, so the fake model's name comes from --add-host.
  docker run -d --name spk-web --network spk-net --label com.docker.compose.project=dsh-spike --add-host "spk-llm:$ip" --runtime "$RUNTIME" --cap-drop ALL --read-only \
    --security-opt no-new-privileges --tmpfs /tmp:rw,exec,nosuid,nodev,size=256m --memory 1g --pids-limit 256 --user dsh \
    -p "127.0.0.1:$PORT:3080" -v spk-data:/data/dsh -v spk-ws:/workspace -v "$HERE:/spike:ro" \
    -e DSH_PUBLIC_URL="https://localhost:$PORT/" -e DSH_TRUSTED_HOST=localhost -e LLM_PROXY_TOKEN=fake \
    -e LLM_BASE_URL=http://spk-llm:9000/v1 "$IMAGE" >/dev/null
  i=0
  until docker logs spk-web 2>&1 | grep -q 'dsh web: http'; do
    i=$((i + 1)); [ "$i" -le 45 ] || die "the sandbox did not start (docker logs spk-web)"
    sleep 2
  done
  echo "up: sandbox spk-web (web UI on http://localhost:$PORT, token in 'docker logs spk-web'), fake model spk-llm"
}

prompt() {
  need_docker
  session=""
  while [ $# -gt 0 ]; do
    case "$1" in
      --session) [ $# -ge 2 ] || die "--session needs an id"; session="$2"; shift 2 ;;
      --) shift; break ;;
      -*) die "unknown option $1" ;;
      *) break ;;
    esac
  done
  [ $# -ge 1 ] || die "give the text to send"
  docker inspect -f '{{.State.Running}}' spk-web 2>/dev/null | grep -q true || die "spk-web is not running (scripts/spike-chat.sh up)"
  # The patch file is the one the entrypoint wrote: the same model route and policy rows the web profile uses.
  docker exec -e PATCH=/tmp/dsh-cloud-patch.yml -e SESSION_ID="$session" -e TEXT="$*" -e MODEL_VALUE="$MODEL" \
    spk-web node /spike/acp-client.mjs
}

mux() {
  need_docker
  command -v node >/dev/null 2>&1 || die "node is needed on the host for the mux client"
  docker inspect -f '{{.State.Running}}' spk-web 2>/dev/null | grep -q true || die "spk-web is not running (scripts/spike-chat.sh up)"
  DOCKER_CONTEXT="${DOCKER_CONTEXT:-$(docker context show 2>/dev/null || echo default)}" BASE="${BASE:-http://localhost:$PORT}" \
    exec node "$HERE/mux-client.mjs" "$@"
}

status() {
  need_docker
  docker ps -a --filter name=spk- --format '{{.Names}}\t{{.Status}}'
  docker exec spk-web sh -c 'ls -t /data/dsh/sessions/*/ 2>/dev/null' || true
}

down() {
  need_docker
  docker rm -f spk-web spk-llm >/dev/null 2>&1 || true
  docker network rm spk-net >/dev/null 2>&1 || true
  if [ "${1:-}" = "--wipe" ]; then
    docker volume rm spk-data spk-ws >/dev/null 2>&1 || true
    echo "down: containers, network and the spk-data and spk-ws volumes removed"
  else
    echo "down: containers and network removed; volumes spk-data and spk-ws kept (--wipe deletes them)"
  fi
}

case "${1:-}" in
  up) up ;;
  prompt) shift; prompt "$@" ;;
  mux) shift; mux "$@" ;;
  status) status ;;
  down) shift; down "$@" ;;
  -h|--help|help|"") usage ;;
  *) usage >&2; exit 2 ;;
esac
