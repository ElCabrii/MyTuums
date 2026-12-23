import { createRequestDatabase } from "@my-tuums/db/request-database";
import { afterEach, expect, it, vi } from "vitest";
import { createAuth } from "./index.js";

/**
 * What an unexpected auth failure reports. Nothing listens on the port, so
 * every database read fails for real without a database.
 */
const origin = "https://mytuums.test";

function signIn(
  onRequestError?: (cause: unknown) => void,
  path = "email",
  body: Record<string, string> = { email: "planted@example.com", password: "planted-password" },
) {
  const auth = createAuth({
    db: createRequestDatabase("postgres://u:planted-password@127.0.0.1:1/none").db,
    origin,
    secret: "a-test-secret-of-at-least-32-characters",
    sendEmail: () => Promise.resolve(),
    rateLimitEnabled: false,
    rateLimitStorage: {
      get: () => Promise.resolve(null),
      set: () => Promise.resolve(),
      consume: () => Promise.resolve({ allowed: true, retryAfter: null }),
    },
    onRequestError,
  });
  return auth.handler(
    new Request(`${origin}/api/auth/sign-in/${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", origin },
      body: JSON.stringify(body),
    }),
  );
}

afterEach(() => {
  vi.restoreAllMocks();
});

it("hands the raw cause to the hook alone and keeps the answer content-free", async () => {
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
  const causes: unknown[] = [];
  const response = await signIn((cause) => causes.push(cause));

  expect(response.status).toBe(500);
  expect(await response.text()).not.toContain("planted");
  expect(causes).toHaveLength(1);
  expect(causes[0]).toMatchObject({ code: "ECONNREFUSED" });
  // The hook logs the event, so a bare one here would report each failure twice.
  expect(logged.mock.calls).not.toContainEqual([{ event: "auth_request_failed" }]);
  expect(JSON.stringify([logged.mock.calls, warned.mock.calls])).not.toContain("planted");
});

it("logs a refused request as a warning, because Workers Issues groups errors", async () => {
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  const warned = vi.spyOn(console, "warn").mockImplementation(() => {});

  // This instance configures no provider, which Better Auth logs at "error".
  expect((await signIn(undefined, "social", { provider: "google" })).status).toBe(404);
  expect(logged).not.toHaveBeenCalled();
  expect(warned.mock.calls).toEqual([
    [{ event: "auth_diagnostic", level: "warn", severity: "error" }],
  ]);
});

it("answers the same without the hook, or when the hook throws", async () => {
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  const plain = await signIn();
  expect(logged.mock.calls).toContainEqual([{ event: "auth_request_failed" }]);
  const throwing = await signIn(() => {
    throw new Error("reporter down");
  });
  expect([plain.status, throwing.status]).toEqual([500, 500]);
  expect(await throwing.text()).toBe(await plain.text());
});
