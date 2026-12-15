#!/bin/zsh
set -eu
cd "${0:A:h}"
if [[ -f .updates/recover.mjs ]]; then
  echo "A Tools update did not finish. Stop Studio before you undo it."
  read -r "answer?Undo the unfinished update? [y/N] "
  if [[ "$answer" = [yY] ]]; then
    ./runtime/node .updates/recover.mjs
  fi
  exit
fi
echo "Save your work before continuing. T3 may reload all windows. Installed extensions stay in place."
read -r "answer?Restore the previous Tools release? [y/N] "
if [[ "$answer" = [yY] ]]; then
  ./runtime/node scripts/upstream.mjs rollback
fi
