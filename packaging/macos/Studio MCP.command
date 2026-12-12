#!/bin/zsh
set -eu
cd "${0:A:h}"
exec "$PWD/runtime/node" "$PWD/plugins/studio/server/mcp.mjs"
