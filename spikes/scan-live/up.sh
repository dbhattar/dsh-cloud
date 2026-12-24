#!/bin/sh
# Bring up (or --down remove) the shared part of the live scan check on the Lima VM: the internal network spk-live-net, a throwaway llm-proxy
# (spk-live-llm, with the scan budgets below) and the demo target (spk-live-target). Only spk-live-* objects. Needs UPSTREAM_API_KEY and SCAN_MODEL in the
# environment (never printed), the image spk-live-llm:latest and the node:24-slim image.
#   DOCKER_CONTEXT=lima-dsh-linux UPSTREAM_API_KEY=... SCAN_MODEL=... sh spikes/scan-live/up.sh [--job-budget N] [--quick-budget N] [--deep-budget N]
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
DEEP=6000000
while [ $# -gt 0 ]; do
  case "$1" in
    --job-budget) BUDGET=$2; shift 2 ;;
    --quick-budget) QUICK=$2; shift 2 ;;
    --deep-budget) DEEP=$2; shift 2 ;;
    *) echo "unknown option $1" >&2; exit 2 ;;
  esac
done
: "${UPSTREAM_API_KEY:?set UPSTREAM_API_KEY}" "${SCAN_MODEL:?set SCAN_MODEL}"
docker network inspect spk-live-net >/dev/null 2>&1 || docker network create --internal spk-live-net >/dev/null
docker rm -f spk-live-llm spk-live-target spk-live-tls >/dev/null 2>&1 || true
docker volume rm -f spk-live-caddy >/dev/null 2>&1 || true
docker volume create spk-live-llm-run >/dev/null
docker run -d --name spk-live-target --network spk-live-net -v "$HERE/spikes/artex-scan/target.js:/t.js:ro" node:24-slim sh -c "sed 's/8080/80/' /t.js > /tmp/t.js && node /tmp/t.js" >/dev/null
# TLS in front of the target, with an internal CA: the task goal always names https://HOST, and a plain-HTTP target is refused on port 443
docker run -d --name spk-live-tls --network spk-live-net --network-alias demo.spk-live.test -v "$HERE/spikes/scan-live/Caddyfile:/etc/caddy/Caddyfile:ro" -v spk-live-caddy:/data caddy:2.11.9 >/dev/null
# the proxy needs the internet (the upstream) and the internal network (the instances)
docker run -d --name spk-live-llm -e UPSTREAM_API_KEY -e ADMIN_SECRET=spk-live-admin-secret-0123456789 -e ALLOWED_MODELS="$SCAN_MODEL" \
  -e SCAN_JOB_TOKEN_BUDGET="$BUDGET" -e SCAN_JOB_TOKEN_BUDGET_QUICK="$QUICK" -e SCAN_JOB_TOKEN_BUDGET_DEEP="$DEEP" -e SCAN_DAILY_TOKEN_QUOTA=0 -e GLOBAL_DAILY_TOKEN_BUDGET=0 -e DAILY_TOKEN_QUOTA=1000 -e MONTHLY_TOKEN_QUOTA=0 \
  -v spk-live-llm-run:/run/llm-admin spk-live-llm:latest >/dev/null
docker network connect spk-live-net spk-live-llm
echo "up"
