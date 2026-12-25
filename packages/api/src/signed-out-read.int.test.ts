import { api } from "./testing/api.js";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { linkCard, post, user } from "@my-tuums/db/schema";
import { closeDb, db } from "./testing/runtime.js";
import { z } from "zod";
import { anonContext, createTestUser, truncateAll } from "./testing/harness.js";
import { restRequest } from "./testing/rest.js";

beforeAll(async () => {
  await truncateAll();
});

afterAll(async () => {
  await truncateAll();
  await closeDb();
});

/** The card a signed-out reader gets: the REST GET, which only ever reads the cache. */
async function signedOutCard(url: string) {
  const response = await restRequest(`/api/v1/link-cards?url=${encodeURIComponent(url)}`);
  expect(response.status).toBe(200);
  return z
    .object({ card: z.object({ title: z.string().nullable() }).nullable() })
    .parse(await response.json());
}

async function insertPost(row: {
  authorId: string;
  content: string;
  isPrivate?: boolean;
  parentId?: string;
}): Promise<string> {
  const [created] = await db
    .insert(post)
    .values({
      authorId: row.authorId,
      content: row.content,
      isPrivate: row.isPrivate ?? false,
      parentId: row.parentId ?? null,
    })
    .returning({ id: post.id });
  return created.id;
}

/**
 * The signed-out read surface (0.4.0) must stay exactly as public as a
 * permalink: public posts, their public replies and continuation branches are
 * readable, while a followers-only post and a private account's post are not.
 *
 * The reply cases are deliberate and documented in docs/security.md: a reply
 * by a public account carries its own author's visibility, so it stays public
 * even under a private parent; the parent is rendered as `parentPrivate`
 * rather than exposed. The continuation mode is different — it is anchored on
 * the private parent, so it refuses. Breaking either half (hiding the public
 * reply, or admitting the continuation) is a behaviour change this file
 * catches.
 */
describe("signed-out post reads", () => {
  it("(a) hides a public account's followers-only post, thread and continuation, but keeps its public reply and a public card readable", async () => {
    const author = await createTestUser();
    const replier = await createTestUser();
    const privateUrl = "http://127.0.0.1/followers-only-post";
    const privateId = await insertPost({
      authorId: author.id,
      content: `followers only ${privateUrl}`,
      isPrivate: true,
    });
    const replyId = await insertPost({
      authorId: replier.id,
      content: "public reply under a followers-only post",
      parentId: privateId,
    });
    // Embedded as a branch, this answer would name the hidden post's author.
    await insertPost({ authorId: author.id, content: "a public answer", parentId: replyId });

    await expect(api.post.thread(anonContext, { postId: privateId })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });

    // The reply is the replier's public content, not the parent's.
    const replies = await api.post.list(anonContext, { parentId: privateId });
    expect(replies.items.map((item) => item.id)).toEqual([replyId]);
    expect(replies.items[0]).toMatchObject({ parentId: privateId, parentPrivate: true });
    expect(replies).toMatchObject({ continuations: [] });
    const replyThread = await api.post.thread(anonContext, { postId: replyId });
    expect(replyThread.post.id).toBe(replyId);
    expect(replyThread.ancestors).toEqual([]);

    // The continuation branch is anchored on the private parent: refused.
    await expect(api.post.list(anonContext, { continuationRootId: replyId })).rejects.toMatchObject(
      { code: "NOT_FOUND" },
    );

    // A card is URL-keyed public web metadata, so the private post's URL buys
    // a signed-out caller nothing: no cached card, no outbound fetch, no row.
    const card = await signedOutCard(privateUrl);
    expect(card).toEqual({ card: null });
    expect(await db.select().from(linkCard).where(eq(linkCard.url, privateUrl))).toEqual([]);

    // The contrast that stops this test from passing for the wrong reason:
    // a public post from the same account, its reply, and its branch are read.
    const publicUrl = "https://example.com/public-story";
    const publicId = await insertPost({ authorId: author.id, content: `public ${publicUrl}` });
    const publicReplyId = await insertPost({
      authorId: replier.id,
      content: "public reply",
      parentId: publicId,
    });
    const branchId = await insertPost({
      authorId: author.id,
      content: "public branch",
      parentId: publicReplyId,
    });
    await db.insert(linkCard).values({
      url: publicUrl,
      domain: "example.com",
      title: "A public card",
      fetchedAt: new Date(),
    });

    const thread = await api.post.thread(anonContext, { postId: publicId });
    expect(thread.post.id).toBe(publicId);
    const publicReplies = await api.post.list(anonContext, { parentId: publicId });
    expect(publicReplies.items.map((item) => item.id)).toEqual([publicReplyId]);
    const branch = await api.post.list(anonContext, { continuationRootId: publicReplyId });
    expect(branch.items.map((item) => item.id)).toContain(branchId);
    const publicCard = await signedOutCard(publicUrl);
    expect(publicCard.card?.title).toBe("A public card");
  });

  it("(b) hides a private account's post, thread and continuation, but keeps its public reply readable", async () => {
    const author = await createTestUser();
    const replier = await createTestUser();
    await db.update(user).set({ isPrivate: true }).where(eq(user.id, author.id));

    const privateUrl = "http://127.0.0.1/private-account-post";
    const privateId = await insertPost({
      authorId: author.id,
      content: `private account ${privateUrl}`,
    });
    const replyId = await insertPost({
      authorId: replier.id,
      content: "public reply under a private account",
      parentId: privateId,
    });

    await expect(api.post.thread(anonContext, { postId: privateId })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });

    const replies = await api.post.list(anonContext, { parentId: privateId });
    expect(replies.items.map((item) => item.id)).toEqual([replyId]);
    expect(replies.items[0]).toMatchObject({ parentId: privateId, parentPrivate: true });

    await expect(api.post.list(anonContext, { continuationRootId: replyId })).rejects.toMatchObject(
      { code: "NOT_FOUND" },
    );

    const card = await signedOutCard(privateUrl);
    expect(card).toEqual({ card: null });
    expect(await db.select().from(linkCard).where(eq(linkCard.url, privateUrl))).toEqual([]);
  });
});
