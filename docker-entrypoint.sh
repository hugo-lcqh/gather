#!/bin/sh
set -eu
umask 077

if [ "$#" -eq 0 ]; then
  set -- node --enable-source-maps dist/server/main.js
fi

# Keep maintenance commands (backup/restore, node --version, etc.) offline.
if [ "$#" -eq 3 ] && [ "$1" = node ] && [ "$2" = --enable-source-maps ] && [ "$3" = dist/server/main.js ]; then
  exec node /app/docker/runtime.mjs "$@"
fi
exec "$@"
