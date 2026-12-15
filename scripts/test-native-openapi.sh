#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

fixture=$(jq -n '
  {description: "Fixture", content: {"application/json": {schema: {
    type: "object", properties: {code: {type: "string", enum: ["NOT_FOUND", "BAD_REQUEST"]}}
  }}}} as $error |
  {paths: {"/fixture": {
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
nulls=$(jq -n '{paths: {"/fixture": {get: {responses: {"200": {content: {"application/json": {schema: {
  properties: {
    a: {type: "null"},
    b: {type: "array", items: {type: "null"}},
    c: {oneOf: [{type: "null"}, {type: "string"}]},
    d: {type: "string", nullable: true}
  }}}}}}}}}}')
for target in swift kotlin rust; do
  jq -e --arg target "$target" -f scripts/native-openapi.jq <<<"$nulls" |
    jq -e '.paths["/fixture"].get.responses["200"].content["application/json"].schema.properties ==
      {a: {nullable: true}, b: {type: "array", items: {nullable: true}},
       c: {oneOf: [{nullable: true}, {type: "string"}]}, d: {type: "string", nullable: true}}' >/dev/null
done
