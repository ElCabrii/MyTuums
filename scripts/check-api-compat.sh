#!/usr/bin/env bash
set -euo pipefail

if [[ $# -lt 2 || $# -gt 3 || ( $# -eq 3 && $3 != --allow-breaking ) ]]; then
  echo "Usage: $0 <base-spec> <head-spec> [--allow-breaking]" >&2
  exit 2
fi

dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
cp "$1" "$dir/base.json"
cp "$2" "$dir/head.json"
image=tufin/oasdiff@sha256:ffd1d130c021f7bbde609ae96a2e037a2dba9ca765027aeb4b42a721f3ff4214 # v1.43.0, 2026-12-10

# Fail on invalid input even when a breaking change is explicitly allowed.
docker run --rm --network none -v "$dir:/specs:ro" "$image" breaking /specs/base.json /specs/head.json > /dev/null
if docker run --rm --network none -v "$dir:/specs:ro" "$image" breaking --fail-on ERR /specs/base.json /specs/head.json; then
  exit 0
else
  status=$?
  if [[ "$status" -eq 1 && ${3:-} == --allow-breaking ]]; then
    echo "Intentional breaking change allowed by api-breaking label."
    exit 0
  fi
  exit "$status"
fi
