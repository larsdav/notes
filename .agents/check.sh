#!/usr/bin/env bash
# Notes' one "is the work sound?" command: every script parses, the Worker builds and the unit tests pass (`npm run
# build` runs both, as Workers Builds does before a deploy). Under 5 seconds, no network. The API and UI tests need a
# local server; see AGENTS.md.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
[ -d node_modules ] || npm ci --no-audit --no-fund >/dev/null
for f in src/*.js public/*.js scripts/*.mjs test/*.mjs; do [ -e "$f" ] || continue; node --check "$f"; done
out=$(npm run build 2>&1) || { printf '%s\n' "$out" | tail -n 40; exit 1; }
