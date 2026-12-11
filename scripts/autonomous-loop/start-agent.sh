#!/usr/bin/env bash
set -euo pipefail
root=$(realpath -- "$1")
attempt=$2
[[ "$root" =~ ^/tmp/orchestrators-loop-lab-[A-Za-z0-9]+$ ]]
[[ "${DOCKER_HOST:-}" == "unix://$root/docker.sock" ]]
[[ "$attempt" == 1 || "$attempt" == 2 ]]
binary=$(find "$root/agent-tools" -type f -name codex -print -quit)
test -n "$binary"
mounts=()
seed=app.c
if [[ "${LOOP_TASK:-}" == boundary ]]; then seed=boundary-bug.c; fi
for file in WORKFLOW.md launch.exs lifecycle.sh; do
  mounts+=(--mount "type=bind,source=$root/harness/$file,target=/harness/$file,readonly")
done
mounts+=(--mount "type=bind,source=$root/harness/$seed,target=/harness/app.c,readonly")
model=loop-model-lab
if [[ "$attempt" == 2 && "${LOOP_RETRY_MODEL:-}" == loop-model-retry ]]; then model=loop-model-retry; fi
exec docker run -d --name "loop-agent-$attempt" --network "container:$model" \
  --cap-drop ALL --cap-add CHOWN --cap-add SETUID --cap-add SETGID --security-opt no-new-privileges \
  "${mounts[@]}" --mount "type=bind,source=$binary,target=/usr/local/bin/codex,readonly" \
  --mount "type=bind,source=$root/symphony,target=/symphony" \
  --mount "type=bind,source=$root/agent-home,target=/agent-home" \
  --mount "type=bind,source=$root/workspaces,target=/workspaces" \
  --mount "type=bind,source=$root/control,target=/control" \
  -e "LAB_ATTEMPT=$attempt" -e "LOOP_TASK=${LOOP_TASK:-}" -e MIX_HOME=/symphony/.mix --workdir /symphony \
  elixir:1.19-otp-28 mix run --no-compile --no-deps-check --no-start /harness/launch.exs
