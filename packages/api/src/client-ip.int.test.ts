import { auth, closeDb } from "./testing/runtime.js";
import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type RateLimiter } from "./rate-limit.js";
import { createRateLimiter } from "./testing/rate-limiter.js";
import { truncateAll } from "./testing/harness.js";
import { restRequest } from "./testing/rest.js";

beforeAll(truncateAll);
afterAll(async () => {
  await truncateAll();
  await closeDb();
});

function headers(ip: string, forwarded = "192.0.2.1, 203.0.113.1") {
  return new Headers({
    "content-type": "application/json",
    "x-mytuums-client-ip": ip,
    "x-forwarded-for": forwarded,
  });
}

describe("client IP rate-limit isolation", () => {
  it("keeps authentication budgets separate for visitors behind the same proxy", async () => {
    async function probe(ip: string, forwarded?: string) {
      return auth.handler(
        new Request("http://localhost:3001/api/auth/is-username-available", {
          method: "POST",
          headers: headers(ip, forwarded),
          body: JSON.stringify({ username: "securityreview" }),
        }),
      );
    }
    for (let i = 0; i < 10; i++) {
      expect((await probe("198.51.100.81")).status).toBe(200);
    }
    expect((await probe("198.51.100.81", "192.0.2.99, 203.0.113.1")).status).toBe(429);
    expect((await probe("198.51.100.82")).status).toBe(200);
  });

  it.each([
    ["198.51.100.81", "198.51.100.81", "198.51.100.82"],
    ["2001:db8:1:2::1", "2001:0db8:0001:0002:0:0:0:2", "2001:db8:1:3::1"],
    ["198.51.100.81", "::ffff:198.51.100.81", "198.51.100.82"],
  ])(
    "public reads preserve the budget for %s despite spoofed forwarding",
    async (first, same, other) => {
      // The real limiter, narrowed to one request per key, behind the real route middleware.
      const base = createRateLimiter();
      const rateLimiter: RateLimiter = {
        consume: (key) => base.consume(key, { name: "fixture", limit: 1, windowMs: 60_000 }),
      };
      const probe = (ip: string, forwarded?: string) =>
        restRequest(
          `/api/v1/posts/${randomUUID()}`,
          { headers: headers(ip, forwarded) },
          undefined,
          { rateLimiter },
        );
      expect((await probe(first)).status).toBe(404);
      expect((await probe(same, "192.0.2.99, 203.0.113.1")).status).toBe(429);
      expect((await probe(other)).status).toBe(404);
    },
  );
});
