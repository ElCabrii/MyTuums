import { closeDb, db } from "./testing/runtime.js";
import { randomUUID } from "node:crypto";
import { call } from "@orpc/server";

import { follow } from "@my-tuums/db/schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { appRouter } from "./router.js";
import { contextFor, createTestUser, truncateAll } from "./testing/harness.js";
import { followUser, unfollowUser } from "./follow-lifecycle.js";
import { getProfileByUsername, listFollowers, listFollowing } from "./users.js";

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

/** Walks `listFollowers` to exhaustion via `nextCursor`, collecting every follower id it returns. */
async function walkAllFollowerIds(
  username: string,
  viewerId: string,
  limit?: number,
): Promise<string[]> {
  const ids: string[] = [];
  let cursor: string | undefined;
  let pages = 0;

  do {
    const page = await listFollowers(db, { username, viewerId, cursor, limit });
    ids.push(...page.items.map((i) => i.id));
    cursor = page.nextCursor ?? undefined;
    pages += 1;
    if (pages > 500) throw new Error("walkAllFollowerIds: pagination looks like it's looping.");
  } while (cursor);

  return ids;
}

describe("user.follow / user.unfollow", () => {
  it("rejects following yourself — the handler guard is a courtesy on top of the follow_not_self CHECK constraint, which is the actual invariant (see the raw-insert test below)", async () => {
    const me = await createTestUser();
    await expect(followUser(me.context.db, me.id, me.id)).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
  });

  it("the follow_not_self CHECK constraint rejects a self-follow row even when the handler guard is bypassed entirely", async () => {
    const me = await createTestUser();
    await expect(
      me.context.db.insert(follow).values({ followerId: me.id, followingId: me.id }),
    ).rejects.toThrow();
  });

  it("unfollowing yourself is a legitimate no-op — deliberately NOT symmetric with follow's self-check", async () => {
    const me = await createTestUser();
    const result = await unfollowUser(me.context.db, me.id, me.id);
    expect(result.viewerIsFollowing).toBe(false);
  });

  it("follow is idempotent — followerCount stays 1 after following twice", async () => {
    const follower = await createTestUser();
    const target = await createTestUser();

    const first = await followUser(follower.context.db, follower.id, target.id);
    const second = await followUser(follower.context.db, follower.id, target.id);

    expect(first.followerCount).toBe(1);
    expect(second.followerCount).toBe(1);
  });

  it("follow/unfollow of an unknown user is NOT_FOUND", async () => {
    const follower = await createTestUser();
    await expect(followUser(follower.context.db, follower.id, randomUUID())).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await expect(
      unfollowUser(follower.context.db, follower.id, randomUUID()),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("counts are correct from both directions after a follow", async () => {
    const follower = await createTestUser();
    const target = await createTestUser();

    await followUser(follower.context.db, follower.id, target.id);

    const targetProfile = await getProfileByUsername(follower.context.db, {
      username: target.session.user.username!,
      viewerId: follower.id,
    });
    const followerProfile = await getProfileByUsername(follower.context.db, {
      username: follower.session.user.username!,
      viewerId: follower.id,
    });

    expect(targetProfile.followerCount).toBe(1);
    expect(followerProfile.followingCount).toBe(1);
  });
});

describe("user.followers / user.following", () => {
  it("followers and following join opposite columns of the relation", async () => {
    const hub = await createTestUser();
    const followerOfHub = await createTestUser();
    const followedByHub = await createTestUser();

    await followUser(followerOfHub.context.db, followerOfHub.id, hub.id);
    await followUser(hub.context.db, hub.id, followedByHub.id);

    const hubUsername = hub.session.user.username!;
    const followers = await listFollowers(hub.context.db, {
      username: hubUsername,
      viewerId: hub.id,
    });
    const following = await listFollowing(hub.context.db, {
      username: hubUsername,
      viewerId: hub.id,
    });

    expect(followers.items.map((i) => i.id)).toEqual([followerOfHub.id]);
    expect(following.items.map((i) => i.id)).toEqual([followedByHub.id]);
  });

  it("followers/following for an unknown handle is NOT_FOUND", async () => {
    const viewer = await createTestUser();
    await expect(
      listFollowers(viewer.context.db, { username: "nobodyusesthishandle", viewerId: viewer.id }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      listFollowing(viewer.context.db, { username: "nobodyusesthishandle", viewerId: viewer.id }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("a bad cursor is rejected on both lists", async () => {
    const hub = await createTestUser();
    const hubUsername = hub.session.user.username!;

    await expect(
      listFollowers(hub.context.db, { username: hubUsername, cursor: "garbage", viewerId: hub.id }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      listFollowing(hub.context.db, { username: hubUsername, cursor: "garbage", viewerId: hub.id }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("followers paginates by keyset without repeats, even when many rows share created_at — the tie-break hazard the source comments warn about", async () => {
    const hub = await createTestUser();
    const followers = await Promise.all(Array.from({ length: 3 }, () => createTestUser()));

    const tiedAt = new Date("2025-06-01T12:00:00.000Z");
    await hub.context.db
      .insert(follow)
      .values(followers.map((f) => ({ followerId: f.id, followingId: hub.id, createdAt: tiedAt })));

    const ids = await walkAllFollowerIds(hub.session.user.username!, hub.id, 1);

    expect(ids).toHaveLength(3);
    expect(new Set(ids)).toEqual(new Set(followers.map((f) => f.id)));
  }, 20_000);

  it("rejects a cursor minted by a follow list when fed to post.list — the codecs are parameterised on different id schemas", async () => {
    // ./cursor.ts parameterises each codec on the tie-breaker's id schema.
    // A follow cursor's id is a BetterAuth user id (arbitrary text, not
    // uuid-shaped), so post.list's `z.uuid()` codec rejects it outright.
    // (The reverse direction can't prove the same point: a post id *is* a
    // valid non-empty string, so the follow codec's `z.string().min(1)`
    // happily accepts one as a syntactically fine cursor — it just wouldn't
    // match anything real. The asymmetry is the schemas' point, not a gap.)
    const hub = await createTestUser();
    const followerA = await createTestUser();
    const followerB = await createTestUser();

    await followUser(followerA.context.db, followerA.id, hub.id);
    await followUser(followerB.context.db, followerB.id, hub.id);

    const followPage = await listFollowers(followerA.context.db, {
      username: hub.session.user.username!,
      limit: 1,
      viewerId: followerA.id,
    });
    expect(followPage.nextCursor).not.toBeNull();

    await expect(
      call(
        appRouter.post.list,
        { cursor: followPage.nextCursor! },
        { context: contextFor(followerA) },
      ),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });
});
