import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import {
  mediaIntent,
  notification,
  post,
  postAttachment,
  user,
  userBlock,
} from "@my-tuums/db/schema";
import { db } from "./testing/runtime.js";
import {
  createTestUser,
  expirePostMediaUpload,
  postMediaUploads,
  testStorage,
  testStorageObjects,
  truncateAll,
} from "./testing/harness.js";
import { publishPost, resolvePostTarget } from "./post-publication.js";
import { cleanupMediaIntents, readMediaReferences } from "./media-intents.js";
import { beginPostMediaUpload } from "./post-media-upload.js";
import { postAttachmentRows, preparePostAttachments, writePostAttachments } from "./post-media.js";

beforeEach(truncateAll);
afterAll(truncateAll);

describe("post publication", () => {
  it("commits a reply and its notice together and suppresses self-notices", async () => {
    const author = await createTestUser();
    const recipient = await createTestUser();
    const [parent] = await db
      .insert(post)
      .values({ authorId: recipient.id, content: "Parent" })
      .returning();
    const postId = crypto.randomUUID();
    await publishPost(db, {
      postId,
      authorId: author.id,
      content: "Reply",
      parentId: parent.id,
      parentAuthorId: recipient.id,
      quotedPostId: null,
      isPrivate: false,
      attachments: [],
    });
    expect(
      await db.select().from(notification).where(eq(notification.postId, postId)),
    ).toMatchObject([{ recipientId: recipient.id, actorId: author.id, type: "reply" }]);
    const selfReplyId = crypto.randomUUID();
    await publishPost(db, {
      postId: selfReplyId,
      authorId: recipient.id,
      content: "Self reply",
      parentId: parent.id,
      parentAuthorId: recipient.id,
      quotedPostId: null,
      isPrivate: false,
      attachments: [],
    });
    expect(
      await db.select().from(notification).where(eq(notification.postId, selfReplyId)),
    ).toEqual([]);
  });

  it.each([
    ["reply", "parentId", "The post you replied to no longer exists."],
    ["quote", "quotedPostId", "The post you quoted no longer exists."],
  ] as const)(
    "refuses a %s whose target hid itself after it was resolved",
    async (type, field, message) => {
      const author = await createTestUser();
      const targetAuthor = await createTestUser();
      const [target] = await db
        .insert(post)
        .values({ authorId: targetAuthor.id, content: "Target" })
        .returning();
      expect(await resolvePostTarget(db, author.id, target.id)).toBeDefined();
      await db.insert(userBlock).values({ blockerId: targetAuthor.id, blockedId: author.id });
      const postId = crypto.randomUUID();
      await expect(
        publishPost(db, {
          postId,
          authorId: author.id,
          content: "Late",
          parentId: field === "parentId" ? target.id : null,
          quotedPostId: field === "quotedPostId" ? target.id : null,
          parentAuthorId: field === "parentId" ? targetAuthor.id : undefined,
          quotedAuthorId: field === "quotedPostId" ? targetAuthor.id : undefined,
          isPrivate: false,
          attachments: [],
        }),
      ).rejects.toMatchObject({ code: "NOT_FOUND", message });
      expect(await db.select().from(post).where(eq(post.id, postId))).toEqual([]);
      expect(await db.select().from(notification).where(eq(notification.type, type))).toEqual([]);
    },
  );

  it("rolls back attachments and the post when a later notice cannot commit", async () => {
    const author = await createTestUser();
    const postId = crypto.randomUUID();
    const prepared = preparePostAttachments(author.id, postId, [
      { bytes: new Uint8Array([1]), type: "image/png", width: 1, height: 1 },
    ]);
    await beginPostMediaUpload(
      db,
      postId,
      prepared.map(({ key }) => key),
    );
    await expect(
      publishPost(db, {
        postId,
        authorId: author.id,
        content: "Atomic failure",
        parentId: null,
        quotedPostId: null,
        quotedAuthorId: "deleted-recipient",
        isPrivate: false,
        attachments: postAttachmentRows(prepared),
        imageUpload: true,
      }),
    ).rejects.toThrow();
    expect(await db.select().from(post).where(eq(post.id, postId))).toEqual([]);
    expect(await db.select().from(postAttachment).where(eq(postAttachment.postId, postId))).toEqual(
      [],
    );
    expect(await postMediaUploads(db, postId)).toHaveLength(1);
  });

  it("consumes an upload only when publication succeeds, and rejects expired publication", async () => {
    const author = await createTestUser();
    const postId = crypto.randomUUID();
    const prepared = preparePostAttachments(author.id, postId, [
      { bytes: new Uint8Array([1]), type: "image/png", width: 1, height: 1 },
    ]);
    await beginPostMediaUpload(
      db,
      postId,
      prepared.map(({ key }) => key),
    );
    const args = {
      postId,
      authorId: author.id,
      content: "Image",
      parentId: null,
      quotedPostId: null,
      isPrivate: false,
      attachments: postAttachmentRows(prepared),
      imageUpload: true,
    };
    await expirePostMediaUpload(db, postId, new Date(0));
    await expect(publishPost(db, args)).rejects.toThrow();
    expect(await db.select().from(post).where(eq(post.id, postId))).toEqual([]);
    await expirePostMediaUpload(db, postId, new Date(Date.now() + 60_000));
    await publishPost(db, args);
    expect(await postMediaUploads(db, postId)).toEqual([]);
    expect(await readMediaReferences(db)).toEqual([{ mediaPath: prepared[0].mediaPath }]);
  });

  it("retains cleanup across account deletion and retries a storage failure", async () => {
    const author = await createTestUser();
    const postId = crypto.randomUUID();
    const prepared = preparePostAttachments(author.id, postId, [
      { bytes: new Uint8Array([1]), type: "image/png", width: 1, height: 1 },
    ]);
    await beginPostMediaUpload(
      db,
      postId,
      prepared.map(({ key }) => key),
    );
    await writePostAttachments(testStorage, prepared);
    await db.delete(user).where(eq(user.id, author.id));
    await expirePostMediaUpload(db, postId, new Date(0));
    expect(
      await cleanupMediaIntents(db, {
        remove: () => Promise.reject(new Error("storage unavailable")),
      }),
    ).toEqual({ completed: 0, failed: 1 });
    // The failed claim waits five minutes; make the retry due.
    await db.update(mediaIntent).set({ readyAt: new Date(0) });
    expect(await cleanupMediaIntents(db, testStorage)).toEqual({ completed: 1, failed: 0 });
    expect(testStorageObjects.has(prepared[0].key)).toBe(false);
    expect(await db.select().from(mediaIntent)).toEqual([]);
  });
});
