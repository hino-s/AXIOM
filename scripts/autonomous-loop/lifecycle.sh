#!/usr/bin/env bash
set -euo pipefail

case "${LAB_ATTEMPT:-}" in
  1|2) attempt=/control/attempt-$LAB_ATTEMPT ;;
  *) exit 64 ;;
esac

case "$1" in
  prepare)
    install -m 644 /harness/app.c app.c
    chown nobody:nogroup app.c .
    ;;
  agent)
    exec flock -n -E 73 --close /control/agent.lock /bin/bash "$0" launch
    ;;
  launch)
    test "${PWD##*/}" = LAB-1
    if [[ "$LAB_ATTEMPT" == 2 ]]; then
      test -f /control/attempt-1/rejected.json
    fi
    mkdir "$attempt" 2>/dev/null || exit 73
    if [[ "$LAB_ATTEMPT" == 2 ]]; then
      runuser -u nobody -- /bin/sh -c 'umask 022; cat >feedback.json' < /control/attempt-1/rejected.json
    fi
    exec runuser -u nobody -- env -i PATH=/usr/local/bin:/usr/bin:/bin \
      HOME=/agent-home CODEX_HOME=/agent-home codex app-server
    ;;
  collect)
    if [[ ! -d "$attempt" || -e "$attempt/collected" ]]; then exit 0; fi
    if [[ -f app.c && ! -L app.c ]]; then
      if timeout 3s runuser -u nobody -- head -c 16385 -- app.c > "$attempt/candidate.tmp" &&
          [[ "$(stat -c %s -- "$attempt/candidate.tmp")" -le 16384 ]]; then
        mv -- "$attempt/candidate.tmp" "$attempt/candidate.c"
      else
        rm -f -- "$attempt/candidate.tmp"
      fi
    fi
    touch "$attempt/collected"
    ;;
  *) exit 64 ;;
esac
