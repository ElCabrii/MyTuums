#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

fixture=$(jq -n '
  {description: "Fixture", content: {"application/json": {schema: {
    type: "object", properties: {code: {type: "string", enum: ["NOT_FOUND", "BAD_REQUEST"]}}
  }}}} as $error |
  {openapi: "3.0.3", paths: {"/fixture": {
    get: {responses: {
      "200": {content: {"application/json": {schema: {properties: {
        yes: {type: "boolean", enum: [true]}, no: {type: "boolean", enum: [false]},
        flag: {type: "boolean"}, choice: {type: "string", enum: ["yes"]},
        constrained: {type: "boolean", enum: [true], not: {enum: [false]}}
      }}}}},
      "400": $error, "404": ($error | .description = "Not found")
    }},
    post: {responses: {"400": $error, "404": ($error | .content["application/json"].schema = {type: "string"})}},
    put: {responses: {"400": $error, "404": ($error | .headers = {Example: {schema: {type: "string"}}})}},
    patch: {responses: {"400": $error, "404": $error, default: $error}},
    delete: {responses: {"400": $error, "404": $error, "4XX": $error}}
  }}}')

swift=$(jq --arg target swift -f scripts/native-openapi.jq <<<"$fixture")
jq -en --argjson before "$fixture" --argjson after "$swift" '
  $after == ($before |
    .paths["/fixture"].get.responses["200"].content["application/json"].schema.properties |=
    (.yes = {type: "boolean", not: {enum: [false]}} |
     .no = {type: "boolean", not: {enum: [true]}}))' >/dev/null

rust=$(jq --arg target rust -f scripts/native-openapi.jq <<<"$fixture")
jq -en --argjson before "$fixture" --argjson after "$rust" '
  $after == ($before | .paths["/fixture"].get.responses |=
    (.default = (.["400"] | .description = "API error") | del(.["400", "404"])))' >/dev/null

# `type: "null"` becomes `nullable: true` for every target, wherever it sits.
nulls=$(jq -n '{openapi: "3.0.3", paths: {"/fixture": {get: {responses: {"200": {content: {"application/json": {schema: {
  properties: {
    a: {type: "null"},
    b: {type: "array", items: {type: "null"}},
    c: {oneOf: [{type: "null"}, {type: "string"}]},
    d: {type: "string", nullable: true}
  }}}}}}}}}}')
for target in swift kotlin rust; do
  jq -e --arg target "$target" -f scripts/native-openapi.jq <<<"$nulls" |
    jq -e 'walk(if type == "object" then del(."x-swift-identifiable") else . end) |
    .paths["/fixture"].get.responses["200"].content["application/json"].schema.properties ==
      {a: {nullable: true}, b: {type: "array", items: {nullable: true}},
       c: {oneOf: [{nullable: true}, {type: "string"}]}, d: {type: "string", nullable: true}}' >/dev/null
done

# Swift: a oneOf/anyOf enum has no `id`, so it must not be marked Identifiable.
composites=$(jq -n '{openapi: "3.0.3", paths: {"/fixture": {get: {responses: {"200": {content: {"application/json": {schema: {
  properties: {
    a: {oneOf: [{type: "string"}, {type: "number"}]},
    b: {anyOf: [{type: "string"}, {type: "number"}]},
    c: {type: "string"}
  }}}}}}}}}}')
swift=$(jq --arg target swift -f scripts/native-openapi.jq <<<"$composites")
jq -en --argjson before "$composites" --argjson after "$swift" '
  $after == ($before | .paths["/fixture"].get.responses["200"].content["application/json"].schema.properties |=
    (.a["x-swift-identifiable"] = false | .b["x-swift-identifiable"] = false))' >/dev/null
for target in kotlin rust; do
  jq -en --arg target "$target" --argjson before "$composites" --argjson after \
    "$(jq --arg target "$target" -f scripts/native-openapi.jq <<<"$composites")" '$after == $before' >/dev/null
done

# Kotlin: a one-value numeric enum becomes plain bounds; string and multi-value enums stay.
literals=$(jq -n '{openapi: "3.0.3", paths: {"/fixture": {get: {responses: {"200": {content: {"application/json": {schema: {
  properties: {
    version: {type: "number", enum: [2]},
    count: {type: "integer", enum: [7]},
    choice: {type: "string", enum: ["one"]},
    many: {type: "number", enum: [1, 2]}
  }}}}}}}}}}')
kotlin=$(jq --arg target kotlin -f scripts/native-openapi.jq <<<"$literals")
jq -en --argjson before "$literals" --argjson after "$kotlin" '
  $after == ($before | .paths["/fixture"].get.responses["200"].content["application/json"].schema.properties |=
    (.version = {type: "number", minimum: 2, maximum: 2} | .count = {type: "integer", minimum: 7, maximum: 7}))' >/dev/null
for target in swift rust; do
  jq -en --arg target "$target" --argjson before "$literals" --argjson after \
    "$(jq --arg target "$target" -f scripts/native-openapi.jq <<<"$literals")" '$after == $before' >/dev/null
done

# Kotlin and Rust: an error `code` enum becomes an open string, so a new server code still decodes.
# Swift keeps the enum; the generator's enumUnknownDefaultCase makes it open.
codes=$(jq -n '{openapi: "3.0.3", paths: {"/fixture": {get: {responses: {"404": {content: {"application/json": {schema: {
  properties: {error: {properties: {
    code: {type: "string", enum: ["NOT_FOUND", "BAD_REQUEST"]},
    other: {type: "string", enum: ["a"]}}}}}}}}}}}}}')
swift=$(jq --arg target swift -f scripts/native-openapi.jq <<<"$codes")
jq -en --argjson before "$codes" --argjson after "$swift" '$after == $before' >/dev/null
for target in kotlin rust; do
  jq --arg target "$target" -f scripts/native-openapi.jq <<<"$codes" |
    jq -e '.paths["/fixture"].get.responses | to_entries[0].value.content["application/json"].schema.properties.error.properties |
      .code == {type: "string", description: "Known values: NOT_FOUND, BAD_REQUEST. Newer servers may send others."} and
      .other.enum == ["a"]' >/dev/null
done

# Checks what the filter makes of a fixture against a jq expression of that same fixture.
expect() { # <target> <fixture> <expression>
  jq --arg target "$1" -f scripts/native-openapi.jq <<<"$2" |
    jq -e --argjson before "$2" ". == (\$before | $3)" >/dev/null
}

canonical=$(jq -n '{openapi: "3.1.0", paths: {"/fixture/{id}": {get: {parameters: [
  {name: "id", in: "path", schema: {type: "string", format: "uuid"}},
  {name: "since", in: "query", schema: {type: "string", format: "date-time"}}]}}}}')
unions=$(jq -n '{openapi: "3.0.3",
  paths: {"/fixture": {get: {responses: {"200": {content: {"application/json": {schema:
    {nullable: true, anyOf: [{"$ref": "#/components/schemas/Video"}, {"$ref": "#/components/schemas/Plain"}]}}}}}}}},
  components: {schemas: {
    Video: {type: "object", required: ["id", "videoId"], properties: {id: {type: "string"}, videoId: {type: "string"}}},
    Plain: {type: "object", required: ["id"], properties: {id: {type: "string"}}}}}}')
for target in swift kotlin rust; do
  # `nullable: true` counts only in a 3.0 document, and an id stays the text the server sent.
  expect "$target" "$canonical" \
    '.openapi = "3.0.3" | del(.paths["/fixture/{id}"].get.parameters[0].schema.format)'
  # An anyOf becomes one class, so it may only require what every variant has.
  expect "$target" "$unions" '.paths["/fixture"].get.responses["200"].content["application/json"].schema =
    {nullable: true, type: "object", required: ["id"], properties: {id: {type: "string"}, videoId: {type: "string"}}}'
done

# Kotlin and Rust: a value added to a success answer still decodes, wherever it sits. A request keeps
# its closed values, and a one-value enum stays because it tells the variants of a union apart.
values=$(jq -n '{openapi: "3.0.3",
  paths: {"/fixture": {post: {
    requestBody: {content: {"application/json": {schema: {properties: {role: {type: "string", enum: ["a", "b"]}}}}}},
    responses: {"200": {content: {"application/json": {schema: {properties: {
      kind: {type: "string", enum: ["post"]},
      state: {type: "string", enum: ["a", "b"], nullable: true},
      badges: {type: "array", items: {type: "string", enum: ["a", "b"]}}}}}}}}}}},
  components: {schemas: {Shared: {type: "object", properties: {status: {type: "string", enum: ["a", "b"]}}}}}}')
expect swift "$values" .
open='{type: "string", description: "Known values: a, b. Newer servers may send others."}'
for target in kotlin rust; do
  expect "$target" "$values" ".components.schemas.Shared.properties.status = $open |
    .paths[\"/fixture\"].post.responses[\"200\"].content[\"application/json\"].schema.properties |=
      (.state = $open + {nullable: true} | .badges.items = $open)"
done
