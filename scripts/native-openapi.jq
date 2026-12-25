# Input-only adaptations for the pinned OpenAPI Generator; never write to the canonical spec.
def swift:
  with_entries(
    if (.key | test("^2[0-9]{2}$")) and
       (.value.content["application/json"].schema.properties | type == "object")
    then .value.content["application/json"].schema.properties |= map_values(
      if .type == "boolean" and (.enum | type == "array" and length == 1) and
         (.enum[0] | type == "boolean") and (has("not") | not)
      # Swift cannot use Bool as the raw type of an enum. This still excludes the opposite value.
      then .not = {enum: [(.enum[0] | not)]} | del(.enum)
      else .
      end)
    else .
    end);

def error_status: test("^[45][0-9]{2}$");

def rust:
  [to_entries[] | select(.key | error_status)] as $errors |
  if ($errors | length > 1) and (has("default") | not) and
     (keys | all(test("^[45]XX$") | not)) and
     ($errors | all(.value | keys == ["content", "description"])) and
     ($errors | all(.value.content | keys == ["application/json"])) and
     ($errors | all(.value.content["application/json"].schema | type == "object")) and
     ([$errors[].value.content] | unique | length == 1)
  # Rust's untagged enum cannot distinguish identical bodies. The caller still gets the HTTP status.
  then with_entries(select(.key | error_status | not)) |
    .default = {description: "API error", content: $errors[0].value.content}
  else .
  end;

# The canonical spec is 3.1 but marks nullable fields the 3.0 way, which the generator reads only in
# a 3.0 document. Without this Swift and Rust refuse an answer with a null in it, while Kotlin takes
# it, crashes when the field is used, and reads a null boolean as false.
def read_nullable: .openapi = "3.0.3";

# Swift would send an id as a UUID, in uppercase, and the API compares ids as text. Answers carry ids
# as plain strings, so every client passes them back as they came.
def plain_ids: walk(if type == "object" and .format == "uuid" then del(.format) else . end);

# The generator merges an anyOf into one class that requires the fields of every variant, so a plain
# post failed to decode for want of a `videoId`. Give it that class, requiring only the shared fields.
def merge_any_of: . as $spec | walk(
  if type == "object" and (.anyOf | type == "array") then
    [.anyOf[] | if has("$ref") then ."$ref" as $ref | $spec | getpath($ref | ltrimstr("#/") | split("/"))
      else . end] as $variants |
    if $variants | all(.type == "object") then
      del(.anyOf) + {type: "object", properties: ($variants | map(.properties) | add),
        required: (reduce $variants[1:][] as $variant ($variants[0].required; . - (. - $variant.required)))}
    else . end
  else . end);

# The generator maps `type: "null"` to a nonexistent `Null` type. The canonical spec uses it so
# web types are exact; the native clients get the `nullable: true` form they compile against.
def untyped_null: walk(if . == {type: "null"} then {nullable: true} else . end);

# Swift marks any composite with an `id` member Identifiable, yet a oneOf/anyOf enum has no `id`.
def swift_composites: walk(
  if type == "object" and (has("oneOf") or has("anyOf")) then . + {"x-swift-identifiable": false}
  else . end);

# Kotlin emits a numeric one-value enum as BigDecimal typed with a String value. Keep the value as bounds.
def kotlin_numeric_literals: walk(
  if type == "object" and (.type == "number" or .type == "integer") and
     (.enum | type == "array" and length == 1) and (.enum[0] | type == "number")
  then . + {minimum: .enum[0], maximum: .enum[0]} | del(.enum)
  else . end);

# Adding a value to an answer must not break installed apps. Swift opens its enums through the
# generator's enumUnknownDefaultCase; Kotlin's gson and Rust have no such option, so they get strings.
def open_enum: .description = "Known values: \(.enum | join(", ")). Newer servers may send others." | del(.enum);

def open_error_codes: walk(
  if type == "object" and (.properties.error.properties.code | type == "object" and has("enum"))
  then .properties.error.properties.code |= open_enum
  else . end);

# The same for success answers and the schemas they share; requests refer to none of those. A
# one-value enum stays closed: it is how Rust tells the variants of a union apart.
def open_success_enums:
  def open: walk(
    if type == "object" and .type == "string" and (.enum | type == "array" and length > 1)
    then open_enum else . end);
  .paths |= map_values(map_values(
    if type == "object" and (.responses | type == "object")
    then .responses |= with_entries(if .key | test("^2[0-9]{2}$") then .value |= open else . end)
    else . end)) |
  if .components.schemas then .components.schemas |= open else . end;

if $target != "swift" and $target != "kotlin" and $target != "rust" then
  error("Expected swift, kotlin or rust")
else
  read_nullable | untyped_null | plain_ids | merge_any_of |
  if $target == "kotlin" then kotlin_numeric_literals | open_error_codes | open_success_enums
  else
    (if $target == "swift" then swift_composites else . end) |
    (if $target == "rust" then open_error_codes | open_success_enums else . end) |
    .paths |= map_values(map_values(
      if type == "object" and (.responses | type == "object") then
        .responses |= (if $target == "swift" then swift else rust end)
      else .
      end))
  end
end
