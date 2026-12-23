import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RestApiError, RestUnreachableError, type RestErrorCode } from "@/api/rest-client";
import { knownApiMessages, localizeApiError } from "@/lib/api-error-message";
import { m } from "@/paraglide/messages.js";
import { overwriteGetLocale } from "@/paraglide/runtime.js";

const refused = (
  status: number,
  code: Exclude<RestErrorCode, "CLIENT_TOO_OLD">,
  message = "Server text",
) => new RestApiError(status, { code, message });

afterEach(() => overwriteGetLocale(() => "en"));

describe("localizeApiError", () => {
  it.each([
    ["no answer at all", new RestUnreachableError("Failed to fetch"), m.api_error_offline],
    ["a rate limit", refused(429, "TOO_MANY_REQUESTS"), m.api_error_too_fast],
    ["an ended login", refused(401, "UNAUTHORIZED"), m.api_error_signed_out],
    // The edge answers these itself, without the API's error body.
    ["a gateway failure", refused(502, "INTERNAL_SERVER_ERROR"), m.api_error_unavailable],
    ["an upload the edge refuses", refused(413, "INTERNAL_SERVER_ERROR"), m.api_error_too_large],
    [
      "a refusal with a useful reason",
      refused(404, "NOT_FOUND", "The post you replied to no longer exists."),
      m.api_error_reply_target_gone,
    ],
  ])("explains %s in the person's language", (_name, error, message) => {
    overwriteGetLocale(() => "fr");
    expect(localizeApiError(error, "repli")).toBe(message());
    expect(message()).not.toBe(message({}, { locale: "en" }));
  });

  it.each([
    ["an unexpected failure", refused(500, "INTERNAL_SERVER_ERROR", "Internal server error.")],
    ["a refusal nobody translated", refused(400, "BAD_REQUEST", "Malformed pagination cursor.")],
    ["a bug in our own code", new TypeError("Cannot read properties of undefined")],
  ])("never shows the server's English for %s", (_name, error) => {
    expect(localizeApiError(error, "the page's own words")).toBe("the page's own words");
  });

  // The literals are the server's. Reworded there, a translation would be lost
  // without a sign: the person would just read the vaguer fallback.
  it("only lists messages the server still sends", () => {
    const packages = path.resolve(import.meta.dirname, "../../../../packages");
    const source = ["api/src", "auth/src"]
      .flatMap((dir) =>
        readdirSync(path.join(packages, dir), { recursive: true, encoding: "utf8" })
          .filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"))
          .map((file) => readFileSync(path.join(packages, dir, file), "utf8")),
      )
      .join("\n")
      // SQL string literals double their apostrophes.
      .replaceAll("''", "'");
    expect([...knownApiMessages.keys()].filter((message) => !source.includes(message))).toEqual([]);
  });
});
