import { user } from "@my-tuums/db/schema";
import { call } from "@orpc/server";
import { eq } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { auth, appealToken, closeDb, db, webOrigin } from "../testing/runtime.js";
import {
  contextFor,
  createTestUser,
  setUserBan,
  testEmailSender,
  testMessageNotifier,
  testStorage,
  truncateAll,
  type TestUser,
} from "../testing/harness.js";
import { createLinkFetchTransport } from "../link-card-node.js";
import { appRouter } from "../router.js";
import { blockUser } from "../moderation.js";
import { followUser } from "../follow-lifecycle.js";
import { listFollowRequests } from "../users.js";
import { createRateLimiter, RATE_LIMITS, type RateLimiter } from "../rate-limit.js";
import type { ApiServices, Context } from "../context.js";
import { createRestApp } from "./server.js";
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
 * response is parsed against its route schema and compared with the oRPC
 * procedure or service it mirrors, so a dropped, added or mistyped field fails
 * here — and a private field leaking onto a public route fails with it.
 */

const app = createRestApp();
const linkTransport = createLinkFetchTransport();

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
    ...overrides,
  };
}

const getSession = (headers: Headers): Promise<Context["session"]> =>
  auth.api.getSession({ headers });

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
  if (testUser) headers.set("cookie", `better-auth.session_token=${testUser.sessionCookie}`);
  const init: RequestInit = { method: options.method ?? "GET", headers };
  if (options.form) {
    init.body = options.form;
  } else if (options.body !== undefined) {
    headers.set("content-type", "application/json");
    init.body = JSON.stringify(options.body);
  }
  return app.fetch(new Request(`https://mytuums.test${path}`, init), {
    services: services(options.services),
    getSession,
    observe: () => undefined,
    requestId: "rest-users-test-request-id",
  });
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

/** The JSON wire form: dates become ISO strings exactly as the REST handlers write them. */
function wire<T>(value: T): T {
  // SAFETY: JSON.parse returns exactly the value JSON.stringify serialised, so
  // the generic T survives the round trip with dates written as ISO strings.
  return JSON.parse(JSON.stringify(value)) as T;
}

/** Everything but `userId`, so two pairs of accounts can be compared. */
function withoutUserId<T extends { userId: string }>(value: T): Omit<T, "userId"> {
  const copy: Partial<T> = { ...value };
  delete copy.userId;
  // SAFETY: deleting the one required key leaves exactly Omit<T, "userId">.
  return copy as Omit<T, "userId">;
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

/** A multipart body carrying the two files `user.uploadImage` took. */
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

describe("REST equals oRPC", () => {
  it("me: the same session user oRPC returns, private fields included", async () => {
    const member = await createTestUser({ name: "Alice Example" });

    const { response, body } = await sendJson<object>("/api/v1/me", {}, member);
    expect(response.status).toBe(200);

    const parsed = meSchema.parse(body);
    expect(parsed).toEqual(
      wire(await call(appRouter.me, undefined, { context: contextFor(member) })),
    );
    expect(Object.keys(body).sort()).toEqual(
      [
        "id",
        "name",
        "email",
        "emailVerified",
        "image",
        "createdAt",
        "updatedAt",
        "username",
        "displayUsername",
        "role",
        "banned",
        "banReason",
        "banExpires",
        "twoFactorEnabled",
        "lastLoginMethod",
        "dateOfBirth",
        "bio",
        "bannerImage",
        "imageOriginal",
        "bannerImageOriginal",
        "themePreference",
        "localePreference",
        "legalAcceptedAt",
        "legalVersion",
        "isPrivate",
      ].sort(),
    );
    expect(parsed.email).toBe(member.session.user.email);
    expect(parsed.createdAt).toBe(member.session.user.createdAt.toISOString());

    const signedOut = await sendJson("/api/v1/me");
    expect(signedOut.response.status).toBe(401);
  });

  it("profile: the same projection oRPC returns", async () => {
    const target = await createTestUser({ username: "profiletarget", name: "Target" });
    const viewer = await createTestUser();
    await followUser(db, viewer.id, target.id);

    const { response, body } = await sendJson(
      `/api/v1/users/${target.session.user.username!}`,
      {},
      viewer,
    );
    expect(response.status).toBe(200);
    expect(profileSchema.parse(body)).toEqual(
      wire(
        await call(
          appRouter.user.byUsername,
          { username: target.session.user.username! },
          { context: contextFor(viewer) },
        ),
      ),
    );
  });

  it("upload: multipart replaces the slot and equals the oRPC service result", async () => {
    const [restUser, orpcUser] = await Promise.all([createTestUser(), createTestUser()]);

    const rest = await sendJson(
      "/api/v1/me/images/avatar",
      { method: "PUT", form: imageForm() },
      restUser,
    );
    expect(rest.response.status).toBe(200);
    const restResult = profileImageResultSchema.parse(rest.body);

    const orpc = await call(
      appRouter.user.uploadImage,
      { kind: "avatar", original: pngFile("original.png"), display: pngFile("display.png") },
      { context: contextFor(orpcUser) },
    );

    // Media paths embed the owner id and a fresh uuid; normalise both sides.
    const normalize = (url: string, userId: string) =>
      url
        .replace(userId, "<user>")
        .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/, "<id>");
    expect({
      kind: restResult.kind,
      url: normalize(restResult.url, restUser.id),
      originalUrl: normalize(restResult.originalUrl, restUser.id),
    }).toEqual({
      kind: orpc.kind,
      url: normalize(orpc.url, orpcUser.id),
      originalUrl: normalize(orpc.originalUrl, orpcUser.id),
    });

    const [row] = await db
      .select({ image: user.image, imageOriginal: user.imageOriginal })
      .from(user)
      .where(eq(user.id, restUser.id));
    expect(row).toEqual({ image: restResult.url, imageOriginal: restResult.originalUrl });
  });

  it("remove: the same cleared slot oRPC returns", async () => {
    const [restUser, orpcUser] = await Promise.all([createTestUser(), createTestUser()]);
    await sendJson("/api/v1/me/images/avatar", { method: "PUT", form: imageForm() }, restUser);
    await call(
      appRouter.user.uploadImage,
      { kind: "avatar", original: pngFile(), display: pngFile() },
      { context: contextFor(orpcUser) },
    );

    const rest = await sendJson("/api/v1/me/images/avatar", { method: "DELETE" }, restUser);
    expect(rest.response.status).toBe(200);
    expect(profileImageRemoveResultSchema.parse(rest.body)).toEqual(
      wire(
        await call(
          appRouter.user.removeImage,
          { kind: "avatar" },
          { context: contextFor(orpcUser) },
        ),
      ),
    );
    expect(profileImageRemoveResultSchema.parse(rest.body)).toEqual({ kind: "avatar", url: null });
  });

  it("follow and unfollow a public account: the same result as oRPC", async () => {
    const [restActor, restTarget, orpcActor, orpcTarget] = await Promise.all([
      createTestUser(),
      createTestUser(),
      createTestUser(),
      createTestUser(),
    ]);

    const restFollow = await sendJson(
      `/api/v1/users/${restTarget.id}/follow`,
      { method: "PUT" },
      restActor,
    );
    expect(restFollow.response.status).toBe(200);
    const restFollowed = followResultSchema.parse(restFollow.body);
    expect(restFollowed.userId).toBe(restTarget.id);
    expect(withoutUserId(restFollowed)).toEqual(
      withoutUserId(
        wire(
          await call(
            appRouter.user.follow,
            { userId: orpcTarget.id },
            { context: contextFor(orpcActor) },
          ),
        ),
      ),
    );

    const restUnfollow = await sendJson(
      `/api/v1/users/${restTarget.id}/follow`,
      { method: "DELETE" },
      restActor,
    );
    expect(restUnfollow.response.status).toBe(200);
    const restUnfollowed = followResultSchema.parse(restUnfollow.body);
    expect(restUnfollowed.userId).toBe(restTarget.id);
    expect(withoutUserId(restUnfollowed)).toEqual(
      withoutUserId(
        wire(
          await call(
            appRouter.user.unfollow,
            { userId: orpcTarget.id },
            { context: contextFor(orpcActor) },
          ),
        ),
      ),
    );
  });

  it("a private account becomes a request, then cancel, accept and reject match oRPC", async () => {
    const [requester, target, orpcRequester, orpcTarget] = await Promise.all([
      createTestUser(),
      createTestUser(),
      createTestUser(),
      createTestUser(),
    ]);
    await db.update(user).set({ isPrivate: true }).where(eq(user.id, target.id));
    await db.update(user).set({ isPrivate: true }).where(eq(user.id, orpcTarget.id));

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
    expect(withoutUserId(followResultSchema.parse(restRequest.body))).toEqual(
      withoutUserId(
        wire(
          await call(
            appRouter.user.follow,
            { userId: orpcTarget.id },
            { context: contextFor(orpcRequester) },
          ),
        ),
      ),
    );

    const restCancel = await sendJson(
      `/api/v1/users/${target.id}/follow-request`,
      { method: "DELETE" },
      requester,
    );
    expect(followCancelResultSchema.parse(restCancel.body)).toEqual({
      userId: target.id,
      cancelled: true,
    });
    expect(withoutUserId(followCancelResultSchema.parse(restCancel.body))).toEqual(
      withoutUserId(
        wire(
          await call(
            appRouter.user.followRequest.cancel,
            { targetId: orpcTarget.id },
            { context: contextFor(orpcRequester) },
          ),
        ),
      ),
    );

    // Request again, then accept on the target.
    await sendJson(`/api/v1/users/${target.id}/follow`, { method: "PUT" }, requester);
    await call(
      appRouter.user.follow,
      { userId: orpcTarget.id },
      { context: contextFor(orpcRequester) },
    );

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
    expect(withoutUserId(followAcceptResultSchema.parse(restAccept.body))).toEqual(
      withoutUserId(
        wire(
          await call(
            appRouter.user.followRequest.accept,
            { requesterId: orpcRequester.id },
            { context: contextFor(orpcTarget) },
          ),
        ),
      ),
    );

    // A fresh pending request the target rejects.
    const restRejectRequester = await createTestUser();
    const orpcRejectRequester = await createTestUser();
    await sendJson(`/api/v1/users/${target.id}/follow`, { method: "PUT" }, restRejectRequester);
    await call(
      appRouter.user.follow,
      { userId: orpcTarget.id },
      { context: contextFor(orpcRejectRequester) },
    );

    const restReject = await sendJson(
      `/api/v1/me/follow-requests/${restRejectRequester.id}`,
      { method: "DELETE" },
      target,
    );
    expect(followRejectResultSchema.parse(restReject.body)).toEqual({
      userId: restRejectRequester.id,
      rejected: true,
    });
    expect(withoutUserId(followRejectResultSchema.parse(restReject.body))).toEqual(
      withoutUserId(
        wire(
          await call(
            appRouter.user.followRequest.reject,
            { requesterId: orpcRejectRequester.id },
            { context: contextFor(orpcTarget) },
          ),
        ),
      ),
    );
  });

  it("followers and following: the same pages across a cursor walk", async () => {
    const hub = await createTestUser({ username: "followhub" });
    const fan = await createTestUser({ username: "followfan" });
    const followers = await Promise.all(Array.from({ length: 5 }, () => createTestUser()));
    const followed = await Promise.all(Array.from({ length: 5 }, () => createTestUser()));
    for (const follower of followers) await followUser(db, follower.id, hub.id);
    for (const target of followed) await followUser(db, fan.id, target.id);

    const viewer = await createTestUser();

    for (const [side, username] of [
      ["followers", hub.session.user.username!],
      ["following", fan.session.user.username!],
    ] as const) {
      let cursor: string | undefined;
      let pages = 0;
      do {
        const query = new URLSearchParams({ limit: "2" });
        if (cursor) query.set("cursor", cursor);
        const rest = await sendJson(
          `/api/v1/users/${username}/${side}?${query.toString()}`,
          {},
          viewer,
        );
        expect(rest.response.status, `${side} ${cursor ?? "first"}`).toBe(200);
        const parsed = followListPageSchema.parse(rest.body);
        const orpc =
          side === "followers"
            ? await call(
                appRouter.user.followers,
                { username, cursor, limit: 2 },
                { context: contextFor(viewer) },
              )
            : await call(
                appRouter.user.following,
                { username, cursor, limit: 2 },
                { context: contextFor(viewer) },
              );
        expect(parsed, `${side} ${cursor ?? "first"}`).toEqual(wire(orpc));
        cursor = parsed.nextCursor ?? undefined;
        pages += 1;
      } while (cursor);
      expect(pages, side).toBeGreaterThan(1);
    }
  });

  it("follow requests: the same inbox pages across a cursor walk", async () => {
    const hub = await createTestUser({ username: "requesthub" });
    await db.update(user).set({ isPrivate: true }).where(eq(user.id, hub.id));
    const requesters = await Promise.all(Array.from({ length: 5 }, () => createTestUser()));
    for (const requester of requesters) await followUser(db, requester.id, hub.id);

    let cursor: string | undefined;
    let pages = 0;
    do {
      const query = new URLSearchParams({ limit: "2" });
      if (cursor) query.set("cursor", cursor);
      const rest = await sendJson(`/api/v1/me/follow-requests?${query.toString()}`, {}, hub);
      expect(rest.response.status).toBe(200);
      const parsed = followRequestPageSchema.parse(rest.body);
      const orpc = await call(
        appRouter.user.followRequest.list,
        { cursor, limit: 2 },
        { context: contextFor(hub) },
      );
      expect(parsed).toEqual(wire(orpc));
      cursor = parsed.nextCursor ?? undefined;
      pages += 1;
    } while (cursor);
    expect(pages).toBeGreaterThan(1);
  });
});

describe("privacy and visibility", () => {
  it("a private account is locked for a non-follower exactly as oRPC serves it", async () => {
    const target = await createTestUser({ username: "privateaccount" });
    const viewer = await createTestUser();
    await db.update(user).set({ isPrivate: true }).where(eq(user.id, target.id));
    await followUser(db, viewer.id, target.id); // a request, not an edge

    const profile = await sendJson(`/api/v1/users/${target.session.user.username!}`, {}, viewer);
    expect(profileSchema.parse(profile.body).isPrivate).toBe(true);
    expect(profileSchema.parse(profile.body)).toEqual(
      wire(
        await call(
          appRouter.user.byUsername,
          { username: target.session.user.username! },
          { context: contextFor(viewer) },
        ),
      ),
    );

    for (const side of ["followers", "following"] as const) {
      const rest = await sendJson(
        `/api/v1/users/${target.session.user.username!}/${side}`,
        {},
        viewer,
      );
      const orpc =
        side === "followers"
          ? await call(
              appRouter.user.followers,
              { username: target.session.user.username! },
              { context: contextFor(viewer) },
            )
          : await call(
              appRouter.user.following,
              { username: target.session.user.username! },
              { context: contextFor(viewer) },
            );
      expect(followListPageSchema.parse(rest.body)).toEqual(wire(orpc));
      expect(followListPageSchema.parse(rest.body).items).toEqual([]);
    }
  });

  it("a blocked pair is NOT_FOUND on the profile and the graph, exactly as oRPC", async () => {
    const target = await createTestUser({ username: "blockedtarget" });
    const viewer = await createTestUser();
    await blockUser(db, viewer.id, target.id);

    const profile = await sendJson(`/api/v1/users/${target.session.user.username!}`, {}, viewer);
    expect(profile.response.status).toBe(404);
    expect(restErrorSchema.parse(profile.body).error.code).toBe("NOT_FOUND");
    await expect(
      call(
        appRouter.user.byUsername,
        { username: target.session.user.username! },
        { context: contextFor(viewer) },
      ),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    const followers = await sendJson(
      `/api/v1/users/${target.session.user.username!}/followers`,
      {},
      viewer,
    );
    expect(followers.response.status).toBe(404);
    expect(restErrorSchema.parse(followers.body).error.code).toBe("NOT_FOUND");
    await expect(
      call(
        appRouter.user.followers,
        { username: target.session.user.username! },
        { context: contextFor(viewer) },
      ),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("a banned account resolves to the same stub oRPC serves", async () => {
    const target = await createTestUser({ username: "bannedtarget", name: "Banned Person" });
    await db.update(user).set({ bio: "hidden", isPrivate: true }).where(eq(user.id, target.id));
    await setUserBan(target.id, { reason: "test", expiresAt: null });
    const viewer = await createTestUser();

    const rest = await sendJson(`/api/v1/users/${target.session.user.username!}`, {}, viewer);
    expect(rest.response.status).toBe(200);
    const stub = profileSchema.parse(rest.body);
    expect(stub).toEqual(
      wire(
        await call(
          appRouter.user.byUsername,
          { username: target.session.user.username! },
          { context: contextFor(viewer) },
        ),
      ),
    );
    expect(stub.suspended).toBe(true);
    expect(stub.name).toBe(target.session.user.username);
    expect(stub.image).toBeNull();
    expect(stub.bio).toBeNull();
    expect(stub.bannerImage).toBeNull();
    expect(stub.followerCount).toBe(0);
    expect(stub.followingCount).toBe(0);
    expect(stub.badges).toEqual([]);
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
    // The service's own row shape is the reference the wire projection mirrors.
    expect(requestPage.items[0].id).toBe(
      (await listFollowRequests(db, { viewerId: requestHub.id })).items[0].id,
    );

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
