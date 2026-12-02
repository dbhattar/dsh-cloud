#!/bin/sh
# Publish the smallest possible web app with Tailscale, to check that a connection really arrives through it (docs/tailscale-test.md).
#
# Usage: scripts/tailscale-hello.sh up [--funnel] [--port N] [--force]
#                                       start the app on 127.0.0.1 and publish it: to your tailnet only (tailscale serve), or with
#                                       --funnel to the whole internet (tailscale funnel). Prints the address to open.
#        scripts/tailscale-hello.sh status    is the app running, and what does Tailscale publish
#        scripts/tailscale-hello.sh down      stop publishing, stop the app
#        scripts/tailscale-hello.sh --help
# Needs: the tailscale CLI (TAILSCALE_BIN to point at it), node, curl, and a connected node (tailscale status). For --funnel the tailnet
#        must have HTTPS certificates and the funnel attribute enabled (docs/tailscale-test.md). The app serves fixed text and listens
#        on 127.0.0.1 only. `up` refuses a node that already publishes something (--force replaces it); `down` resets the node's whole
#        serve and funnel configuration, but only if this script started the publishing (--force: regardless).
# Settings: TAILSCALE_HELLO_PORT (default 8088), TAILSCALE_HELLO_DIR (state: pid, mode, log; default $TMPDIR/dsh-tailscale-hello).
set -eu

TS="${TAILSCALE_BIN:-tailscale}"
PORT="${TAILSCALE_HELLO_PORT:-8088}"
STATE="${TAILSCALE_HELLO_DIR:-${TMPDIR:-/tmp}/dsh-tailscale-hello}"
HERE="$(cd "$(dirname "$0")" && pwd)"

usage() { sed -n '2,/^set -eu/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'; }
die() { echo "tailscale-hello: $*" >&2; exit 1; }
alive() { [ -f "$STATE/pid" ] && kill -0 "$(cat "$STATE/pid")" 2>/dev/null; }
healthy() { curl -fsS -m 2 "http://127.0.0.1:$PORT/healthz" 2>/dev/null | grep -qx 'tailscale-hello ok'; }
stop_server() { if alive; then kill "$(cat "$STATE/pid")" 2>/dev/null || true; fi; rm -f "$STATE/pid"; }

up() {
  mode=serve; force=0
  while [ $# -gt 0 ]; do
    case "$1" in
      --funnel) mode=funnel; shift ;;
      --force) force=1; shift ;;
      --port) [ $# -ge 2 ] || die "--port needs a number"; PORT="$2"; shift 2 ;;
      *) usage >&2; exit 2 ;;
    esac
  done
  case "$PORT" in ''|*[!0-9]*) die "the port must be a number" ;; esac
  command -v "$TS" >/dev/null 2>&1 || die "the tailscale CLI was not found (install Tailscale, or set TAILSCALE_BIN)"
  command -v node >/dev/null 2>&1 || die "node is needed to run the app"
  command -v curl >/dev/null 2>&1 || die "curl is needed to check the app"
  json=$("$TS" status --json 2>/dev/null || true)
  state=$(printf '%s\n' "$json" | grep -o '"BackendState": *"[^"]*"' | head -1 | sed 's/.*: *"//; s/"$//')
  [ "$state" = Running ] || die "tailscale is not connected (BackendState: ${state:-unknown}); sign in and connect first"
  host=$(printf '%s\n' "$json" | grep -o '"DNSName": *"[^"]*"' | head -1 | sed 's/.*: *"//; s/"$//; s/\.$//')
  [ -n "$host" ] || die "this node has no tailnet name; turn MagicDNS on in the Tailscale admin console"
  if [ "$force" != 1 ]; then
    cur=$("$TS" serve status 2>&1 || true)
    case "$cur" in *"No serve config"*) ;; *) die "this node already publishes something through Tailscale; not touching it (--force replaces it)" ;; esac
  fi
  mkdir -p "$STATE"; chmod 700 "$STATE"
  if ! alive; then
    PORT="$PORT" nohup node "$HERE/tailscale-hello-server.mjs" >"$STATE/log" 2>&1 &
    echo $! > "$STATE/pid"
  fi
  i=0
  until healthy; do
    i=$((i + 1))
    if [ "$i" -gt 20 ]; then stop_server; die "the app did not answer on 127.0.0.1:$PORT (is the port taken? see $STATE/log)"; fi
    sleep 0.25
  done
  if ! out=$("$TS" "$mode" --bg "$PORT" 2>&1); then
    stop_server
    printf '%s\n' "$out" >&2
    die "tailscale $mode failed (see above; for funnel, the message usually holds a link that enables it)"
  fi
  echo "$mode" > "$STATE/mode"
  echo "up: the app is on 127.0.0.1:$PORT and published with tailscale $mode"
  echo "address: https://$host/"
  if [ "$mode" = funnel ]; then
    echo "This is reachable from the whole internet. Check it from a device that is NOT on your tailnet (a phone on cellular with Tailscale off):"
    echo "  curl -sS -m 10 https://$host/"
  else
    echo "This is reachable from devices signed in to your tailnet only. Check it from another of them:"
    echo "  curl -sS -m 10 https://$host/"
  fi
  echo "Stop with: scripts/tailscale-hello.sh down"
}

status() {
  if alive && healthy; then echo "app: running on 127.0.0.1:$PORT (pid $(cat "$STATE/pid"), mode $(cat "$STATE/mode" 2>/dev/null || echo unknown))"; else echo "app: not running"; fi
  command -v "$TS" >/dev/null 2>&1 || die "the tailscale CLI was not found"
  echo "--- tailscale serve status"; "$TS" serve status 2>&1 || true
  echo "--- tailscale funnel status"; "$TS" funnel status 2>&1 || true
}

down() {
  force=0; [ "${1:-}" = "--force" ] && force=1
  if [ -f "$STATE/mode" ] || [ "$force" = 1 ]; then
    command -v "$TS" >/dev/null 2>&1 || die "the tailscale CLI was not found; nothing was reset"
    "$TS" funnel reset >/dev/null 2>&1 || true
    "$TS" serve reset >/dev/null 2>&1 || true
    echo "down: tailscale publishing reset"
  else
    echo "down: this script did not start any publishing; the node's Tailscale configuration was left alone (--force resets it)"
  fi
  stop_server
  rm -f "$STATE/mode"
  echo "down: app stopped"
}

case "${1:-}" in
  up) shift; up "$@" ;;
  status) status ;;
  down) shift; down "$@" ;;
  -h|--help|help|"") usage ;;
  *) usage >&2; exit 2 ;;
esac
