#!/usr/bin/env bash
# Fails when packages/api/openapi.json breaks app clients built against an
# earlier document: removed operations, removed or retyped response fields,
# newly required inputs. Additive changes pass. Evolution within /api/v1 is
# additive only; a breaking change belongs in /api/v2 (see
# docs/native-clients/contract.md).
#
# Usage: scripts/check-contract-compatibility.sh <base git revision>
# The base is the previous release's commit (the PR base or the pushed-over
# commit in CI). A base without the document, the first release, passes.
set -euo pipefail

base="${1:?usage: $0 <base git revision>}"
document="packages/api/openapi.json"
version="1.33.0"
sha256="43a4e328e2d13ba1552d760aa68d2485c75c5621f309f6ff64ae895188345247"

if ! git rev-parse --verify --quiet "${base}^{commit}" >/dev/null; then
  echo "Base revision ${base} is not available; nothing to compare."
  exit 0
fi

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

if ! git show "${base}:${document}" >"$work/base.json" 2>/dev/null; then
  echo "${base} has no ${document}; this is the contract's first release."
  exit 0
fi

archive="oasdiff_${version}_linux_amd64.tar.gz"
curl -sSfL --proto '=https' -o "$work/$archive" \
  "https://github.com/oasdiff/oasdiff/releases/download/v${version}/${archive}"
echo "${sha256}  $work/$archive" | sha256sum --check --quiet
tar -xzf "$work/$archive" -C "$work" oasdiff

"$work/oasdiff" breaking "$work/base.json" "$document" --fail-on ERR
