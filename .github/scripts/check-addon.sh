#!/usr/bin/env bash
# Installs an add-on's package beside the sf that is installed, and has that sf start it.
set -euo pipefail
test "$#" = 1
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
npm install --prefix "$work" --offline --ignore-scripts --no-fund --no-audit "$(realpath "$1")"
manifest=$(find "$work/node_modules" -maxdepth 3 -name sf-addon.json | grep .) || { echo "::error::no sf-addon.json in the package"; exit 1; }
export SF_HOME_OVERRIDE="$work/home" SF_STATE_DIR="$work/state" SF_CREDSTORE=file
mkdir -p "$SF_HOME_OVERRIDE" "$SF_STATE_DIR"
name=$(node -p 'require(process.argv[1]).name' "$manifest")
# What sf addons add writes. That asks a person first, and there is none here.
node -e 'console.log(JSON.stringify({ [process.argv[1]]: process.argv[2] }))' "$name" "$(dirname "$manifest")" > "$SF_STATE_DIR/addons.json"
sf --version
sf "$name" --help
sf addons --json | tee "$work/addons"
node -e 'const [a] = JSON.parse(require("fs").readFileSync(process.argv[1])); if (!a.title || a.problem) throw new Error(a.problem ?? "no title")' "$work/addons"
