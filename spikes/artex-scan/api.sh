#!/bin/sh
# usage: api.sh METHOD PATH [JSON]  -- calls ARTEX inside the spike container with a fresh login (token never printed)
export DOCKER_CONTEXT=lima-dsh-linux
PW='Scan-Spike-Pw-1234!'
J=$(docker exec spk-scan-artex-c curl -s -X POST -H 'content-type: application/json' -d "{\"username\":\"ARTEX\",\"password\":\"$PW\"}" http://127.0.0.1:8787/api/auth/login | sed -n 's/.*"token":"\([^"]*\)".*/\1/p')
if [ -n "${3:-}" ]; then docker exec spk-scan-artex-c curl -s -X "$1" -H "authorization: Bearer $J" -H 'content-type: application/json' -d "$3" "http://127.0.0.1:8787$2"
else docker exec spk-scan-artex-c curl -s -X "$1" -H "authorization: Bearer $J" "http://127.0.0.1:8787$2"; fi
