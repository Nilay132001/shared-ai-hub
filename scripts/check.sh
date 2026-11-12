#!/bin/sh
# Shared AI Hub check: every Node test, the Swift tests, and the typecheck status.
set -eu
cd "$(dirname "$0")/.."

list_tests() { find lab/test packages -name '*.test.ts' -not -path '*/node_modules/*' -print0 | sort -z; }

count=$(list_tests | tr -cd '\0' | wc -c | tr -d ' ')
[ "$count" -gt 0 ] || { echo "check: no test files found" >&2; exit 1; }
echo "== node tests ($count files)"
# xargs exits non-zero (123) if any node invocation fails; set -e then fails the script.
list_tests | xargs -0 node --test

if [ "${1:-}" = "--node-only" ]; then exit 0; fi

echo "== swift tests"
swift test --package-path swift

echo "== typecheck: skipped (no TypeScript compiler installed; installing one needs Nilay's approval)"
