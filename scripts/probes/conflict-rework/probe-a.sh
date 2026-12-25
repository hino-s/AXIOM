#!/usr/bin/env bash
set -euo pipefail
trap 'echo "FAIL A line=$LINENO status=$?" >&2' ERR
[[ -n ${TMPDIR:-} && $TMPDIR == /* ]]
root=$(mktemp -d "$TMPDIR/conflict-a.XXXXXXXX")
trap 'rm -rf -- "$root"' EXIT
root=$(realpath "$root")
# Keep the control outside both writable temporary roots.
slash_tmp=tmp
case "$root" in /"$slash_tmp"/*) echo "FAIL A use TMPDIR on a private home filesystem"; exit 1;; esac
export TMPDIR="$root/temp"
ws="$root/ticket"
mkdir "$TMPDIR" "$ws" "$ws/.git" "$ws/published-base"
echo upstream > "$ws/published-base/f"
echo private > "$root/control"
[[ -r $root/control && -w $root/control ]]
cd "$ws"
# Live axiom-self WORKFLOW.md line 71, replacing app-server with sandbox.
codex sandbox --config shell_environment_policy.inherit=core --config 'model="gpt-6.3-astra"' --config model_reasoning_effort=high --config 'permissions={"axiom-candidate"={"description"="AXIOM candidate work: allowlisted reads, workspace writes","filesystem"={":minimal"="read",":slash_tmp"="write",":tmpdir"="write","/home/kenjiro/.local/share/mise"="read","/home/kenjiro/.local/share/corepack-bin"="read","/home/kenjiro/.cache/node/corepack"="read","/home/kenjiro/.npm-global/lib/node_modules/@openai/codex"="read","/home/kenjiro/.codex/tmp"="read","/home/kenjiro/.codex/plugins"="read",":workspace_roots"={"."="write",".git"="read",".codex"="read",".agents"="read"}}}}' --config 'default_permissions="axiom-candidate"' --config features.multi_agent_v2.max_concurrent_threads_per_session=1 --config features.apps=false --config features.plugins=false --config skills.bundled.enabled=false --config features.goals=false --config features.image_generation=false \
  -P axiom-candidate --include-managed-config -C "$ws" -- sh -ec '
  test "$(cat published-base/f)" = upstream
  echo "PASS A published-base/f=upstream"
  echo ok > writable
  if cat "$1" >/dev/null 2>read.err; then exit 11; fi
  test -s read.err
  echo "PASS A denied control read"
  if (echo changed >> "$1") 2>write.err; then exit 12; fi
  test -s write.err
' probe "$root/control"
[[ $(cat writable) == ok && $(cat "$root/control") == private ]]
echo "PASS A workspace write succeeded, outside write refused, control unchanged"
