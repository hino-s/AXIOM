#!/bin/bash
set -a; source ~/.config/orchestrators.env; set +a
exec "$@"
