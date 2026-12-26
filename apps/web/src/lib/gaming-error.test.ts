import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RestApiError } from "@/api/rest-client";
import { gamingReasons, localizeGamingError, refreshCooldownSeconds } from "@/lib/gaming-error";
import { m } from "@/paraglide/messages.js";
import { overwriteGetLocale } from "@/paraglide/runtime.js";

const refused = (details: { reason: string; retryAfterSeconds?: number }) =>
  new RestApiError(503, { code: "SERVICE_UNAVAILABLE", message: "Server text", details });

afterEach(() => overwriteGetLocale(() => "en"));

describe("localizeGamingError", () => {
  it.each([...gamingReasons.keys()])("says what %s means, in each language", (reason) => {
    const english = localizeGamingError(refused({ reason }), "riot", "fallback");
    overwriteGetLocale(() => "fr");
    const french = localizeGamingError(refused({ reason }), "riot", "fallback");
    expect(new Set([english, french, "fallback", m.api_error_unavailable()]).size).toBe(4);
  });

  it("leaves a refusal that is not about gaming to the shared messages", () => {
    expect(localizeGamingError(refused({ reason: "writes-blocked" }), "riot", "fallback")).toBe(
      m.api_error_unavailable(),
    );
    expect(localizeGamingError(new Error("boom"), "riot", "fallback")).toBe("fallback");
  });

  // Renamed in the API, a reason would silently read as the vaguer fallback.
  it("only lists reasons the API still sends", () => {
    const source = readFileSync(
      path.resolve(import.meta.dirname, "../../../../packages/api/src/gaming-accounts.ts"),
      "utf8",
    );
    expect([...gamingReasons.keys()].filter((reason) => !source.includes(`"${reason}"`))).toEqual(
      [],
    );
  });
});

it("reads the wait only from a refresh cooldown", () => {
  expect(
    refreshCooldownSeconds(refused({ reason: "REFRESH_COOLDOWN", retryAfterSeconds: 90 })),
  ).toBe(90);
  expect(refreshCooldownSeconds(refused({ reason: "GAMING_UNAVAILABLE" }))).toBeNull();
});
