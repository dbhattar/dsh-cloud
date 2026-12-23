#!/bin/sh
# usage: try.sh "CAP1 CAP2 ..."  -> runs the spike image as root with only those caps, reports readiness + isolation mode
export DOCKER_CONTEXT=lima-dsh-linux
N=spk-root; NET=spk-root-net
docker rm -f $N >/dev/null 2>&1; docker volume rm spk-root-data spk-root-ws >/dev/null 2>&1; docker network rm $NET >/dev/null 2>&1
docker network create --internal $NET >/dev/null
capargs=""; for c in $1; do capargs="$capargs --cap-add $c"; done
docker create --name $N --network $NET --runtime runsc --user 0:0 --read-only --cap-drop ALL $capargs --security-opt no-new-privileges \
  --memory 1g --memory-swap 1g --cpus 1 --pids-limit 256 --tmpfs /tmp:rw,exec,nosuid,nodev,size=256m \
  -e ARTEX_ALLOW_UNISOLATED= -v spk-root-data:/data/artex -v spk-root-ws:/app/data --entrypoint /root-entry.sh spk-artex-root:0.7.2 >/dev/null
docker start $N >/dev/null
i=0; until docker exec $N curl -fsS -o /dev/null http://127.0.0.1:8787/api/auth/status 2>/dev/null; do i=$((i+1)); [ $i -le 40 ] || break; [ "$(docker inspect -f '{{.State.Running}}' $N)" = true ] || break; sleep 1; done
if docker exec $N curl -fsS -o /dev/null http://127.0.0.1:8787/api/auth/status 2>/dev/null; then echo "READY after ~${i}s"; else echo "NOT READY"; docker logs $N 2>&1 | grep -a -v "^$" | tail -12 | cut -c1-260; fi
