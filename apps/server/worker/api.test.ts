import { expect, it } from "vitest";
import type { ApiServices, Context } from "@my-tuums/api/cloudflare-app-pg";
import type { PgDatabase } from "@my-tuums/db/pg";
import { ORPCError } from "@orpc/server";
import { createWorkerApiPg, type ApiFailureEvent } from "./api.js";

const webOrigin = "https://preview.example.test";
const getSession = (): Promise<Context["session"]> => Promise.resolve(null);

/** `moderation.appealOpen` is the one procedure that needs no session. */
function api(
  verify: ApiServices["appealToken"]["verify"],
  observe: (event: ApiFailureEvent) => void,
) {
  const services: ApiServices = {
    // SAFETY: appealOpen never queries on the paths these tests take — `verify`
    // rejects or the input is refused before any database call.
    db: {} as PgDatabase,
    rateLimiter: {
      consume: () => Promise.resolve({ allowed: true, remaining: 1, retryAfterSeconds: 0 }),
    },
    storage: null,
    videoUploads: null,
    videoJobs: null,
    linkTransport: {
      lookup: () => Promise.reject(new Error("External requests are outside this fixture.")),
      fetch: () => Promise.reject(new Error("External requests are outside this fixture.")),
    },
    emailSender: { send: () => Promise.resolve() },
    messageNotifier: null,
    webOrigin,
    appealToken: { sign: () => Promise.reject(new Error("unused")), verify },
  };
  return createWorkerApiPg(getSession, services, observe);
}

function request(input: { token?: string } = { token: "synthetic-token" }) {
  return new Request(new URL("/rpc/moderation/appealOpen", webOrigin), {
    method: "POST",
    headers: { "x-csrf-token": "orpc", "content-type": "application/json" },
    body: JSON.stringify({ json: { reason: "This removal is wrong.", ...input }, meta: [] }),
  });
}

const failure = { event: "api_failed", requestId: "request-1", procedure: "moderation.appealOpen" };

function secretsError() {
  const error = new Error("secret-message");
  error.cause = new Error("secret-cause");
  Object.assign(error, { sql: "SELECT secret", params: ["secret-param"], code: "secret code" });
  return error;
}

it("logs one content-free api_failed event per unexpected error", async () => {
  const events: object[] = [];
  const response = await api(
    () => Promise.reject(secretsError()),
    (event) => events.push(event),
  )(request(), "request-1");

  expect(response?.status).toBe(500);
  expect(events).toEqual([{ ...failure, error: "Error" }]);
  expect(JSON.stringify(events)).not.toContain("secret");
});

it("keeps only a database-shaped error code", async () => {
  const events: object[] = [];
  await api(
    () => Promise.reject(Object.assign(new Error("synthetic"), { code: "23505" })),
    (event) => events.push(event),
  )(request(), "request-1");

  expect(events).toEqual([{ ...failure, error: "Error", code: "23505" }]);
});

it("does not log an expected error", async () => {
  const events: object[] = [];
  const response = await api(
    () => Promise.reject(new Error("unused")),
    (event) => events.push(event),
  )(request({}), "request-1");

  expect(response?.status).toBe(400);
  expect(events).toEqual([]);
});

/** A deliberate non-Error rejection; the boundary must survive it. */
function thrownString(): Error {
  // SAFETY: the string is the runtime value under test.
  return "secret-string" as never;
}

it("logs one event for a thrown string", async () => {
  const events: object[] = [];
  const response = await api(
    () => Promise.reject(thrownString()),
    (event) => events.push(event),
  )(request(), "request-1");

  expect(response?.status).toBe(500);
  expect(events).toEqual([{ ...failure, error: "Error" }]);
  expect(JSON.stringify(events)).not.toContain("secret");
});

it("never lets a throwing logger change the response", async () => {
  // A distinctive public message shows which error was answered.
  const failing = () =>
    Promise.reject(new ORPCError("INTERNAL_SERVER_ERROR", { message: "distinctive" }));
  const baseline = await api(failing, () => {})(request(), "request-1");
  const logged = await api(failing, () => {
    throw new Error("logger down");
  })(request(), "request-1");

  expect(logged?.status).toBe(baseline?.status);
  const text = await logged?.text();
  expect(text).toBe(await baseline?.text());
  expect(text).toContain("distinctive");
});

it("does not report an oRPC code as a database code", async () => {
  const events: object[] = [];
  await api(
    () => Promise.reject(new ORPCError("INTERNAL_SERVER_ERROR")),
    (event) => events.push(event),
  )(request(), "request-1");

  expect(events).toEqual([{ ...failure, error: "ORPCError" }]);
});
