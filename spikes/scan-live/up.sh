#!/bin/sh
# Bring up (or --down remove) the shared part of the live scan check on the Lima VM: the internal network spk-live-net, a throwaway llm-proxy
# (spk-live-llm, with the scan budgets below) and the demo target (spk-live-target). Only spk-live-* objects. Needs UPSTREAM_API_KEY and SCAN_MODEL in the
# environment (never printed), the image spk-live-llm:latest and the node:24-slim image.
#   DOCKER_CONTEXT=lima-dsh-linux UPSTREAM_API_KEY=... SCAN_MODEL=... sh spikes/scan-live/up.sh [--job-budget N] [--quick-budget N] [--deep-budget N] [--auth-target]
set -eu
HERE=$(cd "$(dirname "$0")/../.." && pwd)
case "${1:-}" in
  --down)
    for c in $(docker ps -aq --filter name=spk-live-); do docker rm -f "$c" >/dev/null; done
    for v in $(docker volume ls -q --filter name=spk-live-); do docker volume rm -f "$v" >/dev/null; done
    docker network rm spk-live-net >/dev/null 2>&1 || true
    echo "removed"; exit 0 ;;
  -h|--help) sed -n '2,7p' "$0"; exit 0 ;;
esac
BUDGET=1200000
QUICK=1050000
TARGET=spikes/artex-scan/target.js
CAPTURE=0
DEEP=6000000
while [ $# -gt 0 ]; do
  case "$1" in
    --job-budget) BUDGET=$2; shift 2 ;;
    --quick-budget) QUICK=$2; shift 2 ;;
    --deep-budget) DEEP=$2; shift 2 ;;
    --auth-target) TARGET=spikes/scan-live/target-auth.js; shift ;;
    --capture) CAPTURE=1; shift ;;
    *) echo "unknown option $1" >&2; exit 2 ;;
  esac
done
: "${SCAN_MODEL:?set SCAN_MODEL}"
# --capture: the proxy's upstream is a recording hop (capture-llm.mjs) that forwards to the real model and notes where a canary string appears
: "${UPSTREAM_API_KEY:?set UPSTREAM_API_KEY}"
docker network inspect spk-live-net >/dev/null 2>&1 || docker network create --internal spk-live-net >/dev/null
docker rm -f spk-live-llm spk-live-target spk-live-tls >/dev/null 2>&1 || true
docker volume rm -f spk-live-caddy >/dev/null 2>&1 || true
docker volume create spk-live-llm-run >/dev/null
docker run -d --name spk-live-target --network spk-live-net -v "$HERE/$TARGET:/t.js:ro" node:24-slim sh -c "sed 's/8080/80/' /t.js > /tmp/t.js && node /tmp/t.js" >/dev/null
# TLS in front of the target, with an internal CA: the task goal always names https://HOST, and a plain-HTTP target is refused on port 443
docker run -d --name spk-live-tls --network spk-live-net --network-alias demo.spk-live.test -v "$HERE/spikes/scan-live/Caddyfile:/etc/caddy/Caddyfile:ro" -v spk-live-caddy:/data caddy:2.11.9 >/dev/null
# the proxy needs the internet (the upstream) and the internal network (the instances)
if [ "$CAPTURE" = 1 ]; then
  docker rm -f spk-live-capture >/dev/null 2>&1 || true
  docker run -d --name spk-live-capture --network spk-live-net -e CANARY=spike-pass-not-real -e FORWARD=https://openrouter.ai/api/v1 -v "$HERE/spikes/scan-live/capture-llm.mjs:/c.mjs:ro" node:24-slim node /c.mjs >/dev/null
  docker network connect bridge spk-live-capture
  UPSTREAM_URL=http://spk-live-capture:9000/v1
else
  UPSTREAM_URL=https://openrouter.ai/api/v1
fi
docker run -d --name spk-live-llm -e UPSTREAM_API_KEY -e UPSTREAM_BASE_URL="$UPSTREAM_URL" -e ADMIN_SECRET=spk-live-admin-secret-0123456789 -e ALLOWED_MODELS="$SCAN_MODEL" \
  -e SCAN_JOB_TOKEN_BUDGET="$BUDGET" -e SCAN_JOB_TOKEN_BUDGET_QUICK="$QUICK" -e SCAN_JOB_TOKEN_BUDGET_DEEP="$DEEP" -e SCAN_DAILY_TOKEN_QUOTA=0 -e GLOBAL_DAILY_TOKEN_BUDGET=0 -e DAILY_TOKEN_QUOTA=1000 -e MONTHLY_TOKEN_QUOTA=0 \
  -v spk-live-llm-run:/run/llm-admin spk-live-llm:latest >/dev/null
docker network connect spk-live-net spk-live-llm
echo "up"
