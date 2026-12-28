import {
  moderationAction,
  notification,
  notificationLastSeen,
  post,
  postAttachment,
  user,
} from "@my-tuums/db/schema";
import { eq } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { closeDb, db } from "../testing/runtime.js";
import {
  contextFor,
  createTestUser,
  nextMillisecond,
  seedPosts,
  setUserBan,
  truncateAll,
  type TestUser,
} from "../testing/harness.js";
import { fillProfile, restRequest } from "../testing/rest.js";
import { api } from "../testing/api.js";
import { RATE_LIMITS, type RateLimiter } from "../rate-limit.js";
import { createRateLimiter } from "../testing/rate-limiter.js";
import type { ApiServices } from "../context.js";
import {
  notificationClearResultSchema,
  notificationDeleteResultSchema,
  notificationMarkReadResultSchema,
  notificationUnreadCountSchema,
  notificationsPageSchema,
  pushStatusSchema,
  pushSubscribeResultSchema,
  pushUnsubscribeResultSchema,
  restErrorSchema,
} from "./contract.js";

/**
 * The REST notifications and push surface end to end at the api boundary
 * (plan 005, notifications area): the contract, the shared middleware and the
 * handlers over the real `_test` database and Better Auth instance. Every
 * response is parsed against its route schema and compared with the rows the
 * test seeded.
 */

const PUBLIC_KEY = `B${"a".repeat(86)}`;
const OTHER_KEY = `B${"b".repeat(86)}`;
const endpointFor = (tag: string) => `https://fcm.googleapis.com/fcm/send/${tag}`;

// The suite's own budget: the 429 test spends it and later requests must see it spent.
let rateLimiter: RateLimiter = createRateLimiter();

type SendOptions = {
  method?: string;
  body?: unknown;
  /** Sent verbatim as a JSON body, for a payload that is not valid JSON. */
  raw?: string;
  headers?: Record<string, string>;
  services?: Partial<ApiServices>;
};

async function send(
  path: string,
  options: SendOptions = {},
  testUser?: TestUser,
): Promise<Response> {
  const headers = new Headers(options.headers);
  const init: RequestInit = { method: options.method ?? "GET", headers };
  if (options.body !== undefined || options.raw !== undefined) {
    headers.set("content-type", "application/json");
    init.body = options.raw ?? JSON.stringify(options.body);
  }
  return restRequest(path, init, testUser, {
    rateLimiter,
    webPushPublicKey: PUBLIC_KEY,
    ...options.services,
  });
}

async function sendJson(path: string, options: SendOptions = {}, testUser?: TestUser) {
  const response = await send(path, options, testUser);
  // The response body is JSON by construction; the schemas below parse it.
  return { response, body: await response.json() };
}

/** One like of `recipient`'s own posts per notification, each by a fresh account, oldest first. */
async function seedNotifications(recipient: TestUser, count: number) {
  const likes = [];
  for (const { id: postId } of await seedPosts(recipient.id, count)) {
    const liker = await createTestUser();
    await nextMillisecond();
    await api.post.like(contextFor(liker), { postId });
    likes.push({ type: "like", read: false, postId, actor: { id: liker.id }, action: null });
  }
  return likes;
}

/** Every write route, with a body where the route validates one. */
function writeRoutes(): Array<{ path: string; method: string; body?: unknown }> {
  return [
    { path: "/api/v1/notifications/read", method: "PUT" },
    { path: `/api/v1/notifications/${randomUUID()}`, method: "DELETE" },
    { path: "/api/v1/notifications", method: "DELETE" },
    {
      path: "/api/v1/push/subscription",
      method: "PUT",
      body: { endpoint: endpointFor("write"), applicationServerKey: PUBLIC_KEY },
    },
    { path: "/api/v1/push/subscription", method: "DELETE" },
  ];
}

/** The eight routes, with a valid body/param so only the gate under test refuses. */
function allRoutes(): Array<{ path: string; method: string; body?: unknown }> {
  return [
    { path: "/api/v1/notifications", method: "GET" },
    { path: "/api/v1/notifications/unread-count", method: "GET" },
    { path: "/api/v1/notifications/read", method: "PUT" },
    { path: `/api/v1/notifications/${randomUUID()}`, method: "DELETE" },
    { path: "/api/v1/notifications", method: "DELETE" },
    { path: "/api/v1/push/subscription", method: "GET" },
    {
      path: "/api/v1/push/subscription",
      method: "PUT",
      body: { endpoint: endpointFor("gates"), applicationServerKey: PUBLIC_KEY },
    },
    { path: "/api/v1/push/subscription", method: "DELETE" },
  ];
}

beforeEach(async () => {
  // Each test gets its own budget, so the 429 test cannot poison the rest.
  rateLimiter = createRateLimiter();
  await truncateAll();
});

afterAll(closeDb);

describe("auth and gates", () => {
  it("answers 401 UNAUTHORIZED on all eight routes when signed out", async () => {
    for (const route of allRoutes()) {
      const { response, body } = await sendJson(route.path, route);
      expect(response.status, route.path).toBe(401);
      expect(restErrorSchema.parse(body).error.code).toBe("UNAUTHORIZED");
    }
  });

  it("answers 403 FORBIDDEN to a banned account on all eight routes", async () => {
    const member = await createTestUser();
    await setUserBan(member.id, { reason: "test", expiresAt: new Date(Date.now() + 60_000) });
    for (const route of allRoutes()) {
      const { response, body } = await sendJson(route.path, route, member);
      expect(response.status, route.path).toBe(403);
      expect(restErrorSchema.parse(body).error.code).toBe("FORBIDDEN");
    }
  });

  it("answers 403 FORBIDDEN when legal consent is stale", async () => {
    const member = await createTestUser();
    await db.update(user).set({ legalVersion: "2000-01-01" }).where(eq(user.id, member.id));
    for (const route of allRoutes()) {
      const { response, body } = await sendJson(route.path, route, member);
      expect(response.status, route.path).toBe(403);
      expect(restErrorSchema.parse(body).error.code).toBe("FORBIDDEN");
    }
  });

  it("answers 403 FORBIDDEN when onboarding is incomplete", async () => {
    const member = await createTestUser();
    await db.update(user).set({ dateOfBirth: null }).where(eq(user.id, member.id));
    for (const route of allRoutes()) {
      const { response, body } = await sendJson(route.path, route, member);
      expect(response.status, route.path).toBe(403);
      expect(restErrorSchema.parse(body).error.code).toBe("FORBIDDEN");
    }
  });
});

describe("reads and writes", () => {
  const list = async (viewer: TestUser, query = "") => {
    const { response, body } = await sendJson(`/api/v1/notifications${query}`, {}, viewer);
    expect(response.status).toBe(200);
    return notificationsPageSchema.parse(body);
  };
  const unread = async (viewer: TestUser) => {
    const { response, body } = await sendJson("/api/v1/notifications/unread-count", {}, viewer);
    expect(response.status).toBe(200);
    notificationUnreadCountSchema.parse(body);
    return body;
  };

  it("lists newest first across a cursor walk, dates as ISO", async () => {
    const viewer = await createTestUser();
    const newestFirst = (await seedNotifications(viewer, 5)).reverse();

    let cursor: string | undefined;
    for (let page = 0; page < 3; page += 1) {
      const query = new URLSearchParams({ limit: "2" });
      if (cursor) query.set("cursor", cursor);
      const parsed = await list(viewer, `?${query.toString()}`);
      expect(parsed.items).toMatchObject(newestFirst.slice(page * 2, page * 2 + 2));
      expect(parsed.items.every((item) => item.createdAt.endsWith("Z"))).toBe(true);
      cursor = parsed.nextCursor ?? undefined;
    }
    expect(cursor).toBeUndefined();
  });

  it("a notification carries every field of the contract", async () => {
    const [viewer, liker] = [await createTestUser(), await createTestUser()];
    const { card } = await fillProfile(liker);
    const [likedPost, deletedPost] = await seedPosts(viewer.id, 2);
    const image = {
      id: randomUUID(),
      position: 1,
      contentType: "image/png",
      byteSize: 12,
      width: 3,
      height: 4,
    };
    const url = `/media/posts/${image.id}.png`;
    await db.insert(postAttachment).values({ ...image, postId: likedPost.id, mediaPath: url });
    const [{ content }] = await db
      .update(post)
      .set({ content: "liked" })
      .where(eq(post.id, likedPost.id))
      .returning();
    const deletedAt = new Date(Date.now() - 60_000);
    await db.update(post).set({ deletedAt }).where(eq(post.id, deletedPost.id));

    // Newest first: the like is unread, the two moderation notices before it are read.
    const [likedAt, postNoticeAt, userNoticeAt] = [1, 2, 3].map(
      (minutes) => new Date(Date.now() - minutes * 60_000),
    );
    await db.insert(notificationLastSeen).values({ recipientId: viewer.id, seenAt: postNoticeAt });
    const [postRemoved, suspended] = await db
      .insert(moderationAction)
      .values([
        { action: "post_removed", targetType: "post", targetId: deletedPost.id, reason: "spam" },
        { action: "user_suspended", targetType: "user", targetId: viewer.id, reason: "cool off" },
      ])
      .returning();
    const [like, postNotice, userNotice] = await db
      .insert(notification)
      .values([
        {
          recipientId: viewer.id,
          type: "like",
          actorId: liker.id,
          postId: likedPost.id,
          createdAt: likedAt,
        },
        {
          recipientId: viewer.id,
          type: "moderation",
          actionId: postRemoved.id,
          createdAt: postNoticeAt,
        },
        {
          recipientId: viewer.id,
          type: "moderation",
          actionId: suspended.id,
          createdAt: userNoticeAt,
        },
      ])
      .returning();

    const notice = {
      type: "moderation",
      read: true,
      postId: null,
      postContent: null,
      postAttachments: [],
      actor: null,
    };
    expect(await list(viewer)).toEqual({
      items: [
        {
          id: like.id,
          type: "like",
          read: false,
          createdAt: likedAt.toISOString(),
          postId: likedPost.id,
          postContent: content,
          postAttachments: [{ ...image, url }],
          actor: card,
          action: null,
          targetPostDeletedAt: null,
        },
        {
          ...notice,
          id: postNotice.id,
          createdAt: postNoticeAt.toISOString(),
          action: {
            code: "post_removed",
            reason: "spam",
            targetType: "post",
            targetPostId: deletedPost.id,
            targetUserId: null,
          },
          targetPostDeletedAt: deletedAt.toISOString(),
        },
        {
          ...notice,
          id: userNotice.id,
          createdAt: userNoticeAt.toISOString(),
          action: {
            code: "user_suspended",
            reason: "cool off",
            targetType: "user",
            targetPostId: null,
            targetUserId: viewer.id,
          },
          targetPostDeletedAt: null,
        },
      ],
      nextCursor: null,
    });
  });

  it("counts the unread rows, and marking them read brings the count to 0", async () => {
    const viewer = await createTestUser();
    await seedNotifications(viewer, 2);
    expect(await unread(viewer)).toEqual({ unreadCount: 2 });

    const { response, body } = await sendJson(
      "/api/v1/notifications/read",
      { method: "PUT" },
      viewer,
    );
    expect(response.status).toBe(200);
    expect(notificationMarkReadResultSchema.parse(body)).toEqual({ read: 2 });
    expect(await unread(viewer)).toEqual({ unreadCount: 0 });
  });

  it("deletes the caller's own row and leaves the other", async () => {
    const viewer = await createTestUser();
    const [older] = await seedNotifications(viewer, 2);
    const [{ id }] = (await list(viewer)).items;

    const { response, body } = await sendJson(
      `/api/v1/notifications/${id}`,
      { method: "DELETE" },
      viewer,
    );
    expect(response.status).toBe(200);
    expect(notificationDeleteResultSchema.parse(body)).toEqual({ success: true, id });
    expect((await list(viewer)).items).toMatchObject([older]);
  });

  it("clears every row of the caller, and nobody else's", async () => {
    const [viewer, other] = [await createTestUser(), await createTestUser()];
    await seedNotifications(viewer, 2);
    const kept = await seedNotifications(other, 1);

    const { response, body } = await sendJson(
      "/api/v1/notifications",
      { method: "DELETE" },
      viewer,
    );
    expect(response.status).toBe(200);
    expect(notificationClearResultSchema.parse(body)).toEqual({ deletedCount: 2 });
    expect((await list(viewer)).items).toEqual([]);
    expect((await list(other)).items).toMatchObject(kept);
  });

  it("subscribes and unsubscribes this browser, and the status follows", async () => {
    const viewer = await createTestUser();
    const path = "/api/v1/push/subscription";
    const status = async () => {
      const { response, body } = await sendJson(path, {}, viewer);
      expect(response.status).toBe(200);
      return pushStatusSchema.parse(body);
    };
    expect(await status()).toEqual({ publicKey: PUBLIC_KEY, endpoint: null });

    const endpoint = endpointFor("mine");
    const subscribe = await sendJson(
      path,
      { method: "PUT", body: { endpoint, applicationServerKey: PUBLIC_KEY } },
      viewer,
    );
    expect(subscribe.response.status).toBe(200);
    expect(pushSubscribeResultSchema.parse(subscribe.body)).toEqual({ enabled: true });
    expect(await status()).toEqual({ publicKey: PUBLIC_KEY, endpoint });

    const unsubscribe = await sendJson(path, { method: "DELETE" }, viewer);
    expect(unsubscribe.response.status).toBe(200);
    expect(pushUnsubscribeResultSchema.parse(unsubscribe.body)).toEqual({ enabled: false });
    expect(await status()).toEqual({ publicKey: PUBLIC_KEY, endpoint: null });
  });
});

describe("push belongs to one login session", () => {
  it("a second session cannot see or overwrite the first session's endpoint", async () => {
    const first = await createTestUser();
    const second = await createTestUser();
    const firstEndpoint = endpointFor("owner-first");
    const secondEndpoint = endpointFor("owner-second");

    const subscribe = (testUser: TestUser, endpoint: string) =>
      sendJson(
        "/api/v1/push/subscription",
        { method: "PUT", body: { endpoint, applicationServerKey: PUBLIC_KEY } },
        testUser,
      );

    expect((await subscribe(first, firstEndpoint)).response.status).toBe(200);

    const steal = await subscribe(second, firstEndpoint);
    expect(steal.response.status).toBe(409);
    expect(restErrorSchema.parse(steal.body).error.code).toBe("CONFLICT");

    expect((await subscribe(second, secondEndpoint)).response.status).toBe(200);

    // Session B leaving leaves session A's device registered.
    expect(
      (await sendJson("/api/v1/push/subscription", { method: "DELETE" }, second)).response.status,
    ).toBe(200);
    expect(
      pushStatusSchema.parse((await sendJson("/api/v1/push/subscription", {}, first)).body),
    ).toEqual({ publicKey: PUBLIC_KEY, endpoint: firstEndpoint });
    expect(
      pushStatusSchema.parse((await sendJson("/api/v1/push/subscription", {}, second)).body),
    ).toEqual({ publicKey: PUBLIC_KEY, endpoint: null });
  });

  it("refuses to subscribe when push is disabled or the VAPID key is mismatched", async () => {
    const member = await createTestUser();
    const disabled = await sendJson(
      "/api/v1/push/subscription",
      {
        method: "PUT",
        body: { endpoint: endpointFor("disabled"), applicationServerKey: PUBLIC_KEY },
        services: { webPushPublicKey: undefined },
      },
      member,
    );
    expect(disabled.response.status).toBe(412);
    expect(restErrorSchema.parse(disabled.body).error.code).toBe("PRECONDITION_FAILED");

    const mismatch = await sendJson(
      "/api/v1/push/subscription",
      {
        method: "PUT",
        body: { endpoint: endpointFor("mismatch"), applicationServerKey: OTHER_KEY },
      },
      member,
    );
    expect(mismatch.response.status).toBe(412);
    expect(restErrorSchema.parse(mismatch.body).error.code).toBe("PRECONDITION_FAILED");
  });
});

describe("maintenance, CSRF, NUL and rate limiting", () => {
  it("answers 503 to every write in maintenance mode while reads still work", async () => {
    const member = await createTestUser();
    for (const route of writeRoutes()) {
      const { response, body } = await sendJson(
        route.path,
        { ...route, services: { writesBlocked: true } },
        member,
      );
      expect(response.status, route.path).toBe(503);
      expect(restErrorSchema.parse(body).error.code).toBe("SERVICE_UNAVAILABLE");
    }
    const read = await sendJson("/api/v1/notifications", {}, member);
    expect(read.response.status).toBe(200);
  });

  it("answers 403 to a cross-origin cookie write on every write route", async () => {
    const member = await createTestUser();
    for (const route of writeRoutes()) {
      const foreignOrigin = await sendJson(
        route.path,
        { ...route, headers: { origin: "https://evil.example" } },
        member,
      );
      expect(foreignOrigin.response.status, route.path).toBe(403);
      expect(restErrorSchema.parse(foreignOrigin.body).error.code).toBe("FORBIDDEN");

      const crossSite = await sendJson(
        route.path,
        { ...route, headers: { "sec-fetch-site": "cross-site" } },
        member,
      );
      expect(crossSite.response.status, route.path).toBe(403);
      expect(restErrorSchema.parse(crossSite.body).error.code).toBe("FORBIDDEN");
    }
  });

  it("refuses a NUL in the query, body and params with 400", async () => {
    const member = await createTestUser();

    const query = await sendJson("/api/v1/notifications?cursor=%00", {}, member);
    expect(query.response.status).toBe(400);
    expect(restErrorSchema.parse(query.body).error.code).toBe("BAD_REQUEST");

    const body = await sendJson(
      "/api/v1/push/subscription",
      {
        method: "PUT",
        body: { endpoint: `${endpointFor("nul")}\u0000`, applicationServerKey: PUBLIC_KEY },
      },
      member,
    );
    expect(body.response.status).toBe(400);
    expect(restErrorSchema.parse(body.body).error.code).toBe("BAD_REQUEST");

    const params = await sendJson("/api/v1/notifications/%00", { method: "DELETE" }, member);
    expect(params.response.status).toBe(400);
    expect(restErrorSchema.parse(params.body).error.code).toBe("BAD_REQUEST");
  });

  it("answers a malformed JSON body with the REST error envelope", async () => {
    const member = await createTestUser();
    const { response, body } = await sendJson(
      "/api/v1/push/subscription",
      { method: "PUT", raw: '{"endpoint":' },
      member,
    );
    expect(response.status).toBe(400);
    expect(restErrorSchema.parse(body).error.code).toBe("BAD_REQUEST");
  });

  it("answers 429 once the notification write budget is spent", async () => {
    const member = await createTestUser();
    for (let i = 0; i < RATE_LIMITS.markRead.limit; i += 1) {
      const response = await send("/api/v1/notifications/read", { method: "PUT" }, member);
      expect(response.status).toBe(200);
    }
    const { response, body } = await sendJson(
      "/api/v1/notifications/read",
      { method: "PUT" },
      member,
    );
    expect(response.status).toBe(429);
    const parsed = restErrorSchema.parse(body);
    expect(parsed.error.code).toBe("TOO_MANY_REQUESTS");
    const details = z.object({ retryAfterSeconds: z.number() }).parse(parsed.error.details);
    expect(details.retryAfterSeconds).toBeGreaterThan(0);

    // All notification writes share the one namespace, push included.
    const push = await sendJson("/api/v1/push/subscription", { method: "DELETE" }, member);
    expect(push.response.status).toBe(429);
  });
});
