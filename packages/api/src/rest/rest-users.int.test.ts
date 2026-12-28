import { LEGAL_VERSION } from "@my-tuums/auth/rules";
import { follow, followRequest, user } from "@my-tuums/db/schema";
import { eq } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { closeDb, db, webOrigin } from "../testing/runtime.js";
import { createTestUser, setUserBan, truncateAll, type TestUser } from "../testing/harness.js";
import { fillProfile, restRequest } from "../testing/rest.js";
import { blockUser } from "../moderation.js";
import { followUser } from "../follow-lifecycle.js";
import { RATE_LIMITS, type RateLimiter } from "../rate-limit.js";
import { createRateLimiter } from "../testing/rate-limiter.js";
import type { ApiServices } from "../context.js";
import {
  followAcceptResultSchema,
  followCancelResultSchema,
  followListPageSchema,
  followRejectResultSchema,
  followRequestPageSchema,
  followResultSchema,
  meSchema,
  profileImageRemoveResultSchema,
  profileImageResultSchema,
  profileSchema,
  restErrorSchema,
} from "./contract.js";

/**
 * The REST account, users and follow surface end to end at the api boundary
 * (plan 005, account/users area): the contract, the shared middleware and the
 * handlers over the real `_test` database and Better Auth instance. Every
 * response is parsed against its route schema and compared with what the test
 * seeded — and a private field leaking onto a public route fails with it.
 */

// The suite's own budget: the 429 test spends it and later requests must see it spent.
let rateLimiter: RateLimiter = createRateLimiter();

type SendOptions = {
  method?: string;
  body?: unknown;
  form?: FormData;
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
  if (options.form) {
    init.body = options.form;
  } else if (options.body !== undefined) {
    headers.set("content-type", "application/json");
    init.body = JSON.stringify(options.body);
  }
  return restRequest(path, init, testUser, { rateLimiter, ...options.services });
}

async function sendJson<T = unknown>(
  path: string,
  options: SendOptions = {},
  testUser?: TestUser,
): Promise<{ response: Response; body: T }> {
  const response = await send(path, options, testUser);
  // SAFETY: the response body is JSON by construction; the generic names the
  // shape the caller's schemas parse.
  return { response, body: (await response.json()) as T };
}

/** The public card of an account with nothing on its profile. */
function publicCard({ session }: TestUser) {
  const { id, name, username, createdAt } = session.user;
  return {
    id,
    name,
    username,
    displayUsername: username,
    image: null,
    bio: null,
    bannerImage: null,
    createdAt: createdAt.toISOString(),
    isPrivate: false,
  };
}

/** Every page of a list, two rows at a time. */
async function walk<Item>(
  path: string,
  account: TestUser,
  schema: z.ZodType<{ items: Item[]; nextCursor: string | null }>,
): Promise<Item[][]> {
  const pages: Item[][] = [];
  let cursor: string | null = null;
  do {
    const query = new URLSearchParams({ limit: "2", ...(cursor && { cursor }) });
    const { response, body } = await sendJson(`${path}?${query.toString()}`, {}, account);
    expect(response.status, path).toBe(200);
    const page = schema.parse(body);
    pages.push(page.items);
    cursor = page.nextCursor;
  } while (cursor);
  return pages;
}

/** Five accounts a second apart, oldest first, and the pages a newest-first walk shows. */
async function fiveInOrder() {
  const people = await Promise.all(
    Array.from({ length: 5 }, async (_, index) => ({
      id: (await createTestUser()).id,
      createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)),
    })),
  );
  const newestFirst = people.map(({ id, createdAt }) => [id, createdAt.toISOString()]).reverse();
  return {
    people,
    pages: [newestFirst.slice(0, 2), newestFirst.slice(2, 4), newestFirst.slice(4)],
  };
}

/**
 * A real PNG header — signature AND a 256x128 IHDR — followed by padding.
 * `acceptImage` reads dimensions, so a positive fixture needs a parseable
 * header, not just a magic number.
 */
const PNG_BODY = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x80,
]);

function pngFile(name = "avatar.png"): File {
  const bytes = new Uint8Array(PNG_BODY.length + 64);
  bytes.set(PNG_BODY);
  return new File([bytes], name, { type: "image/png" });
}

/** A multipart body carrying the two files an image upload takes. */
function imageForm(files: { original?: File; display?: File } = {}): FormData {
  const form = new FormData();
  form.set("original", files.original ?? pngFile("original.png"));
  form.set("display", files.display ?? pngFile("display.png"));
  return form;
}

/** The twelve routes, with a valid body/param so only the gate under test refuses. */
function allRoutes(): Array<{ path: string; method: string; form?: () => FormData }> {
  return [
    { path: "/api/v1/me", method: "GET" },
    { path: "/api/v1/users/someone", method: "GET" },
    { path: "/api/v1/me/images/avatar", method: "PUT", form: imageForm },
    { path: "/api/v1/me/images/avatar", method: "DELETE" },
    { path: `/api/v1/users/${randomUUID()}/follow`, method: "PUT" },
    { path: `/api/v1/users/${randomUUID()}/follow`, method: "DELETE" },
    { path: "/api/v1/users/someone/followers", method: "GET" },
    { path: "/api/v1/users/someone/following", method: "GET" },
    { path: "/api/v1/me/follow-requests", method: "GET" },
    { path: `/api/v1/me/follow-requests/${randomUUID()}/accept`, method: "PUT" },
    { path: `/api/v1/me/follow-requests/${randomUUID()}`, method: "DELETE" },
    { path: `/api/v1/users/${randomUUID()}/follow-request`, method: "DELETE" },
  ];
}

/** Every write route, for maintenance and CSRF, with a valid body where one is read. */
function writeRoutes(): Array<{ path: string; method: string; form?: () => FormData }> {
  return allRoutes().filter((route) => route.method !== "GET");
}

beforeEach(async () => {
  // Each test gets its own budget, so the 429 test cannot poison the rest.
  rateLimiter = createRateLimiter();
  await truncateAll();
});

afterAll(closeDb);

describe("auth and gates", () => {
  it("answers 401 UNAUTHORIZED on all twelve routes when signed out", async () => {
    for (const route of allRoutes()) {
      const { response, body } = await sendJson(route.path, {
        method: route.method,
        form: route.form?.(),
      });
      expect(response.status, `${route.method} ${route.path}`).toBe(401);
      expect(restErrorSchema.parse(body).error.code).toBe("UNAUTHORIZED");
    }
  });

  it("answers 403 FORBIDDEN to a banned account on all twelve routes", async () => {
    const member = await createTestUser();
    await setUserBan(member.id, { reason: "test", expiresAt: new Date(Date.now() + 60_000) });
    for (const route of allRoutes()) {
      const { response, body } = await sendJson(
        route.path,
        { method: route.method, form: route.form?.() },
        member,
      );
      expect(response.status, `${route.method} ${route.path}`).toBe(403);
      expect(restErrorSchema.parse(body).error.code).toBe("FORBIDDEN");
    }
  });

  it("answers 403 FORBIDDEN when legal consent is stale", async () => {
    const member = await createTestUser();
    await db.update(user).set({ legalVersion: "2000-01-01" }).where(eq(user.id, member.id));
    for (const route of allRoutes()) {
      const { response, body } = await sendJson(
        route.path,
        { method: route.method, form: route.form?.() },
        member,
      );
      expect(response.status, `${route.method} ${route.path}`).toBe(403);
      expect(restErrorSchema.parse(body).error.code).toBe("FORBIDDEN");
    }
  });

  it("answers 403 FORBIDDEN when onboarding is incomplete", async () => {
    const member = await createTestUser();
    await db.update(user).set({ dateOfBirth: null }).where(eq(user.id, member.id));
    for (const route of allRoutes()) {
      const { response, body } = await sendJson(
        route.path,
        { method: route.method, form: route.form?.() },
        member,
      );
      expect(response.status, `${route.method} ${route.path}`).toBe(403);
      expect(restErrorSchema.parse(body).error.code).toBe("FORBIDDEN");
    }
  });
});

describe("accounts and follows", () => {
  it("me: the whole session user, private fields included", async () => {
    const member = await createTestUser({ name: "Alice Example" });

    const { response, body } = await sendJson<object>("/api/v1/me", {}, member);
    expect(response.status).toBe(200);

    meSchema.parse(body);
    const { email, updatedAt, legalAcceptedAt } = member.session.user;
    expect(body).toEqual({
      ...publicCard(member),
      name: "Alice Example",
      email,
      emailVerified: true,
      updatedAt: updatedAt.toISOString(),
      role: "user",
      banned: false,
      banReason: null,
      banExpires: null,
      twoFactorEnabled: false,
      lastLoginMethod: null,
      dateOfBirth: "1995-01-01T00:00:00.000Z",
      imageOriginal: null,
      bannerImageOriginal: null,
      themePreference: null,
      localePreference: null,
      legalAcceptedAt: legalAcceptedAt?.toISOString(),
      legalVersion: LEGAL_VERSION,
    });

    const signedOut = await sendJson("/api/v1/me");
    expect(signedOut.response.status).toBe(401);
  });

  it("profile: the public card, the counts and the viewer's own state", async () => {
    const target = await createTestUser({ username: "profiletarget", name: "Target" });
    const viewer = await createTestUser();
    await followUser(db, viewer.id, target.id);

    const { response, body } = await sendJson(
      `/api/v1/users/${target.session.user.username!}`,
      {},
      viewer,
    );
    expect(response.status).toBe(200);
    expect(profileSchema.parse(body)).toEqual({
      ...publicCard(target),
      name: "Target",
      username: "profiletarget",
      followerCount: 1,
      followingCount: 0,
      viewerIsFollowing: true,
      hasRequested: false,
      suspended: false,
      badges: [],
    });
  });

  it("upload: multipart replaces the slot under the caller's own media path", async () => {
    const member = await createTestUser();
    const { response, body } = await sendJson(
      "/api/v1/me/images/avatar",
      { method: "PUT", form: imageForm() },
      member,
    );
    expect(response.status).toBe(200);
    const result = profileImageResultSchema.parse(body);

    const uuid = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
    expect(result.kind).toBe("avatar");
    expect(result.url).toMatch(new RegExp(`^/media/avatars/${member.id}/${uuid}\\.png$`));
    expect(result.originalUrl).toBe(result.url.replace(/\.png$/, ".orig.png"));

    const [row] = await db
      .select({ image: user.image, imageOriginal: user.imageOriginal })
      .from(user)
      .where(eq(user.id, member.id));
    expect(row).toEqual({ image: result.url, imageOriginal: result.originalUrl });
  });

  it("remove: clears the slot", async () => {
    const member = await createTestUser();
    await sendJson("/api/v1/me/images/avatar", { method: "PUT", form: imageForm() }, member);

    const rest = await sendJson("/api/v1/me/images/avatar", { method: "DELETE" }, member);
    expect(rest.response.status).toBe(200);
    expect(profileImageRemoveResultSchema.parse(rest.body)).toEqual({ kind: "avatar", url: null });
    const [row] = await db
      .select({ image: user.image, imageOriginal: user.imageOriginal })
      .from(user)
      .where(eq(user.id, member.id));
    expect(row).toEqual({ image: null, imageOriginal: null });
  });

  it("follows and unfollows a public account", async () => {
    const [actor, target] = await Promise.all([createTestUser(), createTestUser()]);
    for (const [method, followerCount, viewerIsFollowing] of [
      ["PUT", 1, true],
      ["DELETE", 0, false],
    ] as const) {
      const { response, body } = await sendJson(
        `/api/v1/users/${target.id}/follow`,
        { method },
        actor,
      );
      expect(response.status).toBe(200);
      expect(followResultSchema.parse(body), method).toEqual({
        userId: target.id,
        followerCount,
        viewerIsFollowing,
        requested: false,
      });
    }
  });

  it("a private account becomes a request, which is cancelled, accepted or rejected", async () => {
    const [requester, target] = await Promise.all([createTestUser(), createTestUser()]);
    await db.update(user).set({ isPrivate: true }).where(eq(user.id, target.id));

    const restRequest = await sendJson(
      `/api/v1/users/${target.id}/follow`,
      { method: "PUT" },
      requester,
    );
    expect(followResultSchema.parse(restRequest.body)).toEqual({
      userId: target.id,
      followerCount: 0,
      viewerIsFollowing: false,
      requested: true,
    });

    const restCancel = await sendJson(
      `/api/v1/users/${target.id}/follow-request`,
      { method: "DELETE" },
      requester,
    );
    expect(followCancelResultSchema.parse(restCancel.body)).toEqual({
      userId: target.id,
      cancelled: true,
    });

    // Request again, then accept on the target.
    await sendJson(`/api/v1/users/${target.id}/follow`, { method: "PUT" }, requester);

    const restAccept = await sendJson(
      `/api/v1/me/follow-requests/${requester.id}/accept`,
      { method: "PUT" },
      target,
    );
    expect(followAcceptResultSchema.parse(restAccept.body)).toEqual({
      userId: requester.id,
      followerCount: 1,
      viewerIsFollowing: false,
    });

    // A fresh pending request the target rejects.
    const restRejectRequester = await createTestUser();
    await sendJson(`/api/v1/users/${target.id}/follow`, { method: "PUT" }, restRejectRequester);

    const restReject = await sendJson(
      `/api/v1/me/follow-requests/${restRejectRequester.id}`,
      { method: "DELETE" },
      target,
    );
    expect(followRejectResultSchema.parse(restReject.body)).toEqual({
      userId: restRejectRequester.id,
      rejected: true,
    });
  });

  it("followers and following: newest first across a cursor walk", async () => {
    const hub = await createTestUser({ username: "followhub" });
    const viewer = await createTestUser();
    const [followers, following] = [await fiveInOrder(), await fiveInOrder()];
    await db.insert(follow).values([
      ...followers.people.map(({ id, createdAt }) => ({
        followerId: id,
        followingId: hub.id,
        createdAt,
      })),
      ...following.people.map(({ id, createdAt }) => ({
        followerId: hub.id,
        followingId: id,
        createdAt,
      })),
    ]);

    for (const [side, { pages }] of Object.entries({ followers, following })) {
      const walked = await walk(`/api/v1/users/followhub/${side}`, viewer, followListPageSchema);
      expect(
        walked.map((page) => page.map(({ id, followedAt }) => [id, followedAt])),
        side,
      ).toEqual(pages);
    }
  });

  it("follow requests: newest first across a cursor walk", async () => {
    const hub = await createTestUser({ username: "requesthub" });
    await db.update(user).set({ isPrivate: true }).where(eq(user.id, hub.id));
    const { people, pages } = await fiveInOrder();
    await db
      .insert(followRequest)
      .values(
        people.map(({ id, createdAt }) => ({ requesterId: id, targetId: hub.id, createdAt })),
      );

    const walked = await walk("/api/v1/me/follow-requests", hub, followRequestPageSchema);
    expect(walked.map((page) => page.map(({ id, requestedAt }) => [id, requestedAt]))).toEqual(
      pages,
    );
  });

  it("a follower, a followed account and a follow request carry every field of the contract", async () => {
    const [hub, friend, requester] = [
      await createTestUser({ username: "shapehub" }),
      await createTestUser({ name: "Friend" }),
      await createTestUser({ name: "Requester" }),
    ];
    const { profile: friendProfile } = await fillProfile(friend);
    const { profile: requesterProfile } = await fillProfile(requester);
    const [followerSince, followedSince, requestedAt] = [1, 2, 3].map(
      (day) => new Date(Date.UTC(2026, 0, day)),
    );
    await db.insert(follow).values([
      { followerId: friend.id, followingId: hub.id, createdAt: followerSince },
      { followerId: hub.id, followingId: friend.id, createdAt: followedSince },
    ]);
    await db
      .insert(followRequest)
      .values({ requesterId: requester.id, targetId: hub.id, createdAt: requestedAt });

    const followed = { ...friendProfile, viewerIsFollowing: true, hasRequested: false };
    for (const [path, item] of [
      ["users/shapehub/followers", { ...followed, followedAt: followerSince.toISOString() }],
      ["users/shapehub/following", { ...followed, followedAt: followedSince.toISOString() }],
      [
        "me/follow-requests",
        {
          ...requesterProfile,
          viewerIsFollowing: false,
          hasRequested: false,
          requestedAt: requestedAt.toISOString(),
        },
      ],
    ] as const) {
      const { body } = await sendJson(`/api/v1/${path}`, {}, hub);
      expect(body, path).toEqual({ items: [item], nextCursor: null });
    }
  });
});

describe("privacy and visibility", () => {
  it("a private account is locked for a non-follower", async () => {
    const target = await createTestUser({ username: "privateaccount" });
    const viewer = await createTestUser();
    await db.update(user).set({ isPrivate: true }).where(eq(user.id, target.id));
    await followUser(db, viewer.id, target.id); // a request, not an edge

    const profile = await sendJson(`/api/v1/users/${target.session.user.username!}`, {}, viewer);
    expect(profileSchema.parse(profile.body)).toEqual({
      ...publicCard(target),
      isPrivate: true,
      followerCount: 0,
      followingCount: 0,
      viewerIsFollowing: false,
      hasRequested: true,
      suspended: false,
      badges: [],
    });

    for (const side of ["followers", "following"] as const) {
      const rest = await sendJson(
        `/api/v1/users/${target.session.user.username!}/${side}`,
        {},
        viewer,
      );
      expect(followListPageSchema.parse(rest.body), side).toEqual({ items: [], nextCursor: null });
    }
  });

  it("a blocked pair is NOT_FOUND on the profile and the graph", async () => {
    const target = await createTestUser({ username: "blockedtarget" });
    const viewer = await createTestUser();
    await blockUser(db, viewer.id, target.id);

    const profile = await sendJson(`/api/v1/users/${target.session.user.username!}`, {}, viewer);
    expect(profile.response.status).toBe(404);
    expect(restErrorSchema.parse(profile.body).error.code).toBe("NOT_FOUND");

    const followers = await sendJson(
      `/api/v1/users/${target.session.user.username!}/followers`,
      {},
      viewer,
    );
    expect(followers.response.status).toBe(404);
    expect(restErrorSchema.parse(followers.body).error.code).toBe("NOT_FOUND");
  });

  it("a banned account resolves to a stub that shows only its handle", async () => {
    const target = await createTestUser({ username: "bannedtarget", name: "Banned Person" });
    await db.update(user).set({ bio: "hidden", isPrivate: true }).where(eq(user.id, target.id));
    await setUserBan(target.id, { reason: "test", expiresAt: null });
    const viewer = await createTestUser();

    const rest = await sendJson(`/api/v1/users/${target.session.user.username!}`, {}, viewer);
    expect(rest.response.status).toBe(200);
    expect(profileSchema.parse(rest.body)).toEqual({
      ...publicCard(target),
      name: "bannedtarget",
      isPrivate: true,
      followerCount: 0,
      followingCount: 0,
      viewerIsFollowing: false,
      hasRequested: false,
      suspended: true,
      badges: [],
    });
  });

  it("never leaks a private field on the profile or the list endpoints", async () => {
    const hub = await createTestUser({ username: "leakhub" });
    const follower = await createTestUser({ username: "leakfollower" });
    await followUser(db, follower.id, hub.id);

    const requestHub = await createTestUser({ username: "leakrequesthub" });
    await db.update(user).set({ isPrivate: true }).where(eq(user.id, requestHub.id));
    const requester = await createTestUser({ username: "leakrequester" });
    await followUser(db, requester.id, requestHub.id);

    const viewer = await createTestUser();

    const profileRaw = (
      await sendJson<object>(`/api/v1/users/${hub.session.user.username!}`, {}, viewer)
    ).body;
    const profile = profileSchema.parse(profileRaw);
    expect(Object.keys(profileRaw).sort()).toEqual(
      [
        "id",
        "name",
        "username",
        "displayUsername",
        "image",
        "bio",
        "bannerImage",
        "createdAt",
        "isPrivate",
        "followerCount",
        "followingCount",
        "viewerIsFollowing",
        "hasRequested",
        "suspended",
        "badges",
      ].sort(),
    );

    const followersRaw = (
      await sendJson<{ items: object[] }>(
        `/api/v1/users/${hub.session.user.username!}/followers`,
        {},
        viewer,
      )
    ).body;
    const followers = followListPageSchema.parse(followersRaw);
    const requestPageRaw = (
      await sendJson<{ items: object[] }>("/api/v1/me/follow-requests", {}, requestHub)
    ).body;
    const requestPage = followRequestPageSchema.parse(requestPageRaw);
    expect(requestPage.items[0].id).toBe(requester.id);

    const publicKeys = [
      "id",
      "name",
      "username",
      "displayUsername",
      "image",
      "bio",
      "bannerImage",
      "createdAt",
      "isPrivate",
    ];
    expect(Object.keys(followersRaw.items[0]).sort()).toEqual(
      [...publicKeys, "followedAt", "viewerIsFollowing", "hasRequested"].sort(),
    );
    expect(Object.keys(requestPageRaw.items[0]).sort()).toEqual(
      [...publicKeys, "requestedAt", "viewerIsFollowing", "hasRequested"].sort(),
    );

    for (const item of [profile, ...followers.items, ...requestPage.items]) {
      for (const field of [
        "email",
        "emailVerified",
        "role",
        "banned",
        "banReason",
        "banExpires",
        "twoFactorEnabled",
        "lastLoginMethod",
        "dateOfBirth",
        "legalAcceptedAt",
        "legalVersion",
        "themePreference",
        "localePreference",
      ]) {
        expect(item, field).not.toHaveProperty(field);
      }
    }
  });
});

describe("maintenance, CSRF, image rejection, NUL and rate limiting", () => {
  it("answers 503 to every write in maintenance mode while reads still work", async () => {
    const member = await createTestUser();
    for (const route of writeRoutes()) {
      const { response, body } = await sendJson(
        route.path,
        { method: route.method, form: route.form?.(), services: { writesBlocked: true } },
        member,
      );
      expect(response.status, `${route.method} ${route.path}`).toBe(503);
      expect(restErrorSchema.parse(body).error.code).toBe("SERVICE_UNAVAILABLE");
    }
    for (const path of [
      "/api/v1/me",
      `/api/v1/users/${member.session.user.username!}`,
      `/api/v1/users/${member.session.user.username!}/followers`,
      "/api/v1/me/follow-requests",
    ]) {
      expect((await sendJson(path, {}, member)).response.status, path).toBe(200);
    }
  });

  it("refuses a cross-origin cookie write on the multipart upload and every other write", async () => {
    const member = await createTestUser();
    for (const route of writeRoutes()) {
      // SAFETY: each entry is a complete header map; the two literals differ only in key.
      for (const headers of [
        { origin: "https://evil.example" },
        { "sec-fetch-site": "cross-site" },
      ] as Array<Record<string, string>>) {
        const { response, body } = await sendJson(
          route.path,
          { method: route.method, form: route.form?.(), headers },
          member,
        );
        expect(response.status, `${route.method} ${route.path}`).toBe(403);
        expect(restErrorSchema.parse(body).error.code).toBe("FORBIDDEN");
      }
    }

    // Our own origin is the one a real browser form comes from.
    const ownOrigin = await sendJson(
      "/api/v1/me/images/avatar",
      { method: "PUT", form: imageForm(), headers: { origin: webOrigin } },
      member,
    );
    expect(ownOrigin.response.status).toBe(200);
  });

  it("rejects an image whose bytes are not what it claims with the shared refusal", async () => {
    const member = await createTestUser();

    const notAnImage = await sendJson(
      "/api/v1/me/images/avatar",
      {
        method: "PUT",
        form: imageForm({
          display: new File([new Uint8Array([1, 2, 3])], "fake.png", { type: "image/png" }),
        }),
      },
      member,
    );
    expect(notAnImage.response.status).toBe(400);
    const notAnImageBody = restErrorSchema.parse(notAnImage.body);
    expect(notAnImageBody.error.code).toBe("BAD_REQUEST");
    expect(notAnImageBody.error.message).toBe("That file doesn't look like an image.");

    const wrongType = await sendJson(
      "/api/v1/me/images/avatar",
      {
        method: "PUT",
        form: imageForm({
          display: new File([pngFile()], "claimed.jpg", { type: "image/jpeg" }),
        }),
      },
      member,
    );
    expect(wrongType.response.status).toBe(400);
    expect(restErrorSchema.parse(wrongType.body).error.code).toBe("BAD_REQUEST");
  });

  it("refuses a NUL in the query, path params and a follow id with 400", async () => {
    const member = await createTestUser();

    const query = await sendJson("/api/v1/me/follow-requests?cursor=%00", {}, member);
    expect(query.response.status).toBe(400);
    expect(restErrorSchema.parse(query.body).error.code).toBe("BAD_REQUEST");

    const username = await sendJson("/api/v1/users/vi%00tima", {}, member);
    expect(username.response.status).toBe(400);
    expect(restErrorSchema.parse(username.body).error.code).toBe("BAD_REQUEST");

    const followId = await sendJson(
      `/api/v1/users/${randomUUID()}%00/follow`,
      { method: "PUT" },
      member,
    );
    expect(followId.response.status).toBe(400);
    expect(restErrorSchema.parse(followId.body).error.code).toBe("BAD_REQUEST");
  });

  it("answers 429 once the upload budget is spent", async () => {
    const member = await createTestUser();
    for (let i = 0; i < RATE_LIMITS.upload.limit; i += 1) {
      const response = await send("/api/v1/me/images/avatar", { method: "DELETE" }, member);
      expect(response.status, `delete ${i}`).toBe(200);
    }
    const { response, body } = await sendJson(
      "/api/v1/me/images/avatar",
      { method: "DELETE" },
      member,
    );
    expect(response.status).toBe(429);
    const parsed = restErrorSchema.parse(body);
    expect(parsed.error.code).toBe("TOO_MANY_REQUESTS");
    const details = z.object({ retryAfterSeconds: z.number() }).parse(parsed.error.details);
    expect(details.retryAfterSeconds).toBeGreaterThan(0);

    // Uploads share the one namespace: the multipart route is refused too.
    const upload = await sendJson(
      "/api/v1/me/images/avatar",
      { method: "PUT", form: imageForm() },
      member,
    );
    expect(upload.response.status).toBe(429);
  });
});
