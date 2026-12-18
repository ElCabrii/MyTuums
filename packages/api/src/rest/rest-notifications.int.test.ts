import { user } from "@my-tuums/db/schema";
import { eq } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { auth, appealToken, closeDb, db, webOrigin } from "../testing/runtime.js";
import {
  contextFor,
  createTestUser,
  seedPosts,
  setUserBan,
  testEmailSender,
  testMessageNotifier,
  testStorage,
  truncateAll,
  type TestUser,
} from "../testing/harness.js";
import { createLinkFetchTransport } from "../link-card-node.js";
import { api } from "../testing/api.js";
import {
  clearNotifications,
  deleteNotification,
  listNotifications,
  markNotificationsRead,
  unreadNotificationCount,
} from "../notifications.js";
import { pushStatus, subscribePush, unsubscribePush } from "../push.js";
import { createRateLimiter, RATE_LIMITS, type RateLimiter } from "../rate-limit.js";
import type { ApiServices, Context } from "../context.js";
import { createRestApp } from "./server.js";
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
 * response is parsed against its route schema and compared with the service
 * function the handler calls, so a dropped, added or mistyped field fails here.
 */

const app = createRestApp();
const linkTransport = createLinkFetchTransport();

const PUBLIC_KEY = `B${"a".repeat(86)}`;
const OTHER_KEY = `B${"b".repeat(86)}`;
const endpointFor = (tag: string) => `https://fcm.googleapis.com/fcm/send/${tag}`;

let rateLimiter: RateLimiter = createRateLimiter();

function services(overrides: Partial<ApiServices> = {}): ApiServices {
  return {
    db,
    webOrigin,
    appealToken,
    rateLimiter,
    storage: testStorage,
    videoUploads: null,
    videoJobs: null,
    linkTransport,
    emailSender: testEmailSender,
    messageNotifier: testMessageNotifier,
    writesBlocked: false,
    webPushPublicKey: PUBLIC_KEY,
    ...overrides,
  };
}

const getSession = (headers: Headers): Promise<Context["session"]> =>
  auth.api.getSession({ headers });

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
  if (testUser) headers.set("cookie", `better-auth.session_token=${testUser.sessionCookie}`);
  const init: RequestInit = { method: options.method ?? "GET", headers };
  if (options.body !== undefined || options.raw !== undefined) {
    headers.set("content-type", "application/json");
    init.body = options.raw ?? JSON.stringify(options.body);
  }
  return app.fetch(new Request(`https://mytuums.test${path}`, init), {
    services: services(options.services),
    getSession,
    observe: () => undefined,
    requestId: "rest-notifications-test-request-id",
  });
}

async function sendJson(path: string, options: SendOptions = {}, testUser?: TestUser) {
  const response = await send(path, options, testUser);
  // The response body is JSON by construction; the schemas below parse it.
  return { response, body: await response.json() };
}

/** The JSON wire form: dates become ISO strings exactly as the REST handler writes them. */
function wire<T>(value: T): T {
  // SAFETY: JSON.parse returns exactly the value JSON.stringify serialised, so
  // the generic T survives the round trip with dates written as ISO strings.
  return JSON.parse(JSON.stringify(value)) as T;
}

/** One notification row for `recipient` per post, likened by a fresh account. */
async function seedNotifications(recipient: TestUser, count: number) {
  const posts = await seedPosts(recipient.id, count);
  for (const post of posts) {
    const liker = await createTestUser();
    await api.post.like(contextFor(liker), { postId: post.id });
  }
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

describe("REST equals the service functions", () => {
  it("list: same page bodies across a cursor walk, dates as ISO", async () => {
    const viewer = await createTestUser();
    await seedNotifications(viewer, 5);

    const seen: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 3; page += 1) {
      const query = new URLSearchParams({ limit: "2" });
      if (cursor) query.set("cursor", cursor);
      const { response, body } = await sendJson(
        `/api/v1/notifications?${query.toString()}`,
        {},
        viewer,
      );
      expect(response.status).toBe(200);
      expect(notificationsPageSchema.safeParse(body).success).toBe(true);
      const parsed = notificationsPageSchema.parse(body);
      expect(parsed).toEqual(
        wire(await listNotifications(db, { viewerId: viewer.id, limit: 2, cursor })),
      );
      expect(parsed.items.every((item) => item.createdAt.endsWith("Z"))).toBe(true);
      seen.push(...parsed.items.map((item) => item.id));
      cursor = parsed.nextCursor ?? undefined;
      if (!cursor) break;
    }
    expect(seen).toHaveLength(5);
    expect(new Set(seen).size).toBe(5);
  });

  it("unread-count: same damped count as oRPC", async () => {
    const viewer = await createTestUser();
    await seedNotifications(viewer, 2);

    const { response, body } = await sendJson("/api/v1/notifications/unread-count", {}, viewer);
    expect(response.status).toBe(200);
    expect(notificationUnreadCountSchema.parse(body)).toEqual(
      wire(await unreadNotificationCount(db, viewer.id)),
    );
  });

  it("markRead: same result as oRPC on an identically seeded inbox", async () => {
    const first = await createTestUser();
    const second = await createTestUser();
    await seedNotifications(first, 1);
    await seedNotifications(second, 1);

    const orpc = await markNotificationsRead(db, first.id);
    const { response, body } = await sendJson(
      "/api/v1/notifications/read",
      { method: "PUT" },
      second,
    );
    expect(response.status).toBe(200);
    expect(notificationMarkReadResultSchema.parse(body)).toEqual(wire(orpc));
    expect(
      notificationUnreadCountSchema.parse(
        (await sendJson("/api/v1/notifications/unread-count", {}, second)).body,
      ).unreadCount,
    ).toBe(0);
  });

  it("delete: same result shape as oRPC for the caller's own row", async () => {
    const first = await createTestUser();
    const second = await createTestUser();
    await seedNotifications(first, 1);
    await seedNotifications(second, 1);

    const firstItem = (await listNotifications(db, { viewerId: first.id, limit: 20 })).items[0];
    const secondItem = (await listNotifications(db, { viewerId: second.id, limit: 20 })).items[0];
    const orpc = await deleteNotification(db, first.id, firstItem.id);
    const { response, body } = await sendJson(
      `/api/v1/notifications/${secondItem.id}`,
      { method: "DELETE" },
      second,
    );
    expect(response.status).toBe(200);
    expect(notificationDeleteResultSchema.parse(body)).toEqual({
      success: orpc.success,
      id: secondItem.id,
    });
  });

  it("clearAll: same deleted count as oRPC", async () => {
    const first = await createTestUser();
    const second = await createTestUser();
    await seedNotifications(first, 1);
    await seedNotifications(second, 1);

    const orpc = await clearNotifications(db, first.id);
    const { response, body } = await sendJson(
      "/api/v1/notifications",
      { method: "DELETE" },
      second,
    );
    expect(response.status).toBe(200);
    expect(notificationClearResultSchema.parse(body)).toEqual(wire(orpc));
  });

  it("push status/subscribe/unsubscribe: same bodies as oRPC", async () => {
    const first = await createTestUser();
    const second = await createTestUser();

    const orpcStatus = await pushStatus(db, {
      viewerId: first.id,
      sessionId: first.session.session.id,
      publicKey: PUBLIC_KEY,
    });
    const status = await sendJson("/api/v1/push/subscription", {}, first);
    expect(status.response.status).toBe(200);
    expect(pushStatusSchema.parse(status.body)).toEqual(wire(orpcStatus));

    const orpcSubscribe = await subscribePush(db, {
      userId: first.id,
      sessionId: first.session.session.id,
      publicKey: PUBLIC_KEY,
      endpoint: endpointFor("first"),
      applicationServerKey: PUBLIC_KEY,
    });
    const subscribe = await sendJson(
      "/api/v1/push/subscription",
      {
        method: "PUT",
        body: { endpoint: endpointFor("second"), applicationServerKey: PUBLIC_KEY },
      },
      second,
    );
    expect(subscribe.response.status).toBe(200);
    expect(pushSubscribeResultSchema.parse(subscribe.body)).toEqual(wire(orpcSubscribe));

    const orpcSecondStatus = await pushStatus(db, {
      viewerId: second.id,
      sessionId: second.session.session.id,
      publicKey: PUBLIC_KEY,
    });
    const secondStatus = await sendJson("/api/v1/push/subscription", {}, second);
    expect(pushStatusSchema.parse(secondStatus.body)).toEqual(wire(orpcSecondStatus));

    const orpcUnsubscribe = await unsubscribePush(db, first.session.session.id);
    const unsubscribe = await sendJson("/api/v1/push/subscription", { method: "DELETE" }, second);
    expect(unsubscribe.response.status).toBe(200);
    expect(pushUnsubscribeResultSchema.parse(unsubscribe.body)).toEqual(wire(orpcUnsubscribe));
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
