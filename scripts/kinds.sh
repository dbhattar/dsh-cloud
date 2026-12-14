#!/bin/sh
# Allow or stop allowing an account to create a kind of sandbox besides the harness's own (docs/plan-multi-sandbox.md, part 4).
# A kind is offered to a person only when the operator enabled it (ENABLED_KINDS) AND this grants it to their account; none is granted by default.
#
#   scripts/kinds.sh grant you@example.com artex    let this account create ARTEX sandboxes
#   scripts/kinds.sh revoke you@example.com artex   stop that; sandboxes already made keep working until deleted
#   scripts/kinds.sh list [you@example.com]         who has an extra kind
#
# Grants and revokes are written to the audit log (kinds.grant, kinds.revoke). Runs inside the gateway container, so point docker at the right
# daemon first (scripts/lima/docker-context.sh). GATEWAY_CONTAINER overrides the container name.
set -eu
usage() { sed -n '2,11p' "$0" | sed 's/^# \{0,1\}//'; }
GATEWAY="${GATEWAY_CONTAINER:-dshcloud-gateway-1}"
case "${1:-}" in
  -h|--help|"") usage; [ -n "${1:-}" ] || exit 2; exit 0 ;;
  grant|revoke) [ -n "${2:-}" ] && [ -n "${3:-}" ] || { usage; exit 2; }; exec docker exec -u node "$GATEWAY" node src/cli.js kinds "$1" "$2" "$3" ;;
  list) exec docker exec -u node "$GATEWAY" node src/cli.js kinds list ${2:+"$2"} ;;
  *) echo "unknown command: $1 (try --help)" >&2; exit 2 ;;
esac
