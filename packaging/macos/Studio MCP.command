#!/bin/zsh
set -eu
cd "${0:A:h}"
exec "$PWD/runtime/node" "$PWD/studio/mcp.mjs"
