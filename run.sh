#!/bin/bash
set -e
set -a
source "${AXIOM_ENV_FILE:-${XDG_CONFIG_HOME:-$HOME/.config}/axiom.env}"
set +a
exec "$@"
