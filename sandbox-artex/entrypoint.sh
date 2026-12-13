#!/bin/sh
# Runs PostgreSQL and ARTEX in one container, so an ARTEX sandbox is still one container (docs/research-artex.md, option B).
# It is PID 1 of the sandbox: it starts the database, waits for it, starts ARTEX, and stops both when either one exits or when it
# is asked to stop. Nothing here needs root or any capability: it runs as the unprivileged `artex-exec` user (uid 10001).
#
# State (both live on the sandbox's volumes, which survive a restart):
#   $ARTEX_STATE_DIR (default /data/artex)   pg/ the database files, keys/ ARTEX's signing and secret keys, db-password
# The database listens on 127.0.0.1 only and its password is made once, at first start, from /dev/urandom. The password is
# never printed. (An agent running inside the sandbox can still read it: ARTEX's own isolation is off in this kind, see the doc.)
#
# Settings for tests only: PGBIN (directory of postgres, pg_ctl, initdb, pg_isready, psql, createdb), ARTEX_START (the program that runs ARTEX).
set -eu

STATE=${ARTEX_STATE_DIR:-/data/artex}
PGBIN=${PGBIN:-/usr/lib/postgresql/15/bin}
ARTEX_START=${ARTEX_START:-/app/start.sh}
PGDATA=$STATE/pg
PGPORT=${ARTEX_PG_PORT:-5432}
WAIT_SECONDS=${ARTEX_PG_WAIT_SECONDS:-60}

umask 077
mkdir -p "$STATE" "$STATE/keys"

if [ ! -s "$STATE/db-password" ]; then
  head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n' > "$STATE/db-password.tmp"
  mv "$STATE/db-password.tmp" "$STATE/db-password"
fi
PW=$(cat "$STATE/db-password")

if [ ! -f "$PGDATA/PG_VERSION" ]; then
  echo "[artex-sandbox] creating the database"
  printf '%s' "$PW" > "$STATE/.pwfile"
  "$PGBIN/initdb" -D "$PGDATA" -U artex --auth=scram-sha-256 --pwfile="$STATE/.pwfile" -E UTF8 >/dev/null
  rm -f "$STATE/.pwfile"
fi

pg_pid=0
artex_pid=0
stopping=0

stop_all() {
  # ARTEX first (it flushes into the database), then the database, which gets a fast shutdown.
  if [ "$artex_pid" -ne 0 ]; then kill -TERM "$artex_pid" 2>/dev/null || true; wait "$artex_pid" 2>/dev/null || true; fi
  # pg_ctl, not a signal: a background job of a non-interactive shell starts with SIGINT ignored, so `kill -INT` is not a safe way to ask for a
  # fast shutdown. If pg_ctl cannot do it, fall back to SIGTERM (a smart shutdown: it waits for clients, which here is only ARTEX, now stopped).
  if [ "$pg_pid" -ne 0 ]; then
    "$PGBIN/pg_ctl" -D "$PGDATA" stop -m fast -s >/dev/null 2>&1 || kill -TERM "$pg_pid" 2>/dev/null || true
    wait "$pg_pid" 2>/dev/null || true
  fi
  artex_pid=0
  pg_pid=0
}
on_signal() { stopping=1; }
trap on_signal INT TERM
trap 'stop_all' EXIT

"$PGBIN/postgres" -D "$PGDATA" -c listen_addresses=127.0.0.1 -c port="$PGPORT" -c unix_socket_directories=/tmp \
  -c shared_buffers=64MB -c max_connections=60 -c log_destination=stderr &
pg_pid=$!

i=0
until "$PGBIN/pg_isready" -q -h 127.0.0.1 -p "$PGPORT" -U artex; do
  [ "$stopping" -eq 0 ] || exit 0
  kill -0 "$pg_pid" 2>/dev/null || { echo "[artex-sandbox] the database stopped while starting" >&2; exit 1; }
  i=$((i + 1))
  [ "$i" -le "$WAIT_SECONDS" ] || { echo "[artex-sandbox] the database did not become ready in ${WAIT_SECONDS}s" >&2; exit 1; }
  sleep 1
done

if ! PGPASSWORD=$PW "$PGBIN/psql" -h 127.0.0.1 -p "$PGPORT" -U artex -d postgres -tAc "SELECT 1 FROM pg_database WHERE datname = 'artex'" | grep -q 1; then
  PGPASSWORD=$PW "$PGBIN/createdb" -h 127.0.0.1 -p "$PGPORT" -U artex artex
fi

ARTEX_PG_HOST=127.0.0.1 ARTEX_PG_PORT=$PGPORT ARTEX_PG_USER=artex ARTEX_PG_PASSWORD=$PW ARTEX_PG_DBNAME=artex ARTEX_PG_SSLMODE=disable \
  ARTEX_JWT_KEY_DIR="$STATE/keys" "$ARTEX_START" -addr :8787 -proxy :8788 &
artex_pid=$!

# Either one ending ends the container, so the gateway's watchdog sees a crash and restarts the sandbox cleanly.
while [ "$stopping" -eq 0 ]; do
  kill -0 "$pg_pid" 2>/dev/null || { echo "[artex-sandbox] the database exited" >&2; exit 1; }
  kill -0 "$artex_pid" 2>/dev/null || { echo "[artex-sandbox] ARTEX exited" >&2; exit 1; }
  sleep 1
done
echo "[artex-sandbox] stopping"
exit 0
