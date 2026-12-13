#!/bin/zsh
set -eu
cd "${0:A:h}"
export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
version="$(./runtime/node -p 'require("./integration/upstream.json").tag.slice(1)')"
plist="/Applications/T3 Code (Nightly).app/Contents/Info.plist"
if [[ -r "$plist" ]]; then
  installed="$(/usr/bin/plutil -extract CFBundleShortVersionString raw "$plist")"
  if [[ "$installed" != "$version" ]]; then
    echo "The Tools host was built for Nightly $version. Installed: $installed. Choose Tools > Repair Tools or open Update Tools.command to update to the matching host release."
  fi
fi
if [[ "$(uname -m)" != arm64 ]]; then
  echo "This bundle is for Apple Silicon. Run it from a native Apple Silicon terminal."
  exit 1
fi
if (( ${$(/usr/bin/sw_vers -productVersion)%%.*} >= 26 )); then
  export PATH="$PWD/runtime:$PATH"
fi
for tool in ffmpeg ffprobe; do
  if ! command -v "$tool" >/dev/null || ! "$tool" -version >/dev/null; then
    echo "Studio needs a working FFmpeg and FFprobe. The included builds target macOS 26. On older Macs install recent versions with Homebrew (brew install ffmpeg)."
    exit 1
  fi
done
if ! ffmpeg -hide_banner -h filter=scale 2>&1 | grep -q reset_sar; then
  echo "Please update FFmpeg to a build with reset_sar and libx264."
  exit 1
fi
project="$HOME/Movies/T3 Studio"
if [[ -f "$PWD/../Cofounder Studio/timeline.json" && -f "$PWD/../Cofounder Studio/assets.json" ]]; then
  project="${PWD:h}/Cofounder Studio"
fi
if (( $# > 0 )); then
  project="${1:A}"
fi
exec "$PWD/runtime/node" "$PWD/host/background.mjs" start "$project"
