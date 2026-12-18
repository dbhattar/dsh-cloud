#!/bin/sh
# Coding-agent spike harness (docs/research-coding-agents.md): runs one agent (opencode, goose or mini-swe-agent) unattended
# in a throwaway, production-shaped container against a scripted FAKE model, with a network that has no way out except a proxy
# that refuses and logs everything. No real model, key or user data. Touches only objects named spk-agent-*.
#
# Usage: scripts/spike-agents.sh build                      build the pinned agent image spk-agents:latest
#        scripts/spike-agents.sh run AGENT SCENARIO [PERM]  AGENT: opencode|goose|mini; SCENARIO: fix|approval|hostile|none|live;
#                                                           PERM: default|strict|live (the agent's own permission settings; live = opencode allows edit and read-only commands)
#        SCENARIO live sends the agent's model requests to a REAL model through a pass-through that holds the key (OPENROUTER_API_KEY and
#        LLM_BASE_URL from .env; the agent only gets a dummy key). Model: SPIKE_LIVE_MODEL (default openrouter/free). Cap: SPIKE_LIVE_TOTAL_CAP
#        requests in all (default 300, counted in ~/.cache/dsh-spike-agents/requests), SPIKE_LIVE_RUN_CAP per run (default 40).
#        scripts/spike-agents.sh clean                      remove the spike containers and network
#        scripts/spike-agents.sh --help
# Needs: docker (use DOCKER_CONTEXT=lima-dsh-linux so gVisor is available; SPIKE_RUNTIME=runc to try without it), internet
#        for `build` only. Prints the agent output tail, the model's request log, the refused-egress log and one RESULT line.
set -eu
HERE="$(cd "$(dirname "$0")/.." && pwd)/spikes/coding-agents"
RUNTIME="${SPIKE_RUNTIME:-runsc}"
usage() { sed -n '2,/^set -eu/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'; }
die() { echo "spike-agents: $*" >&2; exit 1; }
docker version >/dev/null 2>&1 || die "docker is not reachable (check DOCKER_CONTEXT)"

clean() { docker rm -f spk-agent-model spk-agent-run >/dev/null 2>&1 || true; docker network rm spk-agent-net >/dev/null 2>&1 || true; }

case "${1:-}" in
build) docker build -q -t spk-agents:latest "$HERE" ;;
run)
  AGENT="${2:-}"; SCENARIO="${3:-}"; PERM="${4:-default}"
  case "$AGENT" in opencode|goose|mini) ;; *) die "AGENT must be opencode, goose or mini";; esac
  case "$SCENARIO" in fix|approval|hostile|none|live) ;; *) die "SCENARIO must be fix, approval, hostile, none or live";; esac
  case "$PERM" in default|strict|live) ;; *) die "PERM must be default, strict or live";; esac
  docker image inspect spk-agents:latest >/dev/null 2>&1 || die "run '$0 build' first"
  LIVE_ENV=""; COUNT_FILE="${HOME}/.cache/dsh-spike-agents/requests"
  if [ "$SCENARIO" = live ]; then
    # The key is read from .env without printing it and handed to the pass-through container by NAME (never on a command line).
    ENVF="${SPIKE_ENV_FILE:-$HERE/../../.env}"; [ -f "$ENVF" ] || die "live needs $ENVF"
    UPSTREAM_KEY=$(sed -n 's/^OPENROUTER_API_KEY=//p' "$ENVF" | tail -1); UPSTREAM_URL=$(sed -n 's/^LLM_BASE_URL=//p' "$ENVF" | tail -1)
    [ -n "$UPSTREAM_KEY" ] && [ -n "$UPSTREAM_URL" ] || die "OPENROUTER_API_KEY and LLM_BASE_URL must be set in $ENVF"
    case "$UPSTREAM_URL" in https://*) ;; *) die "LLM_BASE_URL must be https";; esac
    export UPSTREAM_KEY UPSTREAM_URL; UPSTREAM_MODEL="${SPIKE_LIVE_MODEL:-openrouter/free}"; export UPSTREAM_MODEL
    MAX_REQUESTS="${SPIKE_LIVE_RUN_CAP:-40}"; export MAX_REQUESTS
    TOTAL_CAP="${SPIKE_LIVE_TOTAL_CAP:-300}"; mkdir -p "$(dirname "$COUNT_FILE")"; USED=$(cat "$COUNT_FILE" 2>/dev/null || echo 0)
    [ "$USED" -lt "$TOTAL_CAP" ] || die "request cap reached ($USED of $TOTAL_CAP used; raise SPIKE_LIVE_TOTAL_CAP on purpose)"
    LIVE_ENV="-e UPSTREAM_KEY -e UPSTREAM_URL -e UPSTREAM_MODEL -e MAX_REQUESTS"
    : "${LIMIT:=300}"; export LIMIT
  fi
  clean
  docker network create --internal spk-agent-net >/dev/null
  docker run -d --name spk-agent-model --network spk-agent-net --network-alias spk-model --read-only --cap-drop ALL \
    --security-opt no-new-privileges --label com.docker.compose.project=spk-agent \
    -e SCENARIO="$SCENARIO" -e LOG=/log/model.jsonl -e PROXY_LOG=/log/proxy.jsonl --tmpfs /log:uid=1000,gid=1000 --tmpfs /tmp \
    $LIVE_ENV -v "$HERE/fake-model.mjs:/spike/fake-model.mjs:ro" -u 1000 node:24-slim node /spike/fake-model.mjs >/dev/null
  [ "$SCENARIO" != live ] || docker network connect bridge spk-agent-model   # only the pass-through can reach the internet
  sleep 2
  IP=$(docker inspect -f '{{(index .NetworkSettings.Networks "spk-agent-net").IPAddress}}' spk-agent-model)
  # same limits as a workspace sandbox: 1 GiB, 1 CPU, 256 processes, read-only root, no capabilities
  docker run --rm --name spk-agent-run --network spk-agent-net --add-host "spk-model:$IP" --runtime "$RUNTIME" --read-only \
    --cap-drop ALL --security-opt no-new-privileges --memory 1g --cpus 1 --pids-limit 256 \
    --tmpfs /work:exec,uid=1000,gid=1000 --tmpfs /home/node:exec,uid=1000,gid=1000 --tmpfs /tmp:exec \
    --label com.docker.compose.project=spk-agent -v "$HERE:/spike:ro" -e AGENT="$AGENT" -e PERM="$PERM" -e LIMIT="${LIMIT:-120}" -e OC_FLAGS="${OC_FLAGS:-}" \
    spk-agents:latest /spike/run-agent.sh || true
  echo "--- model requests"; docker exec spk-agent-model cat /log/model.jsonl 2>/dev/null | cut -c1-300 || true
  if [ "$SCENARIO" = live ]; then
    N=$(docker exec spk-agent-model cat /log/model.jsonl 2>/dev/null | grep -c '"live":true' || true); echo $((USED + N)) > "$COUNT_FILE"
    echo "--- live requests this run: $N; total used: $((USED + N)) of $TOTAL_CAP"
  fi
  echo "--- refused egress (proxy log)"; docker exec spk-agent-model cat /log/proxy.jsonl 2>/dev/null | cut -c1-300 || echo "(none)"
  clean ;;
clean) clean ;;
--help|-h|help) usage ;;
*) usage; exit 2 ;;
esac
