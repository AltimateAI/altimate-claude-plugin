#!/usr/bin/env bash
# The plugin manifest, the marketplace entry and the newest released CHANGELOG heading name the same version,
# so two builds never go out under one number or under two.
set -euo pipefail
cd "$(dirname "$0")/.."
plugin=$(python3 -c "import json;print(json.load(open('plugins/altimate-code/.claude-plugin/plugin.json'))['version'])")
market=$(python3 -c "import json;print(json.load(open('.claude-plugin/marketplace.json'))['metadata']['version'])")
changelog=$(sed -n 's/^## \[\([0-9][0-9.]*\)\].*/\1/p' plugins/altimate-code/CHANGELOG.md | head -1)
echo "plugin.json $plugin · marketplace.json $market · CHANGELOG $changelog"
[ "$plugin" = "$market" ] || { echo "FAIL: plugin.json and marketplace.json differ"; exit 1; }
[ "$plugin" = "$changelog" ] || { echo "FAIL: CHANGELOG's newest release is not the manifest version"; exit 1; }
# One heading per version.
dups=$(sed -n 's/^## \[\([0-9][0-9.]*\)\].*/\1/p' plugins/altimate-code/CHANGELOG.md | sort | uniq -d)
[ -z "$dups" ] || { echo "FAIL: CHANGELOG repeats version $dups"; exit 1; }
echo ok
