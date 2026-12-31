#!/usr/bin/env bash
# Exercise the installed archive outside the checkout, with no accounts or network.
set -euo pipefail
test "$#" = 1
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
tar tzf "$1" > "$work/files"
for f in dist/cli/src/cli.js dist/cli/src/provider.js cli/native/THIRD_PARTY_LICENSES.txt .agents/skills/sf-{control,peers,setup}/SKILL.md \
  cli/native/bin/{darwin-arm64,darwin-x64,linux-arm64,linux-x64}/sf-check cli/native/bin/win32-x64/sf-check.exe; do
  grep -Fqx "package/$f" "$work/files" || { echo "::error::$f is missing"; exit 1; }
done

want=$(node -p 'require("./package.json").version')
native=$(sed -n 's/^version = "\(.*\)"/\1/p' cli/native/Cargo.toml)
npm install --prefix "$work" --offline --ignore-scripts --no-fund --no-audit "$(realpath "$1")"
cd "$work"
export SF_HOME_OVERRIDE="$work/home" SF_STATE_DIR="$work/state" SF_CREDSTORE=file
unset SF_PROVIDER
mkdir -p "$SF_HOME_OVERRIDE"
test "$(node_modules/.bin/sf --version)" = "$want"
node_modules/.bin/sf ls --all --json
node_modules/.bin/sf setup --help > /dev/null
for exe in node_modules/session-foundry/cli/native/bin/{darwin-arm64,darwin-x64,linux-arm64,linux-x64}/sf-check; do
  test -x "$exe"
done
test "$(node_modules/session-foundry/cli/native/bin/linux-x64/sf-check --version)" = "$native"
node --input-type=module -e 'import { ask } from "session-foundry/provider"; if (!ask) process.exit(1);'
