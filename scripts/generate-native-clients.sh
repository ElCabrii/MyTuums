#!/usr/bin/env bash
# Plan 004 done-when: generate Swift, Kotlin and Rust clients from
# packages/api/openapi.json with openapi-generator in Docker, and compile each
# one in its official image. Not run in CI — it needs Docker and network.
#
# Stop rule (plan 004): if a generated client cannot handle the API's uploads
# or errors, stop and report instead of patching around it.
set -euo pipefail
cd "$(dirname "$0")/.."

# Published 2026-11-26, older than the repo's 7-day minimum release age.
GENERATOR_IMAGE="openapitools/openapi-generator-cli:v7.28.0"
OUT="clients"
SPEC="packages/api/openapi.json"

echo "== checking the OpenAPI file is current"
pnpm openapi:check

# The compiles below run as root in their images, so clean through Docker too.
mkdir -p "$OUT"
docker run --rm -v "$PWD/$OUT:/out" alpine:latest sh -c 'rm -rf /out/* /out/.[!.]* 2>/dev/null || true'

echo "== generating Swift, Kotlin and Rust clients from $SPEC"
docker run --rm --user "$(id -u):$(id -g)" \
  -v "$PWD/$SPEC:/spec/openapi.json:ro" \
  -v "$PWD/$OUT:/out" \
  "$GENERATOR_IMAGE" generate \
  -g swift6 -i /spec/openapi.json -o /out/swift \
  --additional-properties packageName=MyTuumsClient,library=urlsession
docker run --rm --user "$(id -u):$(id -g)" \
  -v "$PWD/$SPEC:/spec/openapi.json:ro" \
  -v "$PWD/$OUT:/out" \
  "$GENERATOR_IMAGE" generate \
  -g kotlin -i /spec/openapi.json -o /out/kotlin \
  --additional-properties library=jvm-okhttp4,serializationLibrary=gson,enumPropertyNaming=UPPERCASE
docker run --rm --user "$(id -u):$(id -g)" \
  -v "$PWD/$SPEC:/spec/openapi.json:ro" \
  -v "$PWD/$OUT:/out" \
  "$GENERATOR_IMAGE" generate \
  -g rust -i /spec/openapi.json -o /out/rust \
  --additional-properties packageName=mytuums_client,library=reqwest

# Each compile proves the client builds, then drops its (root-owned) build
# output so the sources stay the only thing on disk.
echo "== compiling the Swift client (swift:6.4)"
docker run --rm -v "$PWD/$OUT/swift:/app" -w /app swift:6.4 swift build
docker run --rm -v "$PWD/$OUT/swift:/app" -w /app alpine:latest rm -rf /app/.build

echo "== compiling the Kotlin client (gradle:8.14-jdk17)"
docker run --rm -v "$PWD/$OUT/kotlin:/app" -w /app gradle:8.14-jdk17 \
  gradle build -x test --no-daemon --console=plain
docker run --rm -v "$PWD/$OUT/kotlin:/app" -w /app alpine:latest rm -rf /app/build /app/.gradle

echo "== compiling the Rust client (rust:1.100)"
docker run --rm -v "$PWD/$OUT/rust:/app" -w /app rust:1.100 cargo build
docker run --rm -v "$PWD/$OUT/rust:/app" -w /app alpine:latest rm -rf /app/target

echo "== all three native clients generated and compiled: $OUT/{swift,kotlin,rust}"
