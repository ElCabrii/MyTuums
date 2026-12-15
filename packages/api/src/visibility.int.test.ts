import { api } from "./testing/api.js";
import { closeDb, db } from "./testing/runtime.js";

import { follow, post, user } from "@my-tuums/db/schema";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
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
import { listFollowers, listFollowing, getProfileByUsername } from "./users.js";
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
