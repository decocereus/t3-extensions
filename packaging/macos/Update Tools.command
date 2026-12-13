#!/bin/zsh
set -eu
cd "${0:A:h}"
export PATH="$PWD/runtime:$HOME/.vite-plus/bin:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
./runtime/node scripts/upstream.mjs prepare
echo "Save your work before continuing. T3 may reload all windows."
read -r "answer?Apply this update? [y/N] "
[[ "$answer" = [yY] ]] && ./runtime/node scripts/upstream.mjs apply
