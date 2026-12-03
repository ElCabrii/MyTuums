import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { createPgDatabase, type PgDatabase } from "@my-tuums/db/pg";
import * as pg from "@my-tuums/db/pg/schema";
import { createPgTestDatabase, type PgTestDatabase } from "@my-tuums/db/pg/testing";
import { deletePost, editPost } from "./post-mutations.js";
import { publishPost } from "./post-publication.js";
import {
  addPostReaction,
  addPostBookmark,
  removePostBookmark,
  removePostReaction,
} from "./post-reactions.js";
import { cleanupDeletedPostAttachments } from "./post-media.js";
import { blockUser } from "./moderation.js";
import { getThread } from "./posts.js";

/**
 * The write-side refusals and idempotency the D1 suites pin: missing or hidden
 * targets, ownership, tombstones, empty-text rules, repeat writes, and the
 * attachment/video cleanup a delete records. Success races live in
 * `posts.concurrent.test.ts`.
 */

let pgDb: PgTestDatabase;
let db: PgDatabase;

const ids: Record<string, string> = {};
let author: string;
let other: string;
let blocker: string;

async function insertUser(id: string): Promise<void> {
  await db.execute(sql`
    insert into "user" (id, name, email, email_verified, username)
    values (${id}, ${id}, ${`${id}@example.test`}, true, ${id})`);
}

async function insertPost(
  id: string,
  authorId: string,
  content: string,
  extra: Partial<typeof pg.post.$inferInsert> = {},
) {
  await db.insert(pg.post).values({ id, authorId, content, ...extra });
}

beforeAll(async () => {
  pgDb = await createPgTestDatabase();
  db = createPgDatabase(pgDb.pool);
  author = "write-author";
  other = "write-other";
  blocker = "write-blocker";
  await insertUser(author);
  await insertUser(other);
  await insertUser(blocker);

  ids.root = randomUUID();
  ids.reply = randomUUID();
  ids.target = randomUUID();
  await insertPost(ids.root, author, "root");
  await insertPost(ids.reply, other, "reply", { parentId: ids.root });
  await insertPost(ids.target, author, "target");
});

afterAll(async () => {
  await pgDb.drop();
});

describe("publication", () => {
  it("refuses a missing reply or quote target with the matching NOT_FOUND", async () => {
    const postId = randomUUID();
    await expect(
      publishPost(db, {
        postId,
        authorId: other,
        content: "late reply",
        parentId: randomUUID(),
        quotedPostId: null,
        isPrivate: false,
        attachments: [],
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      publishPost(db, {
        postId: randomUUID(),
        authorId: other,
        content: "late quote",
        parentId: null,
        quotedPostId: randomUUID(),
        isPrivate: false,
        attachments: [],
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("publishes a text-only post, reply and quote with imageUpload false and no attachments", async () => {
    const plain = randomUUID();
    await publishPost(db, {
      postId: plain,
      authorId: author,
      content: "text only",
      parentId: null,
      quotedPostId: null,
      isPrivate: false,
      imageUpload: false,
      attachments: [],
    });
    const reply = randomUUID();
    await publishPost(db, {
      postId: reply,
      authorId: other,
      content: "text reply",
      parentId: ids.root,
      quotedPostId: null,
      isPrivate: false,
      imageUpload: false,
      attachments: [],
    });
    const quote = randomUUID();
    await publishPost(db, {
      postId: quote,
      authorId: other,
      content: "text quote",
      parentId: null,
      quotedPostId: ids.target,
      isPrivate: false,
      imageUpload: false,
      attachments: [],
    });
    const posts = await pgDb.pool.query<{ id: string }>("select id from post where id = any($1)", [
      [plain, reply, quote],
    ]);
    expect(posts.rowCount).toBe(3);
    const notices = await pgDb.pool.query<{ type: string }>(
      "select type from notification where post_id = any($1) order by type",
      [[reply, quote]],
    );
    expect(notices.rows.map((row) => row.type)).toEqual(["quote", "reply"]);
    expect(
      await pgDb.pool
        .query("select 1 from post_attachment where post_id = any($1)", [[plain, reply, quote]])
        .then((result) => result.rowCount),
    ).toBe(0);
    expect(
      await pgDb.pool
        .query("select 1 from media_intent where scope = any($1)", [
          [plain, reply, quote].map((id) => `post:${id}`),
        ])
        .then((result) => result.rowCount),
    ).toBe(0);
  });

  it("suppresses a self-reply and a self-quote notice", async () => {
    const selfReply = randomUUID();
    await publishPost(db, {
      postId: selfReply,
      authorId: author,
      content: "self reply",
      parentId: ids.root,
      quotedPostId: null,
      isPrivate: false,
      attachments: [],
    });
    const selfQuote = randomUUID();
    await publishPost(db, {
      postId: selfQuote,
      authorId: author,
      content: "self quote",
      parentId: null,
      quotedPostId: ids.root,
      isPrivate: false,
      attachments: [],
    });
    const notices = await pgDb.pool.query("select 1 from notification where post_id = any($1)", [
      [selfReply, selfQuote],
    ]);
    expect(notices.rowCount).toBe(0);
  });
});

describe("edit", () => {
  it("refuses a missing post, a stranger, a removed or deleted post, and empty text without images", async () => {
    await expect(editPost(db, author, randomUUID(), "x")).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await expect(editPost(db, other, ids.target, "x")).rejects.toMatchObject({ code: "FORBIDDEN" });

    const removed = randomUUID();
    await insertPost(removed, author, "removed", { removedAt: new Date(), removedReason: "spam" });
    await expect(editPost(db, author, removed, "x")).rejects.toMatchObject({ code: "BAD_REQUEST" });

    const deleted = randomUUID();
    await insertPost(deleted, author, "deleted", { deletedAt: new Date() });
    await expect(editPost(db, author, deleted, "x")).rejects.toMatchObject({ code: "BAD_REQUEST" });

    await expect(editPost(db, author, ids.target, "")).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
  });

  it("allows emptying a post that carries an image, and an equal retry keeps the marker", async () => {
    const withImage = randomUUID();
    await insertPost(withImage, author, "text and image");
    await db.execute(sql`
      insert into post_attachment (id, post_id, position, media_path, content_type, byte_size, width, height)
      values (${randomUUID()}, ${withImage}, 0, ${`/media/posts/${author}/${withImage}/${randomUUID()}.png`},
        'image/png', 24, 2, 2)`);
    const emptied = await editPost(db, author, withImage, "");
    expect(emptied.content).toBe("");

    const first = await editPost(db, author, ids.target, "same words");
    const second = await editPost(db, author, ids.target, "same words");
    expect(second.editedAt?.getTime()).toBe(first.editedAt?.getTime());
    const history = await pgDb.pool.query<{ n: number }>(
      "select count(*)::int as n from post_edit where post_id = $1",
      [ids.target],
    );
    expect(history.rows[0].n).toBe(1);
  });
});

describe("author delete", () => {
  it("refuses a missing post, a stranger and a moderated post", async () => {
    await expect(deletePost(db, author, randomUUID())).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(deletePost(db, other, ids.target)).rejects.toMatchObject({ code: "FORBIDDEN" });
    const removed = randomUUID();
    await insertPost(removed, author, "removed", { removedAt: new Date() });
    await expect(deletePost(db, author, removed)).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("keeps the first tombstone and records attachment and video cleanup", async () => {
    const postId = randomUUID();
    await insertPost(postId, author, "doomed");
    const mediaPath = `/media/posts/${author}/${postId}/${randomUUID()}.png`;
    await db.execute(sql`
      insert into post_attachment (id, post_id, position, media_path, content_type, byte_size, width, height)
      values (${randomUUID()}, ${postId}, 1, ${mediaPath}, 'image/png', 24, 2, 2)`);
    const videoId = randomUUID();
    await db.insert(pg.video).values({
      id: videoId,
      authorId: author,
      postId,
      state: "published",
      byteSize: 100,
      streamCreatorId: `mytuums-test:${videoId}`,
      streamUid: videoId.replaceAll("-", ""),
      playbackWidth: 640,
      playbackHeight: 360,
      playbackDurationSeconds: 4,
      expiresAt: new Date(Date.now() + 3_600_000),
    });
    await db.insert(pg.videoSubmission).values({
      videoId,
      authorId: author,
      postId,
      content: "pending",
      isPrivate: false,
    });
    await db.execute(sql`
      insert into post_attachment (id, post_id, position, media_path, content_type, video_id, byte_size, width, height)
      values (${randomUUID()}, ${postId}, 0, ${`/media/videos/${videoId}/master.m3u8`},
        'application/vnd.apple.mpegurl', ${videoId}, 100, 640, 360)`);

    const first = await deletePost(db, author, postId);
    const second = await deletePost(db, author, postId);
    expect(second.deletedAt.getTime()).toBe(first.deletedAt.getTime());

    expect(
      await pgDb.pool.query("select 1 from post_attachment where post_id = $1", [postId]),
    ).toMatchObject({ rowCount: 0 });
    const video = await pgDb.pool.query<{ state: string; playback_width: number | null }>(
      "select state, playback_width from video where id = $1",
      [videoId],
    );
    expect(video.rows[0]).toEqual({ state: "deleted", playback_width: null });
    expect(
      await pgDb.pool.query("select 1 from video_submission where video_id = $1", [videoId]),
    ).toMatchObject({ rowCount: 0 });
    expect(
      await pgDb.pool.query("select 1 from video_cleanup where video_id = $1", [videoId]),
    ).toMatchObject({ rowCount: 1 });

    // Cleanup intent written by the attachment trigger: the file is removed
    // first, and only then is the row deleted. A failed removal keeps it.
    const intents = await pgDb.pool.query<{ id: string }>(
      "select id from media_intent where scope = $1 and kind = 'cleanup'",
      [`post:${postId}`],
    );
    expect(intents.rowCount).toBeGreaterThanOrEqual(1);
    const key = mediaPath.replace("/media/", "");
    const removed: string[] = [];
    const failing = { remove: () => Promise.reject(new Error("storage down")) };
    await cleanupDeletedPostAttachments(db, failing, postId);
    expect(
      await pgDb.pool.query("select 1 from media_intent where scope = $1", [`post:${postId}`]),
    ).toMatchObject({ rowCount: intents.rowCount });
    await pgDb.pool.query(
      "update media_intent set ready_at = clock_timestamp() - interval '1 minute' where scope = $1",
      [`post:${postId}`],
    );
    await cleanupDeletedPostAttachments(
      db,
      {
        remove: (objectKey: string) => {
          removed.push(objectKey);
          return Promise.resolve();
        },
      },
      postId,
    );
    expect(removed).toContain(key);
    expect(
      await pgDb.pool.query("select 1 from media_intent where scope = $1", [`post:${postId}`]),
    ).toMatchObject({ rowCount: 0 });
  });
});

describe("reactions and bookmarks", () => {
  it("refuses unknown and hidden targets, and keeps the pair idempotent", async () => {
    await expect(
      addPostReaction(db, { postId: randomUUID(), actorId: other, kind: "like" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      addPostReaction(db, { postId: randomUUID(), actorId: other, kind: "repost" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(addPostBookmark(db, randomUUID(), other)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });

    await blockUser(db, blocker, author);
    await expect(
      addPostReaction(db, { postId: ids.target, actorId: blocker, kind: "like" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(addPostBookmark(db, ids.target, blocker)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    const unknownId = randomUUID();
    await expect(removePostBookmark(db, unknownId, other)).resolves.toEqual({
      postId: unknownId,
      viewerHasBookmarked: false,
    });
    await expect(
      removePostReaction(db, { postId: ids.target, actorId: other, kind: "like" }),
    ).resolves.toBe(0);

    await expect(addPostBookmark(db, ids.target, other)).resolves.toEqual({
      postId: ids.target,
      viewerHasBookmarked: true,
    });
    await expect(addPostBookmark(db, ids.target, other)).resolves.toEqual({
      postId: ids.target,
      viewerHasBookmarked: true,
    });
    await expect(
      publishPost(db, {
        postId: randomUUID(),
        authorId: blocker,
        content: "blocked quote",
        parentId: null,
        quotedPostId: ids.target,
        isPrivate: false,
        attachments: [],
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("allows a self-repost and reports the same count on a repeat", async () => {
    const first = await addPostReaction(db, {
      postId: ids.target,
      actorId: author,
      kind: "repost",
    });
    const second = await addPostReaction(db, {
      postId: ids.target,
      actorId: author,
      kind: "repost",
    });
    expect(second).toBe(first);
    expect(first).toBe(1);
  });
});

describe("quotes", () => {
  it("leaves a quote standing with a null card when its original is hard-deleted", async () => {
    const quoteId = randomUUID();
    await publishPost(db, {
      postId: quoteId,
      authorId: other,
      content: "quote of a doomed post",
      parentId: null,
      quotedPostId: ids.root,
      isPrivate: false,
      attachments: [],
    });
    await db.execute(sql`delete from post where id = ${ids.root}`);
    const thread = await getThread(db, { postId: quoteId, viewerId: other });
    expect(thread.post.content).toBe("quote of a doomed post");
    expect(thread.post.quoted).toBeNull();
  });
});
