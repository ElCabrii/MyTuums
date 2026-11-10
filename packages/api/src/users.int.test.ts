import { closeDb } from "./testing/runtime.js";
import { call } from "@orpc/server";

import { userBlock } from "@my-tuums/db/schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { appRouter } from "./router.js";
import { userCardColumns } from "./users.js";
import {
  anonContext,
  contextFor,
  createTestUser,
  setUserBan,
  truncateAll,
} from "./testing/harness.js";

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
    const result = await call(
      appRouter.user.byUsername,
      { username: alice.session.user.username! },
      { context: contextFor(viewer) },
    );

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
    await call(appRouter.user.follow, { userId: hub.id }, { context: contextFor(follower) });

    const followers = await call(
      appRouter.user.followers,
      { username: hub.session.user.username! },
      { context: contextFor(hub) },
    );
    const following = await call(
      appRouter.user.following,
      { username: follower.session.user.username! },
      { context: contextFor(hub) },
    );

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

    const byMixed = await call(
      appRouter.user.byUsername,
      { username: "AlexMercer" },
      { context: contextFor(viewer) },
    );
    const byLower = await call(
      appRouter.user.byUsername,
      { username: "alexmercer" },
      { context: contextFor(viewer) },
    );

    expect(byMixed.id).toBe(created.id);
    expect(byLower.id).toBe(created.id);
    expect(byMixed.username).toBe("alexmercer");
    expect(byMixed.displayUsername).toBe("alexmercer");
  });

  it("an unknown handle is NOT_FOUND", async () => {
    const viewer = await createTestUser();
    await expect(
      call(
        appRouter.user.byUsername,
        { username: "nosuchhandleatall" },
        { context: contextFor(viewer) },
      ),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("rejects handles shorter than 3 or longer than 20 characters, and accepts the boundary lengths", async () => {
    const viewer = await createTestUser();

    await expect(
      call(appRouter.user.byUsername, { username: "ab" }, { context: contextFor(viewer) }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      call(
        appRouter.user.byUsername,
        { username: "a".repeat(21) },
        { context: contextFor(viewer) },
      ),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    // 3 and 20 chars are valid *lengths*; no user has these exact handles, so
    // the boundary is proven by NOT_FOUND rather than BAD_REQUEST — a
    // BAD_REQUEST here would mean the length check is still off by one.
    await expect(
      call(appRouter.user.byUsername, { username: "abc" }, { context: contextFor(viewer) }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      call(
        appRouter.user.byUsername,
        { username: "a".repeat(20) },
        { context: contextFor(viewer) },
      ),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("reports correct followerCount/followingCount/viewerIsFollowing, false for a viewer with no relationship to the target", async () => {
    const hub = await createTestUser();
    const follower = await createTestUser();
    const stranger = await createTestUser();
    await call(appRouter.user.follow, { userId: hub.id }, { context: contextFor(follower) });

    const hubUsername = hub.session.user.username!;
    const asStranger = await call(
      appRouter.user.byUsername,
      { username: hubUsername },
      { context: contextFor(stranger) },
    );
    expect(asStranger.followerCount).toBe(1);
    expect(asStranger.viewerIsFollowing).toBe(false);

    const asFollower = await call(
      appRouter.user.byUsername,
      { username: hubUsername },
      { context: contextFor(follower) },
    );
    expect(asFollower.viewerIsFollowing).toBe(true);

    const followerProfile = await call(
      appRouter.user.byUsername,
      { username: follower.session.user.username! },
      { context: contextFor(stranger) },
    );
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
    await call(appRouter.user.follow, { userId: hub.id }, { context: contextFor(follower) });
    return { hub, follower, viewer, hubUsername: hub.session.user.username! };
  }

  it("refuses a target that blocks the viewer — both lists read as no such user", async () => {
    const { hub, follower, viewer, hubUsername } = await seededGraph();
    await anonContext.db.insert(userBlock).values({ blockerId: hub.id, blockedId: viewer.id });

    await expect(
      call(appRouter.user.followers, { username: hubUsername }, { context: contextFor(viewer) }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      call(appRouter.user.following, { username: hubUsername }, { context: contextFor(viewer) }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    // The block is what made it vanish: an unrelated viewer still sees the graph.
    const visible = await call(
      appRouter.user.followers,
      { username: hubUsername },
      { context: contextFor(follower) },
    );
    expect(visible.items.map((item) => item.id)).toEqual([follower.id]);
  });

  it("reads a target the viewer blocked as no such user — the other block direction", async () => {
    const { hub, viewer, hubUsername } = await seededGraph();
    await anonContext.db.insert(userBlock).values({ blockerId: viewer.id, blockedId: hub.id });

    await expect(
      call(appRouter.user.followers, { username: hubUsername }, { context: contextFor(viewer) }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      call(appRouter.user.following, { username: hubUsername }, { context: contextFor(viewer) }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("redacts a banned target's graph to an empty page, matching the stub's zeroed counts", async () => {
    const { hub, viewer, hubUsername } = await seededGraph();
    await setUserBan(hub.id, { reason: "test", expiresAt: null });

    // The profile stub agrees: zeroed relationship state.
    const profile = await call(
      appRouter.user.byUsername,
      { username: hubUsername },
      { context: contextFor(viewer) },
    );
    expect(profile.suspended).toBe(true);
    expect(profile.followerCount).toBe(0);
    // Authored-field redaction applies to badges like everything else
    // (issue #308): the stub carries none. (The seeded graph gives the hub
    // one follower, under every tier — an unstamped profile has no badge to
    // redact, so this pins the field's presence on the stub, not a tier.)
    expect(profile.badges).toEqual([]);

    const followers = await call(
      appRouter.user.followers,
      { username: hubUsername },
      { context: contextFor(viewer) },
    );
    expect(followers).toEqual({ items: [], nextCursor: null });
    const following = await call(
      appRouter.user.following,
      { username: hubUsername },
      { context: contextFor(viewer) },
    );
    expect(following).toEqual({ items: [], nextCursor: null });
  });
});
