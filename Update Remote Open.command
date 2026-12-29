#!/bin/sh
# Finder launcher for an existing installation. Leave layouts and other machines alone.
set -eu
cd "$(dirname "$0")"
export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
./install.sh --update-only
echo "Shift+right-click a terminal and choose Codex links… to open HTML in a browser."
echo "Click the folder button or press ⌘R to show a file in Finder."
