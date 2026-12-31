#!/usr/bin/env bash
# A provider's package as sf installs it (cli/src/provider-setup.ts), outside the checkout and with this checkout's sf,
# which has to be built. Its setup program starts and finds everything it imports; the redactor, where it has one, is whole.
set -euo pipefail
test "$#" = 1
sf=$PWD
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
npm install --prefix "$work" --ignore-scripts --no-fund --no-audit "$(realpath "$1")"
cd "$work"
name=$(node -p 'Object.keys(require("./package.json").dependencies)[0]')
ln -s "$sf" node_modules/session-foundry
export SF_HOME_OVERRIDE="$work/home" SF_STATE_DIR="$work/state" SF_CREDSTORE=file
mkdir -p "$SF_HOME_OVERRIDE"
root=node_modules/$name
node "$root/$(node -p "require('./$root/package.json')['session-foundry'].setup")" --help
if [ -e "$root/cli/native/bin/redact.wasm.js" ]; then
  node --input-type=module -e 'const { checkRedactor, redactor } = await import(process.argv[1]); checkRedactor(redactor());' "$work/$root/dist/providers/supabase/src/provision.js"
fi
