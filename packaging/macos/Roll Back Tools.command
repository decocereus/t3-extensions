#!/bin/zsh
set -eu
cd "${0:A:h}"
echo "Save your work before continuing. T3 may reload all windows. Installed extensions stay in place."
read -r "answer?Restore the previous custom host frontend? [y/N] "
if [[ "$answer" = [yY] ]]; then
  ./runtime/node scripts/upstream.mjs rollback
fi
