import { describe, expect, it } from "vitest";
import type { ApiServices, Context } from "../context.js";
import { AppError, type ApiFailureObserver } from "../errors.js";
import { createWorkerRest } from "./server.js";

/**
 * What one REST failure answered with a 5xx logs, and that the answer survives a logger
 * that throws. `GET /api/v1/games` is public and reads the rate limiter before
 * any database query, so a limiter that rejects is a real failure through the
 * real app, with no database.
 */

const failure = {
  event: "api_failed",
  requestId: "request-1",
  procedure: "GET /api/v1/games",
  status: 500,
};
const internal = { error: { code: "INTERNAL_SERVER_ERROR", message: "Internal server error." } };

/** A deliberate non-Error rejection; the boundary must survive it. */
function thrownString(): Error {
  // SAFETY: the string is the runtime value under test.
  return "secret-string" as never;
}

function failingRequest(
  thrown: Error,
  observe: ApiFailureObserver,
  getSession: () => Promise<Context["session"]> = () => Promise.resolve(null),
) {
  // SAFETY: the public games read reaches the rate limiter before any other service,
  // so the rest of ApiServices is never touched.
  const services = Object.assign({} as ApiServices, {
    rateLimiter: { consume: () => Promise.reject(thrown) },
  });
  return createWorkerRest(
    getSession,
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

describe("deliberate REST refusals", () => {
  async function refuse(refusal: AppError) {
    const seen: { event: object; cause: unknown }[] = [];
    const response = await failingRequest(refusal, (event, cause) => seen.push({ event, cause }));
    return { response, seen };
  }

  it.each([500, 502, 503, 504])("reports a deliberate %d with its status", async (status) => {
    const refusal = new AppError("SERVICE_UNAVAILABLE", { status, message: "secret-message" });
    const { response, seen } = await refuse(refusal);

    expect(response.status).toBe(status);
    expect(seen).toEqual([{ event: { ...failure, error: "AppError", status }, cause: refusal }]);
    expect(JSON.stringify(seen[0].event)).not.toContain("secret");
  });

  it("stays silent for planned maintenance, a feature that is off and client errors", async () => {
    for (const refusal of [
      new AppError("SERVICE_UNAVAILABLE", {
        data: { reason: "writes-blocked", retryAfterSeconds: 60 },
      }),
      new AppError("NOT_IMPLEMENTED"),
      new AppError("FORBIDDEN"),
    ]) {
      const { response, seen } = await refuse(refusal);
      expect(response.status).toBe(refusal.status);
      expect(seen).toEqual([]);
    }
  });

  it("reports why the session lookup failed behind an unchanged 503", async () => {
    const cause = Object.assign(new TypeError("secret-session"), { code: "57014" });
    const seen: { event: object; cause: unknown }[] = [];
    const response = await failingRequest(
      new Error("unreached"),
      (event, reported) => seen.push({ event, cause: reported }),
      () => Promise.reject(cause),
    );

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      error: { code: "SERVICE_UNAVAILABLE", message: "Service unavailable." },
    });
    expect(seen).toHaveLength(1);
    expect(seen[0].cause).toBe(cause);
    expect(seen[0].event).toMatchObject({ error: "TypeError", code: "57014", status: 503 });
    expect(JSON.stringify(seen[0].event)).not.toContain("secret");
  });
});
