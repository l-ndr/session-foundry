#!/usr/bin/env bash
# Whether to build packages: true, but for a pull request that leaves the version in these package.json files alone.
# A pull request is checked out as its merge (fetch-depth: 2), so the first parent is what it would land on.
set -euo pipefail
if [ "$GITHUB_EVENT_NAME" != pull_request ]; then echo true; exit; fi
changes=$(git diff HEAD^1 HEAD -- "$@")
if grep -q '^+  "version":' <<< "$changes"; then echo true; else echo false; fi
