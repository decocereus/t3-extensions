#!/bin/zsh
set -eu
cd "${0:A:h}"
export PATH="$HOME/.vite-plus/bin:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
if (( ${$(/usr/bin/sw_vers -productVersion)%%.*} >= 26 )); then
  export PATH="$PWD/runtime:$PATH"
else
  export PATH="$PATH:$PWD/runtime"
fi
./runtime/node scripts/upstream.mjs prepare "$@"
echo "Save your work before continuing. T3 may reload all windows. Installed extensions stay in place."
read -r "answer?Apply this host update? [y/N] "
if [[ "$answer" = [yY] ]]; then
  ./runtime/node scripts/upstream.mjs apply "$@"
fi
