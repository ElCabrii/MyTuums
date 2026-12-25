import { LEGAL_CONSENT_REQUIRED_MESSAGE, ONBOARDING_REQUIRED_MESSAGE } from "@my-tuums/auth/rules";
import { post, user } from "@my-tuums/db/schema";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { RATE_LIMITS } from "../rate-limit.js";
import { createRateLimiter } from "../testing/rate-limiter.js";
import { createTestUser, freshSessionFor, seedPosts, truncateAll } from "../testing/harness.js";
import { formRequest, restRequest } from "../testing/rest.js";
import { closeDb, db } from "../testing/runtime.js";
import { gamingRoutes } from "./gaming/contract.js";
import { messageRoutes } from "./messages/contract.js";
import { moderationRoutes } from "./moderation/contract.js";
import { postRoutes } from "./posts/contract.js";
import { videoRoutes } from "./videos/contract.js";

/**
 * The account gates and rate-limit middleware, over the route families whose
 * own suites do not sweep them (users, notifications, search and games sweep
 * theirs in place). A gate is per route, so a route that forgets one is the
 * failure these catch.
 */

beforeEach(truncateAll);
afterAll(async () => {
  await truncateAll();
  await closeDb();
});

const routes = [
  ...postRoutes,
  ...messageRoutes,
  ...moderationRoutes,
  ...videoRoutes,
  ...gamingRoutes,
].filter(
  // Excluded because they have no gates: a banned account cannot sign in to appeal.
  (route) => route.operationId !== "openAppeal" && route.operationId !== "checkAppeal",
);

function concretePath(path: string) {
  return path.replace(/\{(\w+)\}/g, (_match, name: string) => {
    if (name === "feed") return "global";
    if (name === "targetType") return "post";
    return randomUUID();
  });
}

async function everyRouteRefuses(
  account: Awaited<ReturnType<typeof freshSessionFor>>,
  message: string,
) {
  for (const route of routes) {
    const response = await restRequest(
      concretePath(route.path),
      { method: route.method.toUpperCase() },
      account,
    );
    expect(response.status, `${route.method} ${route.path}`).toBe(403);
    expect(await response.json(), `${route.method} ${route.path}`).toMatchObject({
      error: { code: "FORBIDDEN", message },
    });
  }
}

describe("account gates", () => {
  it("every route refuses a session whose account has no current legal consent", async () => {
    const account = await createTestUser();
    await db
      .update(user)
      .set({ legalAcceptedAt: null, legalVersion: null })
      .where(eq(user.id, account.id));
    await everyRouteRefuses(await freshSessionFor(account), LEGAL_CONSENT_REQUIRED_MESSAGE);
  });

  it("every route refuses a session whose account never finished onboarding", async () => {
    const account = await createTestUser();
    await db.update(user).set({ dateOfBirth: null }).where(eq(user.id, account.id));
    await everyRouteRefuses(await freshSessionFor(account), ONBOARDING_REQUIRED_MESSAGE);
  });
});

describe("rate limiting", () => {
  const publish = (
    content: string,
    account?: Awaited<ReturnType<typeof createTestUser>>,
    limiter = createRateLimiter(),
  ) => restRequest("/api/v1/posts", formRequest({ content }), account, { rateLimiter: limiter });

  it("does not publish when asynchronous admission storage is unavailable", async () => {
    const actor = await createTestUser();
    const response = await restRequest(
      "/api/v1/posts",
      formRequest({ content: "must not publish" }),
      actor,
      {
        rateLimiter: { consume: () => Promise.reject(new Error("synthetic admission outage")) },
      },
    );
    expect(response.ok).toBe(false);
    expect(
      await db.select({ id: post.id }).from(post).where(eq(post.authorId, actor.id)),
    ).toHaveLength(0);
  });

  it("keys signed-in callers on the account, and the 429 carries a positive retryAfterSeconds", async () => {
    const [alice, bob] = await Promise.all([createTestUser(), createTestUser()]);
    const limiter = createRateLimiter();
    for (let i = 0; i < RATE_LIMITS.write.limit; i += 1) {
      expect((await publish(`alice ${i}`, alice, limiter)).status).toBe(200);
    }

    const refused = await publish("one too many", alice, limiter);
    expect(refused.status).toBe(429);
    const body = z
      .object({
        error: z.object({
          code: z.string(),
          details: z.object({ retryAfterSeconds: z.number() }),
        }),
      })
      .parse(await refused.json());
    expect(body.error.code).toBe("TOO_MANY_REQUESTS");
    expect(body.error.details.retryAfterSeconds).toBeGreaterThan(0);

    // A different identity is a different bucket.
    expect((await publish("bob's turn", bob, limiter)).status).toBe(200);
  }, 20_000);

  it("keeps follow and like in separate namespaces, so mass-follow spam cannot lock out liking", async () => {
    const [actor, target, author] = await Promise.all([
      createTestUser(),
      createTestUser(),
      createTestUser(),
    ]);
    const [victimPost] = await seedPosts(author.id, 1);
    const limiter = createRateLimiter();
    const follow = () =>
      restRequest(`/api/v1/users/${target.id}/follow`, { method: "PUT" }, actor, {
        rateLimiter: limiter,
      });

    await Promise.all(Array.from({ length: RATE_LIMITS.follow.limit }, follow));
    const denied = await follow();
    expect(denied.status).toBe(429);
    expect(await denied.json()).toMatchObject({ error: { code: "TOO_MANY_REQUESTS" } });

    const liked = await restRequest(
      `/api/v1/posts/${victimPost.id}/likes`,
      { method: "PUT" },
      actor,
      {
        rateLimiter: limiter,
      },
    );
    expect(liked.status).toBe(200);
    expect(await liked.json()).toMatchObject({ viewerHasLiked: true });
  }, 20_000);

  it("runs auth before the limiter: anonymous callers never consume budget", async () => {
    const limiter = createRateLimiter();
    for (let i = 0; i < RATE_LIMITS.write.limit + 5; i += 1) {
      const response = await publish("nope", undefined, limiter);
      expect(response.status).toBe(401);
    }

    // Had any anonymous attempt reached the limiter, this would now be a 429.
    const signedIn = await createTestUser();
    expect((await publish("hello", signedIn, limiter)).status).toBe(200);
  }, 20_000);
});
