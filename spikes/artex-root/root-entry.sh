#!/bin/sh
# SPIKE ONLY: ARTEX as root (agent processes drop to uid 10001), PostgreSQL as the postgres user.
set -eu
STATE=/data/artex; PGBIN=/usr/lib/postgresql/15/bin; PGDATA=$STATE/pg
umask 077
chown root:root "$STATE" && chmod 711 "$STATE"
mkdir -p "$STATE/keys"; chmod 700 "$STATE/keys"
chown root:root /app/data && chmod 755 /app/data
[ -s "$STATE/db-password" ] || { head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n' > "$STATE/db-password"; }
PW=$(cat "$STATE/db-password")
as_pg() { setpriv --reuid=postgres --regid=postgres --clear-groups "$@"; }
if [ ! -f "$PGDATA/PG_VERSION" ]; then
  mkdir -p "$PGDATA"; chown postgres:postgres "$PGDATA"
  printf '%s' "$PW" > /tmp/.pwfile; chown postgres:postgres /tmp/.pwfile
  as_pg "$PGBIN/initdb" -D "$PGDATA" -U artex --auth=scram-sha-256 --pwfile=/tmp/.pwfile -E UTF8 >/dev/null
  rm -f /tmp/.pwfile
fi
as_pg "$PGBIN/postgres" -D "$PGDATA" -c listen_addresses=127.0.0.1 -c port=5432 -c unix_socket_directories=/tmp -c shared_buffers=64MB -c max_connections=60 &
i=0; until "$PGBIN/pg_isready" -q -h 127.0.0.1 -p 5432 -U artex; do i=$((i+1)); [ $i -le 60 ] || exit 1; sleep 1; done
PGPASSWORD=$PW "$PGBIN/psql" -h 127.0.0.1 -U artex -d postgres -tAc "SELECT 1 FROM pg_database WHERE datname='artex'" | grep -q 1 || PGPASSWORD=$PW "$PGBIN/createdb" -h 127.0.0.1 -U artex artex
export ARTEX_PG_HOST=127.0.0.1 ARTEX_PG_PORT=5432 ARTEX_PG_USER=artex ARTEX_PG_PASSWORD=$PW ARTEX_PG_DBNAME=artex ARTEX_PG_SSLMODE=disable ARTEX_JWT_KEY_DIR="$STATE/keys"
exec /app/start.sh -addr :8787 -proxy :8788
