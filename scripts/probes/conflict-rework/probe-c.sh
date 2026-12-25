#!/usr/bin/env bash
set -euo pipefail
trap 'echo "FAIL C line=$LINENO status=$?" >&2' ERR
[[ -n ${TMPDIR:-} && $TMPDIR == /* ]]
root=$(mktemp -d "$TMPDIR/conflict-c.XXXXXXXX")
trap 'rm -rf -- "$root"' EXIT
cd "$root"
for key in ${!GIT_@}; do unset "$key"; done
export LC_ALL=C GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 GIT_ALLOW_PROTOCOL=file
export GIT_AUTHOR_NAME=fixture GIT_AUTHOR_EMAIL=f@example.invalid
export GIT_COMMITTER_NAME=$GIT_AUTHOR_NAME GIT_COMMITTER_EMAIL=$GIT_AUTHOR_EMAIL
git init -q -b main source
cd source
echo old > f
git add f
git commit -qm initial
git switch -qc lab
echo candidate > f
git commit -qam candidate
old=$(git rev-parse HEAD)
git diff HEAD^ HEAD > ../stale.patch
git switch -q main
echo upstream > f
git commit -qam upstream
base=$(git rev-parse HEAD)
git clone -q --bare . ../remote.git
echo added >> f
git diff > ../new.patch
cd ..
git clone -q -b main remote.git fresh
cd fresh
if git apply --check --index ../stale.patch 2>err; then
  echo "FAIL C stale patch accepted"; exit 1
fi
grep -F 'f: patch does not apply' err
git diff --quiet HEAD
echo "PASS C stale patch refused on $base"
git apply --check --index ../new.patch
git apply --index ../new.patch
git commit -qm new
new=$(git rev-parse HEAD)
[[ $(git rev-parse HEAD^) == "$base" && $(git show HEAD:f) == $'upstream\nadded' ]]
echo "PASS C parent=$base content=upstream+added"
lease="--force-with-lease=refs/heads/lab:$old"
git push "$lease" origin HEAD:refs/heads/lab
[[ $(git --git-dir=../remote.git rev-parse lab) == "$new" ]]
echo "PASS C lab $old -> $new"
# A distinct fast-forward would succeed without the lease.
git commit --allow-empty -qm second
if git push "$lease" origin HEAD:refs/heads/lab >push.log 2>&1; then
  echo "FAIL C reused lease accepted"; exit 1
fi
grep -F '(stale info)' push.log
[[ $(git --git-dir=../remote.git rev-parse lab) == "$new" ]]
[[ $(git --git-dir=../remote.git rev-parse main) == "$base" ]]
echo "PASS C reused lease refused, lab=$new main=$base"
