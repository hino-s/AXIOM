#!/usr/bin/env bash
# Builds the trusted dependency image used to verify AXIOM's own code (runner.links in a policy).
# Inputs are only the dependency manifests of a trusted checkout (never a candidate tree); the
# network is used here, at build time, and verification runs offline. Links that resolve to a
# workspace package directory (/deps/<workspace>) are relinked to /trial/<workspace>, so workspace
# packages resolve to the staged (verified) sources; every other dependency stays inside /deps.
# The build fails if any other link would point into /trial.
#   scripts/verification/build-deps-image.sh [TRUSTED_CHECKOUT]   -> prints the image reference
set -euo pipefail
ROOT="${1:-$(cd "$(dirname "$0")/../.." && pwd)}"
BASE="docker.io/library/node:24.22.1-bookworm@sha256:d862bb5d082c5ae0210ac07e8c0344cb8cf7bef6d78e9b8c50c179da923108ea"
PNPM="$(sed -n 's/.*"packageManager": *"pnpm@\([0-9.]*\)".*/\1/p' "$ROOT/package.json")"
[ -n "$PNPM" ] || { echo "packageManager pnpm version not found" >&2; exit 2; }
CTX="$(mktemp -d)"
trap 'rm -rf "$CTX"' EXIT
mkdir -p "$CTX/ctx"
cp "$ROOT/package.json" "$ROOT/pnpm-lock.yaml" "$ROOT/pnpm-workspace.yaml" "$CTX/ctx/"
WORKSPACES="$(awk '/^packages:/{on=1;next} /^[^ ]/{on=0} on && /^  - /{print $2}' "$ROOT/pnpm-workspace.yaml")"
for w in $WORKSPACES; do
  [[ "$w" =~ ^[a-z0-9][a-z0-9-]*$ ]] || { echo "unsupported workspace entry: $w" >&2; exit 2; }
  mkdir -p "$CTX/ctx/$w" && cp "$ROOT/$w/package.json" "$CTX/ctx/$w/"
done
cp "$(dirname "$0")/deps-relink.sh" "$CTX/relink.sh"
cat > "$CTX/Containerfile" <<EOF
FROM $BASE
RUN corepack enable && corepack prepare pnpm@$PNPM --activate
WORKDIR /deps
COPY ctx/ ./
COPY relink.sh /usr/local/bin/axiom-relink
RUN pnpm install --frozen-lockfile && rm -rf /root/.cache /root/.local/share/pnpm/store \\
 && WORKSPACES="$(echo $WORKSPACES)" sh /usr/local/bin/axiom-relink
EOF
podman build -q -t localhost/axiom-verify-deps:latest -f "$CTX/Containerfile" "$CTX" >/dev/null
DIGEST="$(podman image inspect localhost/axiom-verify-deps:latest --format '{{.Digest}}')"
echo "localhost/axiom-verify-deps@$DIGEST"
