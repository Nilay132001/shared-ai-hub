#!/bin/sh
# Shared AI Hub check: every Node test, the Swift tests, and the typecheck status.
set -eu
cd "$(dirname "$0")/.."

files=$(find lab/test packages -name '*.test.ts' -not -path '*/node_modules/*' | sort)
echo "== node tests ($(printf '%s\n' "$files" | grep -c . || true) files)"
# shellcheck disable=SC2086
node --test $files

if [ "${1:-}" = "--node-only" ]; then exit 0; fi

echo "== swift tests"
swift test --package-path swift

echo "== typecheck: skipped (no TypeScript compiler installed; installing one needs Nilay's approval)"
