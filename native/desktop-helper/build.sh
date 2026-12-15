#!/bin/sh
# Builds Frely Desktop Helper.app into native/desktop-helper/build. Signs it when FRELY_DESKTOP_SIGN_IDENTITY is set
# (with FRELY_DESKTOP_SIGN_KEYCHAIN for a keychain other than the login one); otherwise signs it ad hoc.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
app="$here/build/Frely Desktop Helper.app"
rm -rf "$app"
mkdir -p "$app/Contents/MacOS"
cp "$here/Info.plist" "$app/Contents/Info.plist"
swiftc -O -swift-version 5 -target arm64-apple-macos14.0 \
  -import-objc-header "$here/Sources/VirtualDisplay.h" \
  -framework AppKit -framework ScreenCaptureKit -framework VideoToolbox -framework CoreMedia -framework ApplicationServices \
  "$here/Sources/main.swift" -o "$app/Contents/MacOS/frely-desktop-helper"
if [ -n "${FRELY_DESKTOP_SIGN_IDENTITY:-}" ]; then
  codesign -f -o runtime -s "$FRELY_DESKTOP_SIGN_IDENTITY" ${FRELY_DESKTOP_SIGN_KEYCHAIN:+--keychain "$FRELY_DESKTOP_SIGN_KEYCHAIN"} -i cloud.frely.desktop-helper "$app"
else
  codesign -f -s - -i cloud.frely.desktop-helper "$app"
fi
echo "$app"
