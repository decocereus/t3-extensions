#!/bin/zsh
set -eu
cd "${0:A:h}"
echo "Save your work before continuing. T3 may reload all windows."
read -r "answer?Restore the previous custom frontend? [y/N] "
[[ "$answer" = [yY] ]] && ./runtime/node scripts/upstream.mjs rollback
