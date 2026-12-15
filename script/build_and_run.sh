#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
name='T3 Extensions'
id=com.decocereus.t3extensions
package="${T3_SETUP_PACKAGE:-$HOME/Applications/T3 Studio/Studio}"
out="${T3_SETUP_OUTPUT:-$PWD/dist}"
launch=1
verify=0
for flag in "$@"; do
  case "$flag" in
    --install) out="$HOME/Applications";;
    --build-only) launch=0;;
    --verify) verify=1;;
    *) echo "Usage: $0 [--install] [--build-only | --verify]" >&2; exit 2;;
  esac
done
mkdir -p "$out"
target="$out/$name.app"
if [[ -e "$target" ]]; then
  [[ "$(/usr/bin/plutil -extract CFBundleIdentifier raw "$target/Contents/Info.plist")" == "$id" ]] || exit 1
fi
tmp=$(mktemp -d "$out/.setup.XXXXXXXX")
trap 'rm -rf "$tmp"' EXIT
app="$tmp/$name.app"
res="$app/Contents/Resources"
mkdir -p "$app/Contents/MacOS" "$res" "$tmp/AppIcon.iconset"
/usr/bin/swiftc -parse-as-library -target arm64-apple-macosx26.0 -o "$app/Contents/MacOS/$name" apps/setup/Setup.swift
/usr/bin/swift apps/setup/Icon.swift "$tmp/AppIcon.iconset"
/usr/bin/iconutil -c icns -o "$res/AppIcon.icns" "$tmp/AppIcon.iconset"
cp apps/setup/{control,frontend}.mjs "$res/"
"$package/runtime/node" apps/setup/package.mjs "$package" "$res/Studio.tgz"
cat > "$app/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>$id</string>
<key>CFBundleExecutable</key><string>$name</string>
<key>CFBundleName</key><string>$name</string>
<key>CFBundleDisplayName</key><string>$name</string>
<key>CFBundleIconFile</key><string>AppIcon</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleShortVersionString</key><string>1.0.0</string>
<key>CFBundleVersion</key><string>1</string>
<key>LSMinimumSystemVersion</key><string>26.0</string>
<key>NSPrincipalClass</key><string>NSApplication</string>
</dict></plist>
PLIST
/usr/bin/codesign --force --options runtime --sign "${T3_SETUP_IDENTITY:--}" "$app"
/usr/bin/codesign --verify --deep --strict "$app"
if [[ -e "$target" ]]; then
  /usr/bin/pkill -f "^$target/Contents/MacOS/$name$" || true
  mv "$target" "$tmp/previous.app"
fi
if ! mv "$app" "$target"; then
  if [[ -d "$tmp/previous.app" ]]; then mv "$tmp/previous.app" "$target"; fi
  exit 1
fi
echo "$target"
if [[ "$launch" == 1 ]]; then
  /usr/bin/open -n "$target"
  if [[ "$verify" == 1 ]]; then
    for i in {1..40}; do
      /usr/bin/pgrep -x "$name" >/dev/null && exit 0
      sleep .25
    done
    exit 1
  fi
fi
