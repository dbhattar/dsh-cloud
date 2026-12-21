#!/bin/sh
# See, and take away, the domains accounts declared for their ARTEX sandbox (docs/design-verified-domains.md). People declare and verify
# their own domains in the web app; this is for support: who has which domain, and removing one that should not be there.
#
#   scripts/domains.sh list [you@example.com]          every domain and its status (pending, verified, failed), or one account's
#   scripts/domains.sh revoke you@example.com DOMAIN   remove a domain from an account, verified or not
#
# Removals are written to the audit log (domain.revoke). Runs inside the gateway container, so point docker at the right daemon first
# (scripts/lima/docker-context.sh). GATEWAY_CONTAINER overrides the container name.
set -eu
usage() { sed -n '2,10p' "$0" | sed 's/^# \{0,1\}//'; }
GATEWAY="${GATEWAY_CONTAINER:-dshcloud-gateway-1}"
case "${1:-}" in
  -h|--help|"") usage; [ -n "${1:-}" ] || exit 2; exit 0 ;;
  revoke) [ -n "${2:-}" ] && [ -n "${3:-}" ] || { usage; exit 2; }; exec docker exec -u node "$GATEWAY" node src/cli.js domains revoke "$2" "$3" ;;
  list) exec docker exec -u node "$GATEWAY" node src/cli.js domains list ${2:+"$2"} ;;
  *) echo "unknown command: $1 (try --help)" >&2; exit 2 ;;
esac
