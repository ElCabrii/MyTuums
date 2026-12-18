#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
cat > "$dir/base.json" <<'EOF'
{"openapi":"3.0.0","info":{"title":"Fixture","version":"1.0.0"},"paths":{"/fixture":{"get":{"responses":{"200":{"description":"OK"}}}}}}
EOF
jq 'del(.paths["/fixture"])' "$dir/base.json" > "$dir/broken.json"
printf '{invalid json' > "$dir/invalid.json"

bash scripts/check-api-compat.sh "$dir/base.json" "$dir/base.json"
if bash scripts/check-api-compat.sh "$dir/base.json" "$dir/broken.json" > "$dir/report"; then
  echo "A breaking change was not rejected" >&2
  exit 1
fi
grep -q 'api-path-removed-without-deprecation' "$dir/report"
bash scripts/check-api-compat.sh "$dir/base.json" "$dir/broken.json" --allow-breaking > "$dir/report"
grep -q 'api-path-removed-without-deprecation' "$dir/report"
grep -q 'Intentional breaking change allowed' "$dir/report"
if bash scripts/check-api-compat.sh "$dir/base.json" "$dir/invalid.json" --allow-breaking; then
  echo "Invalid input was not rejected" >&2
  exit 1
fi
echo "API compatibility gate tests passed"
