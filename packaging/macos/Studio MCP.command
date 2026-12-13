#!/bin/zsh
set -eu
cd "${0:A:h}"
if (( $# == 0 )); then
  exec "$PWD/runtime/node" "$PWD/host/mcp.mjs" --extension studio --connection "$PWD/Frontend/studio-connect.json"
fi
exec "$PWD/runtime/node" "$PWD/host/mcp.mjs" --connection "$PWD/Frontend/studio-connect.json" "$@"
