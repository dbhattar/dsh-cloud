#!/bin/sh
# Check a deployed dsh-cloud from OUTSIDE, over the internet, the way a visitor reaches it (docs/deploy-pipeline.md). CI runs it after every deploy;
# run it by hand after the first one too.
#
#   scripts/smoke.sh --domain cloud.example.com [--tries 12] [--pause 5]
#
# Checks, in order (each prints PASS or FAIL, and the exit code is 0 only if all pass):
#   1. https://DOMAIN/gw/healthz answers 200 with a certificate curl accepts (never -k: an invalid certificate is a failure). This one is retried
#      --tries times, --pause seconds apart, because a new certificate or a restarting proxy takes a moment.
#   2. http://DOMAIN/ redirects (301 or 308) to https://DOMAIN/...
#   3. https://DOMAIN/gw/login sends Strict-Transport-Security.
#   4. a WebSocket upgrade on /api/remote.mux with no session is answered 401: the whole chain (Caddy, gateway) is up and enforces sign-in; 000, 502
#      or 200 mean something is wrong.
# It sends no credentials and starts no workspace; whether a workspace starts under gVisor is checked on the server by scripts/vps/deploy.sh.
# Needs: curl.
set -eu

DOMAIN=""; TRIES=12; PAUSE=5
usage() { sed -n '2,/^set -eu/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'; }
bad() { printf 'smoke: %s\n' "$*" >&2; exit 2; }
while [ $# -gt 0 ]; do
  case "$1" in
    --domain) [ $# -ge 2 ] || bad "--domain needs a value"; DOMAIN="$2"; shift ;;
    --tries) [ $# -ge 2 ] || bad "--tries needs a number"; TRIES="$2"; shift ;;
    --pause) [ $# -ge 2 ] || bad "--pause needs a number"; PAUSE="$2"; shift ;;
    -h|--help) usage; exit 0 ;;
    *) bad "unknown option: $1 (try --help)" ;;
  esac
  shift
done
[ -n "$DOMAIN" ] || bad "--domain is required (try --help)"
[ "$(printf '%s' "$DOMAIN" | wc -l | tr -d ' ')" = 0 ] || bad "--domain must be one line"
printf '%s' "$DOMAIN" | grep -Eq '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$' || bad "--domain must be a lower-case host name such as cloud.example.com (no scheme, no path)"
case "$TRIES$PAUSE" in ''|*[!0-9]*) bad "--tries and --pause must be whole numbers" ;; esac
command -v curl >/dev/null 2>&1 || bad "curl is needed"

FAILED=0
pass() { printf 'PASS  %s\n' "$*"; }
fail() { printf 'FAIL  %s\n' "$*"; FAILED=1; }
code() { curl -sS -o /dev/null -w '%{http_code}' --max-time 10 "$@" 2>/dev/null || true; }

# 1. health over HTTPS with a valid certificate, with retries
n=0; got=""
while :; do
  got="$(code "https://$DOMAIN/gw/healthz")"
  [ "$got" = 200 ] && break
  n=$((n + 1)); [ "$n" -lt "$TRIES" ] || break
  sleep "$PAUSE"
done
if [ "$got" = 200 ]; then pass "https://$DOMAIN/gw/healthz answers 200 with a valid certificate"; else fail "https://$DOMAIN/gw/healthz answered '${got:-nothing}' after $n tries (000 means no connection or an invalid certificate)"; fi

# 2. HTTP redirects to HTTPS
red="$(curl -sS -o /dev/null -w '%{http_code}|%{redirect_url}' --max-time 10 "http://$DOMAIN/" 2>/dev/null || true)"
case "$red" in
  301\|https://"$DOMAIN"/*|308\|https://"$DOMAIN"/*) pass "http://$DOMAIN/ redirects to https" ;;
  *) fail "http://$DOMAIN/ did not redirect to https://$DOMAIN/ (got: ${red:-nothing})" ;;
esac

# 3. HSTS
if curl -sSI --max-time 10 "https://$DOMAIN/gw/login" 2>/dev/null | grep -qi '^strict-transport-security:'; then pass "https://$DOMAIN/gw/login sends Strict-Transport-Security"; else fail "https://$DOMAIN/gw/login sends no Strict-Transport-Security header"; fi

# 4. an unauthenticated WebSocket upgrade is refused by the gateway, not by a broken proxy
ws="$(code -H 'Connection: Upgrade' -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' "https://$DOMAIN/api/remote.mux")"
if [ "$ws" = 401 ]; then pass "a WebSocket upgrade without a session is refused with 401 (Caddy and the gateway are both answering)"; else fail "a WebSocket upgrade without a session answered '${ws:-nothing}', expected 401"; fi

[ "$FAILED" = 0 ] && { echo "smoke: all checks passed"; exit 0; }
echo "smoke: FAILED" >&2; exit 1
