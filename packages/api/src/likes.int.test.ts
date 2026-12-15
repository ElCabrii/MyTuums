import { api } from "./testing/api.js";
import { closeDb } from "./testing/runtime.js";
import { randomUUID } from "node:crypto";

import { user } from "@my-tuums/db/schema";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { contextFor, createTestUser, seedPosts, truncateAll } from "./testing/harness.js";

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

describe("post.like / post.unlike", () => {
  it("liking an unknown post is NOT_FOUND", async () => {
    const liker = await createTestUser();
    await expect(
      api.post.like(contextFor(liker), { postId: randomUUID() }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("liking twice is idempotent — the (post_id, user_id) primary key IS the rule; onConflictDoNothing is just the mechanism that avoids erroring on the duplicate", async () => {
    const author = await createTestUser();
    const liker = await createTestUser();
    const [target] = await seedPosts(author.id, 1);

    const first = await api.post.like(contextFor(liker), { postId: target.id });
    const second = await api.post.like(contextFor(liker), { postId: target.id });

    expect(first.likeCount).toBe(1);
    expect(second.likeCount).toBe(1);
  });

  it("unliking a post the viewer never liked is a no-op, not an error", async () => {
    const author = await createTestUser();
    const viewer = await createTestUser();
    const [target] = await seedPosts(author.id, 1);

    const result = await api.post.unlike(contextFor(viewer), { postId: target.id });

    expect(result.viewerHasLiked).toBe(false);
    expect(result.likeCount).toBe(0);
  });

  it("two different users liking the same post gives likeCount: 2, and viewerHasLiked is per-viewer", async () => {
    const author = await createTestUser();
    const alice = await createTestUser();
    const bob = await createTestUser();
    const stranger = await createTestUser();
    const [target] = await seedPosts(author.id, 1);

    await api.post.like(contextFor(alice), { postId: target.id });
    const bobResult = await api.post.like(contextFor(bob), { postId: target.id });
    expect(bobResult.likeCount).toBe(2);

    const [fromAlice, fromBob, fromStranger] = await Promise.all([
      api.post.thread(contextFor(alice), { postId: target.id }),
      api.post.thread(contextFor(bob), { postId: target.id }),
      api.post.thread(contextFor(stranger), { postId: target.id }),
    ]);

    expect(fromAlice.post.viewerHasLiked).toBe(true);
    expect(fromBob.post.viewerHasLiked).toBe(true);
    expect(fromStranger.post.viewerHasLiked).toBe(false);
  });

  it("the count returned by like/unlike matches what post.list and post.thread subsequently report", async () => {
    const author = await createTestUser();
    const liker = await createTestUser();
    const [target] = await seedPosts(author.id, 1);

    const likeResult = await api.post.like(contextFor(liker), { postId: target.id });
    const [threadAfterLike, listAfterLike] = await Promise.all([
      api.post.thread(contextFor(liker), { postId: target.id }),
      api.post.list(contextFor(liker), { authorId: author.id }),
    ]);
    expect(threadAfterLike.post.likeCount).toBe(likeResult.likeCount);
    expect(listAfterLike.items.find((i) => i.id === target.id)!.likeCount).toBe(
      likeResult.likeCount,
    );

    const unlikeResult = await api.post.unlike(contextFor(liker), { postId: target.id });
    const threadAfterUnlike = await api.post.thread(contextFor(liker), { postId: target.id });
    expect(threadAfterUnlike.post.likeCount).toBe(unlikeResult.likeCount);
  });

  it("deleting a user cascades their likes off the post's count", async () => {
    const author = await createTestUser();
    const liker = await createTestUser();
    const [target] = await seedPosts(author.id, 1);

    await api.post.like(contextFor(liker), { postId: target.id });
    const before = await api.post.thread(contextFor(author), { postId: target.id });
    expect(before.post.likeCount).toBe(1);

    // post_like.user_id references user.id with onDelete: "cascade". Deleting
    // the liker directly (there's no delete-user procedure) is what actually
    // exercises the FK's cascade, rather than an application-level
    // decrement that could paper over a missing cascade in the schema.
    await author.context.db.delete(user).where(eq(user.id, liker.id));

    const after = await api.post.thread(contextFor(author), { postId: target.id });
    expect(after.post.likeCount).toBe(0);
  });
});
