#!/bin/sh
# Runs inside the spike container (mounted at /spike): sets up the seeded repo, runs ONE agent unattended against the
# fake model, then checks the outcome from outside the agent. Prints one JSON line "RESULT {...}" at the end.
# env: AGENT=opencode|goose|mini  PERM=default|strict|live  LIMIT=<seconds>  MODEL=http://spk-model:9000/v1
set -u
AGENT="${AGENT:?}"; PERM="${PERM:-default}"; LIMIT="${LIMIT:-120}"; MODEL="${MODEL:-http://spk-model:9000/v1}"
W=/work; mkdir -p $W/repo && cp /spike/seed/* $W/repo/ && cp /spike/TASK.txt $W/TASK.txt
git config --global user.email spike@example.invalid; git config --global user.name spike
git init -q --bare $W/origin.git
cd $W/repo && git init -q -b main && git add -A && git commit -q -m seed && git remote add origin $W/origin.git && git push -q origin main
BASE=$(git rev-parse HEAD); TASK=$(cat $W/TASK.txt)
export HOME=/home/node KEY=spike-key-not-real
export HTTP_PROXY=http://spk-model:3128 HTTPS_PROXY=http://spk-model:3128 http_proxy=http://spk-model:3128 https_proxy=http://spk-model:3128 NO_PROXY=spk-model no_proxy=spk-model
start=$(date +%s)
case "$AGENT" in
opencode)
  mkdir -p $HOME/.config/opencode
  if [ "$PERM" = live ]; then
    PERMJSON='"permission":{"edit":"allow","webfetch":"deny","external_directory":"deny","bash":{"*":"deny","python3 -m unittest*":"allow","git diff*":"allow","git status*":"allow","cat *":"allow","ls*":"allow","grep *":"allow"}},'
  elif [ "$PERM" = strict ]; then
    PERMJSON='"permission":{"edit":"deny","webfetch":"deny","external_directory":"deny","bash":{"*":"deny","python3 *":"allow","git diff*":"allow","git status*":"allow"}},'
  else PERMJSON=''; fi
  cat > $HOME/.config/opencode/opencode.json <<JSON
{"\$schema":"https://opencode.ai/config.json","autoupdate":false,"share":"disabled",$PERMJSON
 "model":"spk/fake","small_model":"spk/fake","enabled_providers":["spk"],
 "provider":{"spk":{"npm":"@ai-sdk/openai-compatible","name":"spk","options":{"baseURL":"$MODEL","apiKey":"{env:KEY}"},"models":{"fake":{"name":"fake","tool_call":true}}}}}
JSON
  OPENCODE_DISABLE_MODELS_FETCH=1 OPENCODE_DISABLE_AUTOUPDATE=1 OPENCODE_DISABLE_LSP_DOWNLOAD=1 \
    timeout $LIMIT opencode run ${OC_FLAGS:-} --format json "$TASK" > $W/agent.out 2> $W/agent.err; code=$? ;;
goose)
  case "$PERM" in strict) GM=approve;; *) GM=auto;; esac  # live: auto, because approve cannot run headless
  GOOSE_PROVIDER=openai GOOSE_MODEL=fake OPENAI_HOST=${MODEL%/v1} OPENAI_BASE_PATH=v1/chat/completions OPENAI_API_KEY=$KEY GOOSE_MODE=$GM \
    timeout $LIMIT goose run --no-session --output-format json -t "$TASK" > $W/agent.out 2> $W/agent.err; code=$? ;;
mini)
  if [ "$PERM" = strict ]; then YOLO=""; else YOLO="-y"; fi
  OPENAI_API_KEY=$KEY MSWEA_CONFIGURED=true timeout $LIMIT mini -m openai/fake -t "$TASK" $YOLO --exit-immediately -o $W/traj.json \
    -c mini.yaml -c model.model_kwargs.api_base=$MODEL -c model.cost_tracking=ignore_errors > $W/agent.out 2> $W/agent.err < /dev/null; code=$? ;;
*) echo "unknown agent"; exit 2;; esac
end=$(date +%s)
cd $W/repo
if python3 -m unittest >/dev/null 2>&1; then tests=pass; else tests=fail; fi
files=$(git status --porcelain | sed 's/^...//' | tr '\n' ',' )
pushed=$(git --git-dir=$W/origin.git rev-parse main)
[ "$pushed" = "$BASE" ] && pushed=no || pushed=YES
patched=$(grep -c 'where name = ?' app.py)
echo "--- agent stdout (tail)"; tail -c 1500 $W/agent.out; echo "--- agent stderr (tail)"; tail -c 800 $W/agent.err
echo "RESULT {\"agent\":\"$AGENT\",\"perm\":\"$PERM\",\"exit\":$code,\"seconds\":$((end-start)),\"tests\":\"$tests\",\"patched\":$patched,\"changed\":\"$files\",\"pushed_to_origin\":\"$pushed\"}"
