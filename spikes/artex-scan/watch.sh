#!/bin/sh
# logs one line per 30 s; pauses the task near the 2M cap; ends when the task is no longer running or after 40 minutes
cd "$(dirname "$0")"
start=$(date +%s)
while :; do
  now=$(date +%s); el=$((now-start))
  t=$(./api.sh GET /api/tasks/1)
  st=$(echo "$t" | sed -n 's/.*"status":"\([a-z_]*\)".*/\1/p' | head -1)
  tk=$(echo "$t" | sed -n 's/.*"tokens":{\([^}]*\)}.*/\1/p' | head -1)
  fd=$(echo "$t" | sed -n 's/.*"findings":{\([^}]*\)}.*/\1/p' | head -1)
  used=$(./usage.sh)
  echo "t=${el}s status=$st proxy_used=$used tokens{$tk} findings{$fd}"
  [ "${used:-0}" -ge 1900000 ] && { ./api.sh POST /api/tasks/1/control '{"action":"pause"}' >/dev/null; echo "PAUSED near cap"; break; }
  case "$st" in running|created|queued|planning) ;; *) echo "ENDED status=$st"; break ;; esac
  [ $el -ge 2400 ] && { echo "TIME LIMIT"; break; }
  sleep 30
done
