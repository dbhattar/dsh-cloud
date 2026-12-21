#!/bin/sh
# Show or change which sites the sandboxes' web access may reach (EGRESS_ALLOW_HOSTS in the env file), and apply it to the running stack.
#
#   scripts/egress-scope.sh --show                              the setting in the env file and in the running egress proxy
#   scripts/egress-scope.sh --set staging.example.org,*.api.example.org
#                                                               only these hosts, plus the base list (git, pip, npm, Go, the
#                                                               vulnerability scanners), are reachable; everything else is refused
#   scripts/egress-scope.sh --clear                             back to any public host
#   add --no-apply to change the env file only
#   add --artex to work on the ARTEX sandboxes' own proxies instead (ARTEX_EGRESS_ALLOW_HOSTS): there, empty means NO scan target (the base list only),
#   not "any public host", so --clear takes every target away and --set names the targets ARTEX sandboxes may reach. PENTEST_TARGET_HOST (the
#   automatic scan's host, in the same env file) is always allowed on the ARTEX proxies as well, whatever this list says: --clear leaves that one.
#   Each ARTEX sandbox has a proxy of its own, made by the runner (docs/design-verified-domains.md): applying restarts the runner, which then replaces
#   them (about 15 seconds). The sandboxes themselves are not touched.
#
# Entries are example.com (that host only), *.example.com (any subdomain, not the apex: list both to allow both) or an IPv4 address.
# Only that one line of the env file (.env, or DSH_ENV_FILE) is touched. Applying recreates the egress proxy (with --artex: restarts the runner), so
# sandboxes lose web access for about 15 seconds while the runner attaches the new one. Needs Node (to check the entries with the proxy's own rules) and
# docker pointed at the right daemon (scripts/lima/docker-context.sh). Details: egress-proxy/README.md.
set -eu
cd "$(dirname "$0")/.."
usage() { sed -n '2,19p' "$0" | sed 's/^# \{0,1\}//'; }
ENV_FILE="${DSH_ENV_FILE:-.env}"
COMPOSE="docker compose --env-file $ENV_FILE -f infra/docker-compose.gateway.yml"
MODE=""; LIST=""; APPLY=yes; ARTEX=no
while [ $# -gt 0 ]; do
  case "$1" in
    -h|--help) usage; exit 0 ;;
    --show|--clear) MODE="$1"; shift ;;
    --set) [ $# -ge 2 ] || { echo "--set needs a list of hosts" >&2; exit 2; }; MODE="$1"; LIST="$2"; shift 2 ;;
    --no-apply) APPLY=no; shift ;;
    --artex) ARTEX=yes; shift ;;
    *) echo "unknown option: $1 (try --help)" >&2; exit 2 ;;
  esac
done
[ -n "$MODE" ] || { usage >&2; exit 2; }
[ -f "$ENV_FILE" ] || { echo "no env file at $ENV_FILE (run from the repository root, or set DSH_ENV_FILE)" >&2; exit 1; }

# Which setting and which proxy: the main one (any public host when empty) or the ARTEX one (nothing but the base list when empty).
if [ "$ARTEX" = yes ]; then VAR=ARTEX_EGRESS_ALLOW_HOSTS; SVC=sandbox-runner; LABEL='ARTEX egress proxies'; else VAR=EGRESS_ALLOW_HOSTS; SVC=egress-proxy; LABEL='egress proxy'; fi
current() { sed -n "s/^[[:space:]]*$VAR=//p" "$ENV_FILE" | tail -n 1 | sed "s/[[:space:]]\{1,\}#.*\$//; s/^[\"']//; s/[\"'][[:space:]]*\$//"; }
# The ARTEX proxy is given PENTEST_TARGET_HOST plus ARTEX_EGRESS_ALLOW_HOSTS (infra/docker-compose.gateway.yml), blanks dropped.
pentest_host() { sed -n 's/^[[:space:]]*PENTEST_TARGET_HOST=//p' "$ENV_FILE" | tail -n 1 | sed "s/[[:space:]]\{1,\}#.*\$//; s/^[\"']//; s/[\"'][[:space:]]*\$//"; }
squash() { tr ',' '\n' | sed 's/^[[:space:]]*//; s/[[:space:]]*$//' | grep -v '^$' | paste -sd, - || true; }
effective() { if [ "$ARTEX" = yes ]; then printf '%s,%s' "$(pentest_host)" "$(current)" | squash; else current; fi; }
describe() {
  if [ -n "$1" ]; then echo "scoped: $1 (plus the base list)"
  elif [ "$ARTEX" = yes ]; then echo "strict: no scan target, the base list only"
  else echo "open: any public host on the allowed ports"; fi
}

case "$MODE" in
  --show)
    echo "env file ($ENV_FILE): $(describe "$(effective)")"
    if [ "$ARTEX" = yes ] && [ -n "$(pentest_host)" ]; then echo "    (includes PENTEST_TARGET_HOST $(pentest_host), which the ARTEX proxy always allows)"; fi
    if [ "$ARTEX" = yes ]; then
      # One proxy per ARTEX sandbox, found by label; they should all hold the same list.
      ids="$(docker ps -q --filter label=dsh-cloud.egress-for 2>/dev/null || true)"
      if [ -z "$ids" ]; then
        echo "running $LABEL: none (the runner makes one for each ARTEX sandbox when it starts)"
      else
        values="$(for id in $ids; do printf '%s\n' "$(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$id" | sed -n 's/^EGRESS_ALLOW_HOSTS=//p' | squash)"; done | sort -u)"
        count="$(printf '%s\n' "$ids" | wc -l | tr -d ' ')"
        if [ "$(printf '%s\n' "$values" | wc -l | tr -d ' ')" -gt 1 ]; then
          echo "running $LABEL ($count): they do not all hold the same list (the runner is replacing them, or one is out of date)"
          running="mixed"
        else
          running="$values"
          echo "running $LABEL ($count): $(describe "$running")"
        fi
        [ "$running" = "$(effective)" ] || echo "note: they differ; run scripts/egress-scope.sh --artex --set or --clear to apply the env file's value"
      fi
      exit 0
    fi
    id="$($COMPOSE ps -q "$SVC" 2>/dev/null || true)"
    if [ -n "$id" ]; then
      running="$(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$id" | sed -n 's/^EGRESS_ALLOW_HOSTS=//p' | squash)"
      echo "running $LABEL: $(describe "$running")"
      [ "$running" = "$(effective)" ] || echo "note: they differ; run scripts/egress-scope.sh --set or --clear to apply the env file's value"
    else
      echo "running $LABEL: not running"
    fi
    exit 0
    ;;
  --set)
    # The proxy's own parser decides what is allowed, so a list accepted here is a list the proxy will start with.
    node -e "import('./egress-proxy/src/scope.js').then((m) => { try { if (m.parseHostList(process.argv[1], process.argv[2]).length === 0) throw new Error('the list has no hosts: use --clear to remove the scope'); } catch (e) { console.error(e.message); process.exit(1); } })" "$LIST" "$VAR" || exit 1
    LIST="$(printf '%s' "$LIST" | tr -d '[:space:]')"
    NEW="$VAR=$LIST"
    ;;
  --clear) NEW="" ;;
esac

tmp="$(mktemp)"
trap 'rm -f "$tmp"' EXIT
grep -v "^[[:space:]]*$VAR=" "$ENV_FILE" > "$tmp" || true
[ -z "$NEW" ] || echo "$NEW" >> "$tmp"
cat "$tmp" > "$ENV_FILE" # not mv: the env file keeps its permissions
echo "env file ($ENV_FILE): $(describe "$(effective)")"
if [ "$APPLY" = yes ]; then
  $COMPOSE up -d --no-deps --force-recreate "$SVC"
  if [ "$ARTEX" = yes ]; then echo "applied: the runner was restarted; it replaces each ARTEX sandbox's egress proxy within about 15 seconds"; else echo "applied: the $LABEL was recreated; sandboxes have web access again within about 15 seconds"; fi
else
  echo "not applied (--no-apply): recreate the $LABEL to use it: $COMPOSE up -d --no-deps --force-recreate $SVC"
fi
