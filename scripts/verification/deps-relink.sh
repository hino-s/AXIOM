#!/bin/sh
# Rewrites, inside the dependency image, every link that resolves exactly to a workspace package
# directory (<root>/<workspace>) so it points at /trial/<workspace> (the staged, verified sources),
# then self-checks: links into /trial must be exactly /trial/<workspace>, and no link may still
# resolve to a workspace copy. Exits non-zero with a message on any violation.
#   WORKSPACES="config watcher" [DEPS_ROOT=/deps] deps-relink.sh
set -eu
root="${DEPS_ROOT:-/deps}"
: "${WORKSPACES:?WORKSPACES is required}"

find "$root" -type l -path '*/node_modules/*' | while read -r link; do
  real="$(realpath -m "$link")"
  for w in $WORKSPACES; do
    if [ "$real" = "$root/$w" ]; then
      ln -sfn "/trial/$w" "$link"
    fi
  done
done

find "$root" -type l | while read -r link; do
  target="$(readlink "$link")"
  case "$target" in
    /trial*)
      ok=0
      for w in $WORKSPACES; do
        if [ "$target" = "/trial/$w" ]; then ok=1; fi
      done
      if [ "$ok" != 1 ]; then
        echo "unexpected /trial link: $link -> $target" >&2
        exit 1
      fi
      ;;
    *)
      real="$(realpath -m "$link")"
      for w in $WORKSPACES; do
        if [ "$real" = "$root/$w" ]; then
          echo "workspace link not rewritten: $link" >&2
          exit 1
        fi
      done
      ;;
  esac
done

echo "relinked: $(find "$root" -type l -lname '/trial/*' | wc -l)"
