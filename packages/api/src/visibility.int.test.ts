import { randomUUID } from "node:crypto";
import { api } from "./testing/api.js";
import { closeDb, db } from "./testing/runtime.js";

import { follow, followRequest, post, user, userBlock } from "@my-tuums/db/schema";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { listPosts } from "./posts.js";
import { searchPosts, searchTypeahead, searchUsers } from "./search.js";
import {
  anonContext,
  contextFor,
  createTestUser,
  freshSessionFor,
  seedPosts,
  setUserBan,
  setUserRole,
  truncateAll,
  type TestUser,
} from "./testing/harness.js";
import {
  getProfileByUsername,
  listFollowers,
  listFollowing,
  listFollowRequests,
  publicUserColumns,
} from "./users.js";
import {
  effectivelyBanned,
  invisibleAuthor,
  invisibleUser,
  privatePostHidden,
  privateUserHidden,
  visibleUser,
} from "./visibility.js";
import { followUser } from "./follow-lifecycle.js";

beforeAll(async () => {
  await truncateAll();
});

afterAll(async () => {
  await truncateAll();
  await closeDb();
});

/** A moderator for the removal fixtures — the moderation suite owns the procedure's own behaviour. */
async function moderatorUser(): Promise<TestUser> {
  const user = await createTestUser();
  await setUserRole(user.id, "moderator");
  return freshSessionFor(user);
}

/** A content-controlled post insert, so search queries can target exactly one post. */
async function seedContent(authorId: string, content: string): Promise<{ id: string }> {
  const [inserted] = await anonContext.db
    .insert(post)
    .values({ id: crypto.randomUUID(), authorId, content })
    .returning({ id: post.id });
  return inserted;
}

describe("a live suspension makes the author invisible everywhere", () => {
  it("hides their posts from the global feed, their author feed, the thread, likes, and search", async () => {
    const alice = await createTestUser({ username: "visbanned" });
    const bob = await createTestUser({ username: "visviewer" });
    const carol = await createTestUser({ username: "viscontrol" });
    const alicePosts = await seedPosts(alice.id, 2);
    const tagged = await seedContent(alice.id, "vis-search-tag");
    const controlPost = await seedPosts(carol.id, 1);

    await setUserBan(alice.id, { reason: "spam", expiresAt: new Date(Date.now() + 3_600_000) });

    const globalFeed = await api.post.list(contextFor(bob), { feed: "global" });
    const ids = globalFeed.items.map((p) => p.id);
    expect(ids).not.toContain(alicePosts[0].id);
    expect(ids).not.toContain(alicePosts[1].id);
    expect(ids).not.toContain(tagged.id);
    expect(ids).toContain(controlPost[0].id);

    const authorFeed = await api.post.list(contextFor(bob), { authorId: alice.id });
    expect(authorFeed.items).toHaveLength(0);

    // The thread reads as nonexistent — same silence as a missing post.
    await expect(
      api.post.thread(contextFor(bob), { postId: alicePosts[0].id }),
    ).rejects.toMatchObject({ code: "NOT_FOUND", message: "Post not found." });
    await expect(
      api.post.like(contextFor(bob), { postId: alicePosts[0].id }),
    ).rejects.toMatchObject({ code: "NOT_FOUND", message: "Post not found." });
    await expect(
      api.post.unlike(contextFor(bob), { postId: alicePosts[0].id }),
    ).resolves.toMatchObject({ viewerHasLiked: false, likeCount: 0 });

    const searchResults = await searchPosts(db, { q: "vis-search-tag", viewerId: bob.id });
    expect(searchResults.items).toHaveLength(0);
  });

  it("drops them from the following feed — their own posts stay put", async () => {
    const alice = await createTestUser({ username: "visfoll" });
    const bob = await createTestUser({ username: "visfollee" });
    await anonContext.db.insert(follow).values({ followerId: bob.id, followingId: alice.id });
    const alicePost = await seedPosts(alice.id, 1);
    const bobPost = await seedPosts(bob.id, 1);

    await setUserBan(alice.id, { reason: "spam", expiresAt: new Date(Date.now() + 3_600_000) });

    const feed = await api.post.list(contextFor(bob), { feed: "following" });
    const ids = feed.items.map((p) => p.id);
    expect(ids).not.toContain(alicePost[0].id);
    expect(ids).toContain(bobPost[0].id);
  });

  it("hides the account itself from search and the typeahead", async () => {
    const alice = await createTestUser({ username: "vishidden" });
    const bob = await createTestUser({ username: "visfinder" });
    await setUserBan(alice.id, { reason: "spam", expiresAt: new Date(Date.now() + 3_600_000) });

    const results = await searchUsers(db, { q: "vishidden", viewerId: bob.id });
    expect(results.items).toHaveLength(0);
    const typeahead = await searchTypeahead(db, { q: "vishidden", viewerId: bob.id });
    expect(typeahead.users).toHaveLength(0);
  });

  it("drops the banned account from follower and following lists", async () => {
    const alice = await createTestUser({ username: "vislist" });
    const banned = await createTestUser({ username: "visgone" });
    const carol = await createTestUser({ username: "vispresent" });
    await anonContext.db.insert(follow).values({ followerId: banned.id, followingId: alice.id });
    await anonContext.db.insert(follow).values({ followerId: carol.id, followingId: alice.id });
    await anonContext.db.insert(follow).values({ followerId: alice.id, followingId: banned.id });
    await anonContext.db.insert(follow).values({ followerId: alice.id, followingId: carol.id });

    await setUserBan(banned.id, { reason: "spam", expiresAt: new Date(Date.now() + 3_600_000) });

    const followers = await listFollowers(carol.context.db, {
      username: "vislist",
      viewerId: carol.id,
    });
    const followerIds = followers.items.map((u) => u.id);
    expect(followerIds).not.toContain(banned.id);
    expect(followerIds).toContain(carol.id);

    const following = await listFollowing(carol.context.db, {
      username: "vislist",
      viewerId: carol.id,
    });
    const followingIds = following.items.map((u) => u.id);
    expect(followingIds).not.toContain(banned.id);
    expect(followingIds).toContain(carol.id);
  });
});

describe("byUsername and the suspension stub", () => {
  it("resolves a live suspension as a redacted stub", async () => {
    const alice = await createTestUser({
      username: "vissuspended",
      name: "Private suspended name",
    });
    const bob = await createTestUser({ username: "vissuspviewer" });
    const carol = await createTestUser({ username: "vissuspcontrol" });
    await anonContext.db
      .update(user)
      .set({
        image: "/media/avatars/private.webp",
        bio: "Private suspended bio",
        bannerImage: "/media/banners/private.webp",
      })
      .where(eq(user.id, alice.id));
    await anonContext.db.insert(follow).values([
      { followerId: bob.id, followingId: alice.id },
      { followerId: carol.id, followingId: alice.id },
      { followerId: alice.id, followingId: carol.id },
    ]);
    await setUserBan(alice.id, { reason: "spam", expiresAt: new Date(Date.now() + 3_600_000) });

    const profile = await getProfileByUsername(bob.context.db, {
      username: "vissuspended",
      viewerId: bob.id,
    });
    expect(profile.id).toBe(alice.id);
    expect(profile.username).toBe("vissuspended");
    expect(profile.suspended).toBe(true);
    expect(profile).toMatchObject({
      name: "vissuspended",
      image: null,
      bio: null,
      bannerImage: null,
      followerCount: 0,
      followingCount: 0,
      viewerIsFollowing: false,
    });
    expect("banned" in profile).toBe(false);
    expect("banReason" in profile).toBe(false);
    expect("banExpires" in profile).toBe(false);
    expect("role" in profile).toBe(false);
  });

  it("an expired suspension restores the account everywhere", async () => {
    const alice = await createTestUser({ username: "visexposed" });
    const bob = await createTestUser({ username: "visexposer" });
    const alicePost = await seedPosts(alice.id, 1);
    await setUserBan(alice.id, { reason: "spam", expiresAt: new Date(Date.now() - 3_600_000) });

    const feed = await api.post.list(contextFor(bob), { feed: "global" });
    expect(feed.items.map((p) => p.id)).toContain(alicePost[0].id);

    const profile = await getProfileByUsername(bob.context.db, {
      username: "visexposed",
      viewerId: bob.id,
    });
    expect(profile.suspended).toBe(false);

    const results = await searchUsers(db, { q: "visexposed", viewerId: bob.id });
    expect(results.items.map((u) => u.id)).toContain(alice.id);
  });

  it("a permanent ban stays hidden — null expiry is not a sentence that lapses", async () => {
    const alice = await createTestUser({ username: "vispermanent" });
    const bob = await createTestUser({ username: "vispermviewer" });
    const alicePost = await seedPosts(alice.id, 1);
    await setUserBan(alice.id, { reason: "spam", expiresAt: null });

    const feed = await api.post.list(contextFor(bob), { feed: "global" });
    expect(feed.items.map((p) => p.id)).not.toContain(alicePost[0].id);

    const profile = await getProfileByUsername(bob.context.db, {
      username: "vispermanent",
      viewerId: bob.id,
    });
    expect(profile.suspended).toBe(true);
  });
});

describe("a block hides the two users from each other in both directions", () => {
  it("posts vanish from both feeds, and unblock restores them", async () => {
    const alice = await createTestUser({ username: "visblocker" });
    const bob = await createTestUser({ username: "visblocked" });
    const alicePosts = await seedPosts(alice.id, 1);
    const bobPosts = await seedPosts(bob.id, 1);

    await api.moderation.block(contextFor(alice), { userId: bob.id });

    const aliceFeed = await api.post.list(contextFor(alice), { feed: "global" });
    expect(aliceFeed.items.map((p) => p.id)).not.toContain(bobPosts[0].id);
    const bobFeed = await api.post.list(contextFor(bob), { feed: "global" });
    expect(bobFeed.items.map((p) => p.id)).not.toContain(alicePosts[0].id);

    await api.moderation.unblock(contextFor(alice), { userId: bob.id });
    const restored = await api.post.list(contextFor(alice), { feed: "global" });
    expect(restored.items.map((p) => p.id)).toContain(bobPosts[0].id);
  });

  it("profiles 404 in both directions — no existence leak", async () => {
    const alice = await createTestUser({ username: "visblocker2" });
    const bob = await createTestUser({ username: "visblocked2" });
    await api.moderation.block(contextFor(alice), { userId: bob.id });

    await expect(
      getProfileByUsername(alice.context.db, { username: "visblocked2", viewerId: alice.id }),
    ).rejects.toMatchObject({ code: "NOT_FOUND", message: "No such user." });
    await expect(
      getProfileByUsername(bob.context.db, { username: "visblocker2", viewerId: bob.id }),
    ).rejects.toMatchObject({ code: "NOT_FOUND", message: "No such user." });

    await api.moderation.unblock(contextFor(alice), { userId: bob.id });
    const profile = await getProfileByUsername(alice.context.db, {
      username: "visblocked2",
      viewerId: alice.id,
    });
    expect(profile.id).toBe(bob.id);
    expect(profile.suspended).toBe(false);
  });

  it("follow is refused in both directions", async () => {
    const alice = await createTestUser({ username: "visblocker3" });
    const bob = await createTestUser({ username: "visblocked3" });
    await api.moderation.block(contextFor(alice), { userId: bob.id });

    await expect(followUser(alice.context.db, alice.id, bob.id)).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "You can't follow this user.",
    });
    await expect(followUser(bob.context.db, bob.id, alice.id)).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "You can't follow this user.",
    });

    await api.moderation.unblock(contextFor(alice), { userId: bob.id });
    await expect(followUser(alice.context.db, alice.id, bob.id)).resolves.toMatchObject({
      viewerIsFollowing: true,
    });
  });
});

describe("a hidden parent is not replyable", () => {
  it("replying under a banned author's post reads as nonexistent", async () => {
    const alice = await createTestUser({ username: "vishidparent" });
    const bob = await createTestUser({ username: "visreplier" });
    const alicePost = await seedPosts(alice.id, 1);
    await setUserBan(alice.id, { reason: "spam", expiresAt: new Date(Date.now() + 3_600_000) });

    await expect(
      api.post.create(contextFor(bob), {
        content: "reply into the void",
        parentId: alicePost[0].id,
      }),
    ).rejects.toMatchObject({
      code: "NOT_FOUND",
      message: "The post you replied to no longer exists.",
    });
  });
});

describe("removed posts stay visible as stubs — removal is not invisibility", () => {
  it("the feed carries the stub, the thread resolves it, and only the author sees the reason", async () => {
    const author = await createTestUser({ username: "visstubauthor" });
    const viewer = await createTestUser({ username: "visstubviewer" });
    const mod = await moderatorUser();
    const postRow = await seedContent(author.id, "stub me");
    await api.moderation.removePost(contextFor(mod), { postId: postRow.id, reason: "spam" });

    const viewerFeed = await api.post.list(contextFor(viewer), { feed: "global" });
    const viewerItem = viewerFeed.items.find((p) => p.id === postRow.id);
    expect(viewerItem).toBeDefined();
    expect(viewerItem!.removed).toBe(true);
    expect(viewerItem!.content).toBeNull();
    expect(viewerItem!.removedReason).toBeNull();

    const authorFeed = await api.post.list(contextFor(author), { feed: "global" });
    const authorItem = authorFeed.items.find((p) => p.id === postRow.id);
    expect(authorItem!.removedReason).toBe("spam");

    // Contrast with the ban: the thread still resolves the removed post —
    // the tombstone is a first-class citizen of the conversation.
    const thread = await api.post.thread(contextFor(viewer), { postId: postRow.id });
    expect(thread.post.removed).toBe(true);
    expect(thread.post.content).toBeNull();
  });
});

/**
 * The visibility builders, exercised against real rows: a ban in force, an
 * expired sentence, a permanent ban, both block directions, a private account
 * with and without an approved follower, and a NULL viewer. The exact SQL text
 * is not pinned because the predicate's behaviour, not its layout, is the
 * contract. The tests above reach the same rules through the API; these pin
 * the predicates themselves, on a table that holds only this fixture.
 */
describe("the visibility predicates against real rows", () => {
  interface VisibilityIds {
    viewer: string;
    active: string;
    expired: string;
    permanent: string;
    blocked: string;
    blocker: string;
    privateAccount: string;
    follower: string;
    stranger: string;
    staleBan: string;
    nullBan: string;
    banHub: string;
  }

  let ids: VisibilityIds;

  async function insertUser(fields: Partial<typeof user.$inferInsert> = {}): Promise<string> {
    const id = randomUUID();
    await db.insert(user).values({
      id,
      name: "Visibility Fixture",
      email: `vis+${id}@example.test`,
      emailVerified: true,
      username: `v${id.replaceAll("-", "").slice(0, 10)}`,
      role: "user",
      ...fields,
    });
    return id;
  }

  beforeAll(async () => {
    // The predicates are exercised against a table holding only this fixture.
    await truncateAll();

    ids = {
      viewer: await insertUser(),
      active: await insertUser({
        username: "zzbanactive",
        banned: true,
        banReason: "spam",
        banExpires: new Date("2030-01-01T00:00:00Z"),
      }),
      expired: await insertUser({
        username: "zzbanexpired",
        banned: true,
        banReason: "old",
        banExpires: new Date("2020-01-01T00:00:00Z"),
      }),
      permanent: await insertUser({
        username: "zzbanpermanent",
        banned: true,
        banReason: "gone",
        banExpires: null,
      }),
      blocked: await insertUser(),
      blocker: await insertUser(),
      privateAccount: await insertUser({ isPrivate: true }),
      follower: await insertUser(),
      stranger: await insertUser(),
      // The other ban shapes a database can hold: a stale expiry with
      // banned=false (visible), and banned = NULL (hidden from lists).
      staleBan: await insertUser({
        username: "zzbanstale",
        banned: false,
        banExpires: new Date("2020-01-01T00:00:00Z"),
      }),
      nullBan: await insertUser({ username: "zzbannull", banned: null, banExpires: null }),
      banHub: await insertUser({ username: "zzhub" }),
    };

    await db.insert(userBlock).values([
      { blockerId: ids.viewer, blockedId: ids.blocked },
      { blockerId: ids.blocker, blockedId: ids.viewer },
    ]);
    await db.insert(follow).values({
      followerId: ids.follower,
      followingId: ids.privateAccount,
    });

    const banViewers = [ids.active, ids.expired, ids.permanent, ids.staleBan, ids.nullBan];
    await db
      .insert(follow)
      .values(banViewers.map((followerId) => ({ followerId, followingId: ids.banHub })));
    await db
      .insert(follow)
      .values(banViewers.map((followingId) => ({ followerId: ids.banHub, followingId })));
    await db
      .insert(followRequest)
      .values(banViewers.map((requesterId) => ({ requesterId, targetId: ids.banHub })));

    await db.insert(post).values([
      { id: randomUUID(), authorId: ids.active, content: "banned author" },
      { id: randomUUID(), authorId: ids.expired, content: "expired author" },
      { id: randomUUID(), authorId: ids.blocked, content: "blocked author" },
      { id: randomUUID(), authorId: ids.privateAccount, content: "private author" },
      {
        id: randomUUID(),
        authorId: ids.viewer,
        content: "viewer's own private post",
        isPrivate: true,
      },
      {
        id: randomUUID(),
        authorId: ids.privateAccount,
        content: "followers-only post",
        isPrivate: true,
      },
    ]);
  });

  describe("the visibility predicate", () => {
    it("effectivelyBanned reads ban_expires on the database clock", async () => {
      const rows = await db
        .select({ id: user.id, banned: effectivelyBanned })
        .from(user)
        .then((result) => new Map(result.map((row) => [row.id, row.banned])));

      expect(rows.get(ids.active)).toBe(true);
      expect(rows.get(ids.permanent)).toBe(true);
      expect(rows.get(ids.expired)).toBe(false);
      expect(rows.get(ids.viewer)).toBe(false);
    });

    it("invisibleUser hides both block directions and nothing else", async () => {
      const rows = await db
        .select({ id: user.id, hidden: invisibleUser(ids.viewer) })
        .from(user)
        .then((result) => new Map(result.map((row) => [row.id, row.hidden])));

      expect(rows.get(ids.blocked)).toBe(true);
      expect(rows.get(ids.blocker)).toBe(true);
      expect(rows.get(ids.stranger)).toBe(false);
      expect(rows.get(ids.active)).toBe(false);
    });

    it("a NULL viewer has no blocks", async () => {
      const rows = await db.select({ id: user.id, hidden: invisibleUser(null) }).from(user);
      expect(rows.every((row) => row.hidden === false)).toBe(true);
    });

    it("visibleUser combines the ban and the block", async () => {
      const rows = await db
        .select({ id: user.id, visible: visibleUser(ids.viewer) })
        .from(user)
        .then((result) => new Map(result.map((row) => [row.id, row.visible])));

      expect(rows.get(ids.active)).toBe(false);
      expect(rows.get(ids.permanent)).toBe(false);
      expect(rows.get(ids.expired)).toBe(true);
      expect(rows.get(ids.blocked)).toBe(false);
      expect(rows.get(ids.blocker)).toBe(false);
      expect(rows.get(ids.stranger)).toBe(true);
      // A stale expiry with banned=false is visible. banned = NULL makes the
      // expression SQL NULL: a WHERE treats it as false (hidden), while a
      // selected value crosses as null.
      expect(rows.get(ids.staleBan)).toBe(true);
      expect(rows.get(ids.nullBan)).toBeFalsy();
      const listed = await db.select({ id: user.id }).from(user).where(visibleUser(ids.viewer));
      expect(listed.map((row) => row.id)).not.toContain(ids.nullBan);
    });

    it("privateUserHidden hides a private account from everyone but itself and its followers", async () => {
      async function hiddenFor(viewerId: string | null): Promise<boolean> {
        const [row] = await db
          .select({ hidden: privateUserHidden(viewerId) })
          .from(user)
          .where(eq(user.id, ids.privateAccount));
        return row.hidden;
      }

      expect(await hiddenFor(ids.stranger)).toBe(true);
      expect(await hiddenFor(ids.follower)).toBe(false);
      expect(await hiddenFor(ids.privateAccount)).toBe(false);
      expect(await hiddenFor(null)).toBe(true);
    });

    it("invisibleAuthor hides a banned, blocked or blocking author; a NULL viewer only the banned", async () => {
      async function authorsHidden(viewerId: string | null) {
        const rows = await db
          .select({ authorId: post.authorId, hidden: invisibleAuthor(viewerId) })
          .from(post)
          .innerJoin(user, eq(user.id, post.authorId));
        const hidden = new Set(rows.filter((row) => row.hidden).map((row) => row.authorId));
        return hidden;
      }

      const signedIn = await authorsHidden(ids.viewer);
      expect(signedIn.has(ids.active)).toBe(true);
      expect(signedIn.has(ids.expired)).toBe(false);
      expect(signedIn.has(ids.blocked)).toBe(true);
      expect(signedIn.has(ids.privateAccount)).toBe(false);

      const anonymous = await authorsHidden(null);
      expect(anonymous.has(ids.active)).toBe(true);
      expect(anonymous.has(ids.blocked)).toBe(false);
    });

    it("privatePostHidden covers the post flag and the author's account", async () => {
      async function hiddenPostIds(viewerId: string | null) {
        const rows = await db
          .select({ id: post.id, hidden: privatePostHidden(viewerId) })
          .from(post)
          .innerJoin(user, eq(user.id, post.authorId));
        return new Set(rows.filter((row) => row.hidden).map((row) => row.id));
      }

      const stranger = await hiddenPostIds(ids.stranger);
      expect(stranger.size).toBe(3); // both private-author posts plus the viewer's private post
      expect((await hiddenPostIds(ids.follower)).size).toBe(1); // only the other account's private post
      expect((await hiddenPostIds(ids.viewer)).size).toBe(2); // the private account they don't follow
      expect((await hiddenPostIds(null)).size).toBe(3); // no anonymous follower exists
    });
  });

  it("applies all five ban shapes the same way on every people filter", async () => {
    const viewer = ids.stranger;
    const visibleBanIds = [ids.expired, ids.staleBan].sort();

    const followers = await listFollowers(db, { username: "zzhub", viewerId: viewer });
    expect(followers.items.map((item) => item.id).sort()).toEqual(visibleBanIds);

    const following = await listFollowing(db, { username: "zzhub", viewerId: viewer });
    expect(following.items.map((item) => item.id).sort()).toEqual(visibleBanIds);

    const inbox = await listFollowRequests(db, { viewerId: ids.banHub });
    expect(inbox.items.map((item) => item.id).sort()).toEqual(visibleBanIds);

    const search = await searchUsers(db, { q: "zzban", viewerId: viewer });
    expect(search.items.map((item) => item.id).sort()).toEqual(visibleBanIds);

    const typeahead = await searchTypeahead(db, { q: "zzban", viewerId: viewer });
    expect(typeahead.users.map((item) => item.id).sort()).toEqual(visibleBanIds);

    // The profile filter is the block half only: all five resolve,
    // and only a ban in force (or permanent) redacts to the stub.
    // `suspended` is the selected ban expression, so banned = NULL crosses as
    // null rather than false. The list filters above are the hiding rule.
    const expected: [string, boolean | null][] = [
      [ids.active, true],
      [ids.permanent, true],
      [ids.expired, false],
      [ids.staleBan, false],
      [ids.nullBan, null],
    ];
    for (const [id, suspended] of expected) {
      const [row] = await db.select({ username: user.username }).from(user).where(eq(user.id, id));
      const profile = await getProfileByUsername(db, {
        username: row.username!,
        viewerId: viewer,
      });
      expect(profile.suspended, id).toBe(suspended);
    }
  });

  // The parent's rule is also read as a selected value, where NULL once passed for "visible".
  it("a banned = NULL author's post refuses the branch below its replies", async () => {
    const [parentId, replyId] = [randomUUID(), randomUUID()];
    await db.insert(post).values([
      { id: parentId, authorId: ids.nullBan, content: "hidden parent" },
      { id: replyId, authorId: ids.follower, content: "a visible reply", parentId },
    ]);
    await expect(
      listPosts(db, { continuationRootId: replyId, viewerId: ids.stranger }),
    ).rejects.toMatchObject({ code: "NOT_FOUND", message: "Post not found." });
  });

  describe("the projection key sets", () => {
    it("publicUserColumns is exactly the public profile shape — widening it fails here", async () => {
      expect(Object.keys(publicUserColumns).sort()).toEqual(
        [
          "bannerImage",
          "bio",
          "createdAt",
          "displayUsername",
          "id",
          "image",
          "isPrivate",
          "name",
          "username",
        ].sort(),
      );

      const [row] = await db.select(publicUserColumns).from(user).where(eq(user.id, ids.viewer));
      expect(Object.keys(row).sort()).toEqual(Object.keys(publicUserColumns).sort());
      expect(row).not.toHaveProperty("email");
      expect(row).not.toHaveProperty("emailVerified");
      expect(row).not.toHaveProperty("twoFactorEnabled");
      expect(row).not.toHaveProperty("lastLoginMethod");
      expect(row).not.toHaveProperty("themePreference");
      expect(row).not.toHaveProperty("localePreference");
      expect(row).not.toHaveProperty("dateOfBirth");
    });
  });
});
