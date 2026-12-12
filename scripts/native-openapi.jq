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

if $target != "swift" and $target != "rust" then error("Expected swift or rust")
else
  .paths |= map_values(map_values(
    if type == "object" and (.responses | type == "object") then
      .responses |= (if $target == "swift" then swift else rust end)
    else .
    end))
end
