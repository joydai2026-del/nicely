#!/bin/sh
# Builds the zip to upload to the Chrome Web Store: the extension folder only.
set -eu
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
VERSION="$(node -e "console.log(require('$ROOT/extension/manifest.json').version)")"
OUT="$ROOT/dist/nicely-extension-$VERSION.zip"
mkdir -p "$ROOT/dist"
[ -f "$OUT" ] && mv "$OUT" "$OUT.old"
cd "$ROOT/extension"
/usr/bin/zip -r -q -X "$OUT" . -x '.DS_Store' -x '*/.DS_Store' -x '._*' -x '*/._*'
echo "$OUT"
/usr/bin/unzip -l "$OUT" | tail -1
