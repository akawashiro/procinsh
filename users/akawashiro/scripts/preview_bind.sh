#!/bin/bash
set -euo pipefail

binary=${1:?expected binary}
args=(--listen "127.0.0.1:${2:?expected port}")
# A rollback to an older binary can still serve localhost.
if [[ -n ${PROCINSH_PUBLIC_ORIGIN:-} ]] && "$binary" --help | grep -F -- --public-origin >/dev/null; then
  args+=(--public-origin "$PROCINSH_PUBLIC_ORIGIN")
fi
exec "$binary" "${args[@]}"
