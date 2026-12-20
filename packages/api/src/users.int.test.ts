import { closeDb, db } from "./testing/runtime.js";
import { follow, followRequest, user, userBlock } from "@my-tuums/db/schema";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  acceptRequestAndReport,
  userCardColumns,
  getProfileByUsername,
  listFollowers,
  listFollowing,
  listFollowRequests,
} from "./users.js";
import { searchUsers } from "./search.js";
import { listBlockedUsers } from "./moderation.js";
import { anonContext, createTestUser, setUserBan, truncateAll } from "./testing/harness.js";
import { followUser } from "./follow-lifecycle.js";

beforeAll(async () => {
  await truncateAll();
});

// No per-test rate-limit reset needed here — testing/harness.ts registers
// its own beforeEach that gives every test in this file a fresh, isolated
// RateLimiter automatically (see the comment on `currentTestRateLimiter`).

afterAll(async () => {
  await truncateAll();
  await closeDb();
});

describe("userCardColumns", () => {
  it("is exactly the five author-card columns — widening it should fail this test", () => {
    expect(Object.keys(userCardColumns()).sort()).toEqual(
      ["displayUsername", "id", "image", "name", "username"].sort(),
    );
  });
});

describe("user.byUsername", () => {
  it("never returns email or emailVerified — this is the privacy boundary: widening publicUserColumns should fail this test", async () => {
    const alice = await createTestUser();
    const viewer = await createTestUser();
    const result = await getProfileByUsername(viewer.context.db, {
      username: alice.session.user.username!,
      viewerId: viewer.id,
    });

    expect(Object.keys(result).sort()).toEqual(
      [
        "id",
        "name",
        "username",
        "displayUsername",
        "image",
        // Profile content, added deliberately when profiles became editable —
        // these are what a visitor is meant to see.
        "bio",
        "bannerImage",
        "createdAt",
        // Visibility descriptor (issue #328): what the client's locked-account
        // branch reads. Like the counts, it describes the profile rather than
        // its owner's settings.
        "isPrivate",
        "followerCount",
        "followingCount",
        "viewerIsFollowing",
        // Follow-request state (issue #328): whether the viewer has a pending
        // request against this profile — the FollowButton tri-state reads it
        // alongside `viewerIsFollowing` and `isPrivate`.
        "hasRequested",
        // Computed, never a stored column: the profile stub for a suspended
        // author (issue #38). Not part of publicUserColumns — the boolean is
        // derived at query time, so a real widening of that boundary still
        // fails this test.
        "suspended",
        // Public profile data like the counts (issue #308): the badge display
        // set in canonical order, selected at query time from the stamped
        // `user_badge` rows. Computed for the same reason as `suspended` —
        // not a stored column.
        "badges",
      ].sort(),
    );
    expect(result).not.toHaveProperty("email");
    expect(result).not.toHaveProperty("emailVerified");
    // Reconnaissance, not profile: which accounts a stolen password alone would
    // open, and which provider to phish.
    expect(result).not.toHaveProperty("twoFactorEnabled");
    expect(result).not.toHaveProperty("lastLoginMethod");
    // Settings, not profile. Nobody visiting a profile needs its owner's theme.
    expect(result).not.toHaveProperty("themePreference");
    expect(result).not.toHaveProperty("localePreference");
    expect(result).not.toHaveProperty("dateOfBirth");
  });

  it("followers/following items carry the same public columns — no email there either, since they spread publicUserColumns", async () => {
    const hub = await createTestUser();
    const follower = await createTestUser();
    await followUser(follower.context.db, follower.id, hub.id);

    const followers = await listFollowers(hub.context.db, {
      username: hub.session.user.username!,
      viewerId: hub.id,
    });
    const following = await listFollowing(hub.context.db, {
      username: follower.session.user.username!,
      viewerId: hub.id,
    });

    expect(followers.items).not.toHaveLength(0);
    expect(following.items).not.toHaveLength(0);
    for (const item of [...followers.items, ...following.items]) {
      expect(item).not.toHaveProperty("email");
      expect(item).not.toHaveProperty("emailVerified");
    }
  });

  it("resolves case-insensitively and returns the canonical lowercase handle", async () => {
    const created = await createTestUser({ username: "AlexMercer" });
    const viewer = await createTestUser();

    const byMixed = await getProfileByUsername(viewer.context.db, {
      username: "AlexMercer",
      viewerId: viewer.id,
    });
    const byLower = await getProfileByUsername(viewer.context.db, {
      username: "alexmercer",
      viewerId: viewer.id,
    });

    expect(byMixed.id).toBe(created.id);
    expect(byLower.id).toBe(created.id);
    expect(byMixed.username).toBe("alexmercer");
    expect(byMixed.displayUsername).toBe("alexmercer");
  });

  it("an unknown handle is NOT_FOUND", async () => {
    const viewer = await createTestUser();
    await expect(
      getProfileByUsername(viewer.context.db, {
        username: "nosuchhandleatall",
        viewerId: viewer.id,
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("rejects handles shorter than 3 or longer than 20 characters, and accepts the boundary lengths", async () => {
    const viewer = await createTestUser();

    await expect(
      getProfileByUsername(viewer.context.db, { username: "ab", viewerId: viewer.id }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      getProfileByUsername(viewer.context.db, { username: "a".repeat(21), viewerId: viewer.id }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    // 3 and 20 chars are valid *lengths*; no user has these exact handles, so
    // the boundary is proven by NOT_FOUND rather than BAD_REQUEST — a
    // BAD_REQUEST here would mean the length check is still off by one.
    await expect(
      getProfileByUsername(viewer.context.db, { username: "abc", viewerId: viewer.id }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      getProfileByUsername(viewer.context.db, { username: "a".repeat(20), viewerId: viewer.id }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("reports correct followerCount/followingCount/viewerIsFollowing, false for a viewer with no relationship to the target", async () => {
    const hub = await createTestUser();
    const follower = await createTestUser();
    const stranger = await createTestUser();
    await followUser(follower.context.db, follower.id, hub.id);

    const hubUsername = hub.session.user.username!;
    const asStranger = await getProfileByUsername(stranger.context.db, {
      username: hubUsername,
      viewerId: stranger.id,
    });
    expect(asStranger.followerCount).toBe(1);
    expect(asStranger.viewerIsFollowing).toBe(false);

    const asFollower = await getProfileByUsername(follower.context.db, {
      username: hubUsername,
      viewerId: follower.id,
    });
    expect(asFollower.viewerIsFollowing).toBe(true);

    const followerProfile = await getProfileByUsername(stranger.context.db, {
      username: follower.session.user.username!,
      viewerId: stranger.id,
    });
    expect(followerProfile.followingCount).toBe(1);
  });
});

/**
 * The graph-owner half of visibility (finding 4).
 *
 * `followers`/`following` resolve their target through the same visibility
 * policy as `byUsername`: a block in either direction reads as "no such
 * user", so a blocking account's graph cannot be traversed by the person it
 * hides from; a banned target resolves to an empty page, matching the
 * zeroed counts the profile stub already reports. Without either half, the
 * lookup confirmed the account exists and enumerated its visible members.
 */
describe("user.followers / user.following target visibility", () => {
  /** A hub with one follower, plus a fresh viewer — the shape every test starts from. */
  async function seededGraph(): Promise<{
    hub: Awaited<ReturnType<typeof createTestUser>>;
    follower: Awaited<ReturnType<typeof createTestUser>>;
    viewer: Awaited<ReturnType<typeof createTestUser>>;
    hubUsername: string;
  }> {
    const hub = await createTestUser();
    const follower = await createTestUser();
    const viewer = await createTestUser();
    await followUser(follower.context.db, follower.id, hub.id);
    return { hub, follower, viewer, hubUsername: hub.session.user.username! };
  }

  it("refuses a target that blocks the viewer — both lists read as no such user", async () => {
    const { hub, follower, viewer, hubUsername } = await seededGraph();
    await anonContext.db.insert(userBlock).values({ blockerId: hub.id, blockedId: viewer.id });

    await expect(
      listFollowers(viewer.context.db, { username: hubUsername, viewerId: viewer.id }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      listFollowing(viewer.context.db, { username: hubUsername, viewerId: viewer.id }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    // The block is what made it vanish: an unrelated viewer still sees the graph.
    const visible = await listFollowers(follower.context.db, {
      username: hubUsername,
      viewerId: follower.id,
    });
    expect(visible.items.map((item) => item.id)).toEqual([follower.id]);
  });

  it("reads a target the viewer blocked as no such user — the other block direction", async () => {
    const { hub, viewer, hubUsername } = await seededGraph();
    await anonContext.db.insert(userBlock).values({ blockerId: viewer.id, blockedId: hub.id });

    await expect(
      listFollowers(viewer.context.db, { username: hubUsername, viewerId: viewer.id }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      listFollowing(viewer.context.db, { username: hubUsername, viewerId: viewer.id }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("redacts a banned target's graph to an empty page, matching the stub's zeroed counts", async () => {
    const { hub, viewer, hubUsername } = await seededGraph();
    await setUserBan(hub.id, { reason: "test", expiresAt: null });

    // The profile stub agrees: zeroed relationship state.
    const profile = await getProfileByUsername(viewer.context.db, {
      username: hubUsername,
      viewerId: viewer.id,
    });
    expect(profile.suspended).toBe(true);
    expect(profile.followerCount).toBe(0);
    // Authored-field redaction applies to badges like everything else
    // (issue #308): the stub carries none. (The seeded graph gives the hub
    // one follower, under every tier — an unstamped profile has no badge to
    // redact, so this pins the field's presence on the stub, not a tier.)
    expect(profile.badges).toEqual([]);

    const followers = await listFollowers(viewer.context.db, {
      username: hubUsername,
      viewerId: viewer.id,
    });
    expect(followers).toEqual({ items: [], nextCursor: null });
    const following = await listFollowing(viewer.context.db, {
      username: hubUsername,
      viewerId: viewer.id,
    });
    expect(following).toEqual({ items: [], nextCursor: null });
  });
});

describe("follow-request inbox", () => {
  it("refuses a malformed cursor on every ported list", async () => {
    const viewer = await createTestUser();
    const hub = await createTestUser({ username: "cursorhub" });

    await expect(
      listFollowers(db, { username: "cursorhub", viewerId: viewer.id, cursor: "garbage" }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      listFollowing(db, { username: "cursorhub", viewerId: viewer.id, cursor: "garbage" }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      listFollowRequests(db, { viewerId: hub.id, cursor: "garbage" }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      searchUsers(db, { q: "cursor", viewerId: viewer.id, cursor: "garbage" }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("reports the acceptor's own back-edge when accepting a request", async () => {
    const target = await createTestUser();
    const requester = await createTestUser();
    await db.update(user).set({ isPrivate: true }).where(eq(user.id, target.id));
    await db.insert(followRequest).values({ requesterId: requester.id, targetId: target.id });

    const result = await acceptRequestAndReport(db, {
      requesterId: requester.id,
      targetId: target.id,
    });
    expect(result).toEqual({ userId: requester.id, followerCount: 1, viewerIsFollowing: false });

    // When the acceptor already follows the requester, the profile-shaped flag
    // reports that back edge.
    const other = await createTestUser();
    const otherRequester = await createTestUser();
    await db.update(user).set({ isPrivate: true }).where(eq(user.id, other.id));
    await db.insert(follow).values({ followerId: other.id, followingId: otherRequester.id });
    await db.insert(followRequest).values({ requesterId: otherRequester.id, targetId: other.id });
    expect(
      await acceptRequestAndReport(db, { requesterId: otherRequester.id, targetId: other.id }),
    ).toEqual({ userId: otherRequester.id, followerCount: 1, viewerIsFollowing: true });
  });

  it("shows a banned requester's row to nobody and keeps the inbox viewer-keyed", async () => {
    const target = await createTestUser();
    const banned = await createTestUser();
    const visible = await createTestUser();
    const stranger = await createTestUser();
    await db.update(user).set({ isPrivate: true }).where(eq(user.id, target.id));
    await setUserBan(banned.id, { reason: "spam", expiresAt: new Date("2030-01-01T00:00:00Z") });
    await db.insert(followRequest).values([
      { requesterId: banned.id, targetId: target.id },
      { requesterId: visible.id, targetId: target.id },
    ]);

    const page = await listFollowRequests(db, { viewerId: target.id });
    expect(page.items.map((item) => item.id)).toEqual([visible.id]);
    const strangerPage = await listFollowRequests(db, { viewerId: stranger.id });
    expect(strangerPage).toEqual({ items: [], nextCursor: null });
    // The request rows are untouched: this is a read filter, not a delete.
    const remaining = await db
      .select({ requesterId: followRequest.requesterId })
      .from(followRequest)
      .where(eq(followRequest.targetId, target.id));
    expect(remaining).toHaveLength(2);
  });

  it("keeps the request row when the target switches public, and removes it on approval", async () => {
    const target = await createTestUser();
    const requester = await createTestUser();
    await db.update(user).set({ isPrivate: true }).where(eq(user.id, target.id));
    await db.insert(followRequest).values({ requesterId: requester.id, targetId: target.id });

    await db.update(user).set({ isPrivate: false }).where(eq(user.id, target.id));
    expect(
      await db
        .select({ requesterId: followRequest.requesterId })
        .from(followRequest)
        .where(
          and(eq(followRequest.requesterId, requester.id), eq(followRequest.targetId, target.id)),
        ),
    ).toHaveLength(1);

    await acceptRequestAndReport(db, { requesterId: requester.id, targetId: target.id });
    expect(
      await db.select().from(followRequest).where(eq(followRequest.targetId, target.id)),
    ).toHaveLength(0);
    expect(await db.select().from(follow).where(eq(follow.followingId, target.id))).toHaveLength(1);
  });
});

describe("blocked list and search bounds", () => {
  it("does not list a blocked member and does list a banned one on the blocked list", async () => {
    const viewer = await createTestUser();
    const blocked = await createTestUser();
    const banned = await createTestUser();
    await setUserBan(banned.id, { reason: "spam", expiresAt: null });
    await db.insert(userBlock).values([
      { blockerId: viewer.id, blockedId: blocked.id },
      { blockerId: viewer.id, blockedId: banned.id },
    ]);

    const { items } = await listBlockedUsers(db, viewer.id);
    expect(items.map((item) => item.id).sort()).toEqual([blocked.id, banned.id].sort());
    expect(Object.keys(items[0])).not.toContain("email");
  });

  it("treats a NUL or over-length query as no results", async () => {
    const viewer = await createTestUser();
    const [row] = await db.select({ id: user.id }).from(user).where(eq(user.id, viewer.id));
    expect(row?.id).toBe(viewer.id);

    // A NUL query matches nothing; it never reaches SQL.
    expect(await searchUsers(db, { q: "ali\u0000ce", viewerId: viewer.id })).toEqual({
      items: [],
      nextCursor: null,
    });
    expect(await searchUsers(db, { q: "x".repeat(200), viewerId: viewer.id })).toEqual({
      items: [],
      nextCursor: null,
    });
  });
});
