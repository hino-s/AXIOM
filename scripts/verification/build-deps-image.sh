#!/usr/bin/env bash
# Builds the trusted dependency image used to verify AXIOM's own code (runner.links in a policy).
# Inputs are only the dependency manifests of a trusted checkout (never a candidate tree); the
# network is used here, at build time, and verification runs offline. Workspace packages are
# relinked to /trial/<package> so they resolve to the staged (verified) sources.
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
for w in $WORKSPACES; do mkdir -p "$CTX/ctx/$w" && cp "$ROOT/$w/package.json" "$CTX/ctx/$w/"; done
cat > "$CTX/Containerfile" <<EOF
FROM $BASE
RUN corepack enable && corepack prepare pnpm@$PNPM --activate
WORKDIR /deps
COPY ctx/ ./
RUN pnpm install --frozen-lockfile && rm -rf /root/.cache /root/.local/share/pnpm/store \\
 && for link in \$(find /deps -path '*/node_modules/*' -maxdepth 4 -type l); do \\
      target=\$(readlink "\$link"); \\
      case "\$target" in *.pnpm*) ;; *) pkg=\$(basename "\$(realpath -m "\$(dirname "\$link")/\$target")"); \\
        ln -sfn "/trial/\$pkg" "\$link";; esac; \\
    done
EOF
podman build -q -t localhost/axiom-verify-deps:latest -f "$CTX/Containerfile" "$CTX" >/dev/null
DIGEST="$(podman image inspect localhost/axiom-verify-deps:latest --format '{{.Digest}}')"
echo "localhost/axiom-verify-deps@$DIGEST"
