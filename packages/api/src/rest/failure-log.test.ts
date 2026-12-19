import { describe, expect, it } from "vitest";
import type { ApiServices } from "../context.js";
import type { ApiFailureEvent } from "../errors.js";
import { createWorkerRest } from "./server.js";

/**
 * What one unexpected REST failure logs, and that the answer survives a logger
 * that throws. `GET /api/v1/games` is public and reads the rate limiter before
 * any database query, so a limiter that rejects is a real failure through the
 * real app, with no database.
 */

const failure = { event: "api_failed", requestId: "request-1", procedure: "GET /api/v1/games" };
const internal = { error: { code: "INTERNAL_SERVER_ERROR", message: "Internal server error." } };

/** A deliberate non-Error rejection; the boundary must survive it. */
function thrownString(): Error {
  // SAFETY: the string is the runtime value under test.
  return "secret-string" as never;
}

function failingRequest(thrown: Error, observe: (event: ApiFailureEvent) => void) {
  // SAFETY: the public games read reaches the rate limiter before any other service,
  // so the rest of ApiServices is never touched.
  const services = Object.assign({} as ApiServices, {
    rateLimiter: { consume: () => Promise.reject(thrown) },
  });
  return createWorkerRest(
    () => Promise.resolve(null),
    () => Promise.reject(new Error("These routes mint no native session.")),
    services,
    observe,
  )(new Request("https://mytuums.test/api/v1/games"), "request-1");
}

function secretsError() {
  const error = new Error("secret-message");
  error.cause = new Error("secret-cause");
  Object.assign(error, { sql: "SELECT secret", params: ["secret-param"], code: "secret code" });
  return error;
}

describe("unexpected REST failures", () => {
  it("logs the class name and nothing else of the error, content-free", async () => {
    const events: object[] = [];
    const response = await failingRequest(secretsError(), (event) => events.push(event));

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual(internal);
    expect(events).toEqual([{ ...failure, error: "Error" }]);
    expect(JSON.stringify(events)).not.toContain("secret");
  });

  it("keeps a database SQLSTATE, directly or from the driver's wrapped cause", async () => {
    const direct: object[] = [];
    await failingRequest(Object.assign(new Error("synthetic"), { code: "23505" }), (event) =>
      direct.push(event),
    );
    expect(direct).toEqual([{ ...failure, error: "Error", code: "23505" }]);

    const wrapped: object[] = [];
    const driverError = Object.assign(new Error("duplicate key"), { code: "23505" });
    await failingRequest(new Error("Failed query", { cause: driverError }), (event) =>
      wrapped.push(event),
    );
    expect(wrapped).toEqual([{ ...failure, error: "Error", code: "23505" }]);
  });

  it("logs one content-free event for a thrown string", async () => {
    const events: object[] = [];
    const response = await failingRequest(thrownString(), (event) => events.push(event));

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual(internal);
    expect(events).toEqual([{ ...failure, error: "Error" }]);
    expect(JSON.stringify(events)).not.toContain("secret");
  });

  it("never lets a throwing logger change the response", async () => {
    const response = await failingRequest(new Error("distinctive"), () => {
      throw new Error("logger down");
    });

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual(internal);
  });
});
