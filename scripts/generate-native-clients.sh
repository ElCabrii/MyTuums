#!/usr/bin/env bash
# Plan 004 done-when: generate Swift, Kotlin and Rust clients from
# packages/api/openapi.json with openapi-generator in Docker, compile each one in
# its official image, and call it over loopback (a missing game's typed 404, an
# image upload's part MIME types, an account's null fields, and a post without
# its optional parts). Linux Docker host only; branch CI runs it when native
# inputs change.
#
# Stop rule (plan 004): if a generated client cannot handle the API's uploads
# or errors, stop and report instead of patching around it.
set -euo pipefail
cd "$(dirname "$0")/.."

# Published 2026-11-26, older than the repo's 7-day minimum release age.
GENERATOR_IMAGE="openapitools/openapi-generator-cli@sha256:249e571fca62e542534772bbc20a9f9f76bccedd3632c865a9c12a0450cbfb30" # v7.28.0
OUT="clients"
SPEC="packages/api/openapi.json"

echo "== checking the OpenAPI file is current"
pnpm openapi:check
bash scripts/test-native-openapi.sh

# Earlier runs may have left root-owned files, so clean through Docker.
mkdir -p "$OUT"
docker run --rm -v "$PWD/$OUT:/out" alpine@sha256:69447917796609cfd4bc55d0e4989e311549510ca3c5ee4eb768e25dce5f78bc sh -c 'rm -rf /out/* /out/.[!.]*' # 3.25.0
native_specs=$(mktemp -d "$PWD/$OUT/.spec.XXXXXX")
trap 'rm -rf "$native_specs"' EXIT
# The generator runs as our UID/GID, so it can read the temporary directory.
jq --arg target swift -f scripts/native-openapi.jq "$SPEC" > "$native_specs/swift.json"
jq --arg target kotlin -f scripts/native-openapi.jq "$SPEC" > "$native_specs/kotlin.json"
jq --arg target rust -f scripts/native-openapi.jq "$SPEC" > "$native_specs/rust.json"

echo "== generating Swift, Kotlin and Rust clients from $SPEC"
docker run --rm --user "$(id -u):$(id -g)" \
  -v "$native_specs:/spec:ro" \
  -v "$PWD/$OUT:/out" \
  "$GENERATOR_IMAGE" generate \
  -g swift6 -i /spec/swift.json -o /out/swift \
  --additional-properties packageName=MyTuumsClient,library=urlsession,enumUnknownDefaultCase=true
docker run --rm --user "$(id -u):$(id -g)" \
  -v "$native_specs:/spec:ro" \
  -v "$PWD/$OUT:/out" \
  "$GENERATOR_IMAGE" generate \
  -g kotlin -i /spec/kotlin.json -o /out/kotlin \
  --additional-properties library=jvm-okhttp4,serializationLibrary=gson,enumPropertyNaming=UPPERCASE
docker run --rm --user "$(id -u):$(id -g)" \
  -v "$native_specs:/spec:ro" \
  -v "$PWD/$OUT:/out" \
  "$GENERATOR_IMAGE" generate \
  -g rust -i /spec/rust.json -o /out/rust \
  --additional-properties packageName=mytuums_client,library=reqwest,supportAsync=false

# Each smoke program builds its client from the generated sources, then calls
# it against a loopback stub (scripts/native-smoke/stub.ts). The containers run
# as us on the host network, from a copy of the smoke project under /tmp, so no
# root-owned build output reaches the checkout.
pnpm exec tsx scripts/native-smoke/stub.ts > "$native_specs/port" &
stub=$!
trap 'kill $stub 2>/dev/null; rm -rf "$native_specs"' EXIT
until [[ -s "$native_specs/port" ]]; do kill -0 $stub || exit 1; sleep 0.1; done
base="http://127.0.0.1:$(<"$native_specs/port")"

# Host networking lets the container reach the loopback stub, but also every
# other host-local service and the internet (dependency fetches). Run this only
# with pinned, official images and repo-owned smoke code on a trusted host.
smoke() { # <name> <image> <command run in the copy of scripts/native-smoke/<name>>
  echo "== $1: compiling the client and calling it ($2)"
  docker run --rm --network host --user "$(id -u):$(id -g)" -v "$PWD:/repo:ro" \
    -e HOME=/tmp/home -e GRADLE_USER_HOME=/tmp/gradle -e CARGO_HOME=/tmp/cargo -e CARGO_TARGET_DIR=/tmp/target \
    "$2" sh -c "mkdir /tmp/home && cp -r /repo/scripts/native-smoke/$1 /tmp/smoke && cd /tmp/smoke && $3"
}
smoke swift swift@sha256:10df901a5bd38aaffcf9e321bf7370b7cba12dc1d7c4e878bc79f3b074b79ca7 "swift run --scratch-path /tmp/build smoke $base" # 6.4.3
smoke kotlin gradle@sha256:021181b43bd09a82c832f83300118949e7dddecf9fd9be04a6d843a3fe5430b3 "gradle run --no-daemon --console=plain --quiet --args=$base" # 8.14.9-jdk17-ubi9
# --locked: a new crate release cannot change this run. If a generator update
# changes the client's dependencies, write scripts/native-smoke/rust/Cargo.lock
# again, with nothing published in the last 7 days:
# RUSTC_BOOTSTRAP=1 cargo -Zunstable-options generate-lockfile --publish-time <7 days ago>
smoke rust rust@sha256:e84068000361bf3d4a5ba2b7647f62893528b1eb9f847d7a23b493f5ce8ea254 "cargo run --locked --quiet -- $base" # 1.100.0

echo "== all three native clients generated, compiled and exercised: $OUT/{swift,kotlin,rust}"
