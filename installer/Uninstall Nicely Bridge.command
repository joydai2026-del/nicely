#!/bin/bash
# Uninstall Nicely Bridge. Double-click this file in Finder.
# It turns off auto-start, stops the bridge, and moves this folder to the
# Trash. Your settings and pairing (~/.config/jotmail) are kept.
set -u
DIR="$(cd "$(dirname "$0")" && pwd -P)"

echo "This removes the Nicely Bridge from this Mac:"
echo "  - turns off auto-start and stops the bridge"
echo "  - moves this folder to the Trash: $DIR"
echo "Your settings are kept. Remove the Nicely extension in Chrome separately."
echo
read -r -p "Press Return to continue, or close this window to cancel. " _

if [ "$(basename "$DIR")" != "Nicely" ] || [ ! -f "$DIR/bridge/server.js" ] || [ ! -x "$DIR/runtime/node" ]; then
  echo "This does not look like a Nicely Bridge folder. Nothing was changed."
  exit 1
fi

OUT="$("$DIR/runtime/node" "$DIR/bridge/server.js" --uninstall 2>&1)"
RC=$?
# The "start it again" hint points into this folder, which is about to go.
printf '%s\n' "$OUT" | grep -v '^To start the bridge again'
if [ "$RC" -ne 0 ]; then
  echo "Auto-start could not be turned off, so the folder was left in place."
  exit 1
fi

TRASH="${NICELY_TRASH_CMD:-/usr/bin/trash}"
if [ -x "$TRASH" ] && "$TRASH" "$DIR"; then
  echo "Moved to the Trash: $DIR"
elif /usr/bin/osascript -e 'on run argv' -e 'tell application "Finder" to delete (POSIX file (item 1 of argv) as alias)' -e 'end run' "$DIR" >/dev/null 2>&1; then
  echo "Moved to the Trash: $DIR"
else
  echo "Could not move the folder to the Trash. Drag it there yourself:"
  echo "  $DIR"
  /usr/bin/open -R "$DIR" 2>/dev/null
fi
echo "Done. You can close this window."
