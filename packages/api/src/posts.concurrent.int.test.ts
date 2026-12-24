import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { drizzle } from "drizzle-orm/node-postgres";
import { sql } from "drizzle-orm";
import type { PgDatabase } from "@my-tuums/db";
import * as pgSchema from "@my-tuums/db/schema";
import { createPgTestDatabase, type PgTestDatabase } from "@my-tuums/db/testing";
import { deletePost, editPost } from "./post-mutations.js";
import { publishPost } from "./post-publication.js";
import { beginPostMediaUpload } from "./post-media-upload.js";
import { addPostReaction, removePostReaction } from "./post-reactions.js";
import { cleanupMediaIntents } from "./media-intents.js";
import { blockUser } from "./moderation.js";
import { isRetryableTransactionError } from "./transactions.js";

/**
 * Eight two-writer races, each replayed 100 times on two real connections with
 * both operations started together. After every round the stored rows,
 * notices, counts and files are checked: an edit never loses a version, a
 * published image is never cleaned, a reply never exists without its parent's
 * event, and a retryable error never reaches the caller.
 */

const ROUNDS = 100;

let pgDb: PgTestDatabase;

type Conn = { db: PgDatabase; release: () => void };

async function connect(): Promise<Conn> {
  const client = await pgDb.connect();
  return { db: drizzle(client, { schema: pgSchema }), release: () => client.release(true) };
}

async function insertUser(id: string): Promise<void> {
  await pgDb.pool.query(
    `insert into "user" (id, name, email, email_verified, username, role)
     values ($1, $1, $1 || '@example.test', true, $1, 'user') on conflict (id) do nothing`,
    [id],
  );
}

async function insertPost(id: string, authorId: string, content: string, parentId?: string) {
  await pgDb.pool.query(
    `insert into post (id, author_id, content, parent_id) values ($1, $2, $3, $4)`,
    [id, authorId, content, parentId ?? null],
  );
}

async function reset(prefix: string): Promise<void> {
  await pgDb.pool.query(`delete from post where author_id like $1 or id like $1`, [`${prefix}%`]);
  await pgDb.pool.query("delete from notification where recipient_id like $1 or actor_id like $1", [
    `${prefix}%`,
  ]);
  await pgDb.pool.query("delete from media_intent where scope like $1", [`post:${prefix}%`]);
  await pgDb.pool.query("delete from user_block where blocker_id like $1 or blocked_id like $1", [
    `${prefix}%`,
  ]);
  await pgDb.pool.query("delete from follow where follower_id like $1 or following_id like $1", [
    `${prefix}%`,
  ]);
  await pgDb.pool.query(`update "user" set banned = false, is_private = false where id like $1`, [
    `${prefix}%`,
  ]);
}

async function race<T, U>(first: () => Promise<T>, second: () => Promise<U>) {
  const settled = await Promise.allSettled([first(), second()]);
  for (const result of settled) {
    if (result.status === "rejected" && result.reason instanceof Error) {
      expect(
        isRetryableTransactionError(result.reason),
        "a retryable error reached the caller",
      ).toBe(false);
    }
  }
  return settled;
}

function isFulfilled<T>(result: PromiseSettledResult<T>): result is PromiseFulfilledResult<T> {
  return result.status === "fulfilled";
}

/** The error code behind a refusal; these fixtures reject only with AppError. */
function errorCode(result: PromiseRejectedResult): string | undefined {
  // SAFETY: the fixture's refusals are AppError values, whose `code` is a string.
  return (result.reason as { code?: string }).code;
}

async function scalar(query: string, values: unknown[]): Promise<number> {
  const result = await pgDb.pool.query<{ n: number }>(query, values);
  return result.rows[0].n;
}

beforeAll(async () => {
  pgDb = await createPgTestDatabase();
  for (const prefix of [
    "r-ll",
    "r-lb",
    "r-ld",
    "r-ee",
    "r-ed",
    "r-rd",
    "r-pc",
    "r-pb",
    "r-ru",
    "r-da",
  ]) {
    await insertUser(`${prefix}-a`);
    await insertUser(`${prefix}-b`);
    await insertUser(`${prefix}-c`);
  }
});

afterAll(async () => {
  await pgDb.drop();
});

describe("two writers on one post", () => {
  it("like vs like: one row, one notice, the same count", async () => {
    const [one, two] = await Promise.all([connect(), connect()]);
    try {
      for (let round = 0; round < ROUNDS; round += 1) {
        await reset("r-ll");
        const postId = `r-ll-post-${round}`;
        await insertPost(postId, "r-ll-a", "like target");
        const results = await race(
          () => addPostReaction(one.db, { postId, actorId: "r-ll-b", kind: "like" }),
          () => addPostReaction(two.db, { postId, actorId: "r-ll-b", kind: "like" }),
        );
        expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(2);
        expect(
          await scalar("select count(*)::int as n from post_like where post_id = $1", [postId]),
        ).toBe(1);
        expect(
          await scalar(
            "select count(*)::int as n from notification where post_id = $1 and type = 'like'",
            [postId],
          ),
        ).toBe(1);
      }
    } finally {
      one.release();
      two.release();
    }
  }, 120_000);

  // Neither like crosses the limit alone: without the author's lock both would
  // count one short, and the badge would never be earned.
  it("like vs like at a badge limit: the author still earns it, once", async () => {
    const [one, two] = await Promise.all([connect(), connect()]);
    const postId = "r-lb-post";
    try {
      await insertPost(postId, "r-lb-a", "almost there");
      await pgDb.pool.query(
        `with fans as (
           insert into "user" (id, name, email, email_verified)
           select 'r-lb-fan-' || g, 'fan', 'r-lb-fan-' || g || '@example.test', true
           from generate_series(1, 9999) as g returning id
         ) insert into post_like (post_id, user_id) select $1, id from fans`,
        [postId],
      );
      for (let round = 0; round < ROUNDS; round += 1) {
        await pgDb.pool.query("delete from post_like where post_id = $1 and user_id = any($2)", [
          postId,
          ["r-lb-b", "r-lb-c"],
        ]);
        await pgDb.pool.query("delete from user_badge where user_id = 'r-lb-a'");
        const counts = await race(
          () => addPostReaction(one.db, { postId, actorId: "r-lb-b", kind: "like" }),
          () => addPostReaction(two.db, { postId, actorId: "r-lb-c", kind: "like" }),
        );
        expect(counts.map((count) => isFulfilled(count) && count.value).sort()).toEqual([
          10_000, 10_001,
        ]);
        const { rows } = await pgDb.pool.query(
          "select badge from user_badge where user_id = 'r-lb-a'",
        );
        expect(rows, `round ${round}`).toEqual([{ badge: "noticed" }]);
      }
    } finally {
      one.release();
      two.release();
    }
  }, 120_000);

  it("like vs author delete: the tombstone wins or the like does, never both lost", async () => {
    const [one, two] = await Promise.all([connect(), connect()]);
    try {
      for (let round = 0; round < ROUNDS; round += 1) {
        await reset("r-ld");
        const postId = `r-ld-post-${round}`;
        await insertPost(postId, "r-ld-a", "delete target");
        const results = await race(
          () => addPostReaction(one.db, { postId, actorId: "r-ld-b", kind: "like" }),
          () => deletePost(two.db, "r-ld-a", postId),
        );
        expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(2);
        expect(
          await scalar(
            "select count(*)::int as n from post where id = $1 and deleted_at is not null",
            [postId],
          ),
        ).toBe(1);
        expect(
          await scalar("select count(*)::int as n from post_like where post_id = $1", [postId]),
        ).toBe(1);
      }
    } finally {
      one.release();
      two.release();
    }
  }, 120_000);

  it("edit vs edit: every version is kept exactly once", async () => {
    const [one, two] = await Promise.all([connect(), connect()]);
    try {
      for (let round = 0; round < ROUNDS; round += 1) {
        await reset("r-ee");
        const postId = `r-ee-post-${round}`;
        const seed = `seed ${round}`;
        await insertPost(postId, "r-ee-a", seed);
        const first = `first writer ${round}`;
        const second = `second writer ${round}`;
        const results = await race(
          () => editPost(one.db, "r-ee-a", postId, first),
          () => editPost(two.db, "r-ee-a", postId, second),
        );
        expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(2);
        const row = await pgDb.pool.query<{ content: string }>(
          "select content from post where id = $1",
          [postId],
        );
        const history = await pgDb.pool.query<{ content: string }>(
          "select content from post_edit where post_id = $1",
          [postId],
        );
        const versions = [row.rows[0].content, ...history.rows.map((h) => h.content)];
        expect(new Set(versions), `round ${round}`).toEqual(new Set([seed, first, second]));
        expect(versions).toHaveLength(3);
      }
    } finally {
      one.release();
      two.release();
    }
  }, 120_000);

  it("edit vs delete: a tombstone or an edit history, never a lost version", async () => {
    const [one, two] = await Promise.all([connect(), connect()]);
    try {
      for (let round = 0; round < ROUNDS; round += 1) {
        await reset("r-ed");
        const postId = `r-ed-post-${round}`;
        await insertPost(postId, "r-ed-a", `seed ${round}`);
        const edit = `edited ${round}`;
        const results = await race(
          () => editPost(one.db, "r-ed-a", postId, edit),
          () => deletePost(two.db, "r-ed-a", postId),
        );
        expect(isFulfilled(results[1]), "delete always succeeds").toBe(true);
        const tombstoned = await scalar(
          "select count(*)::int as n from post where id = $1 and deleted_at is not null",
          [postId],
        );
        expect(tombstoned).toBe(1);
        const history = await scalar(
          "select count(*)::int as n from post_edit where post_id = $1",
          [postId],
        );
        if (isFulfilled(results[0])) {
          expect(history).toBe(1);
        } else {
          expect(errorCode(results[0])).toBe("BAD_REQUEST");
          expect(history).toBe(0);
        }
      }
    } finally {
      one.release();
      two.release();
    }
  }, 120_000);

  it("reply vs parent delete: the reply survives the tombstone", async () => {
    const [one, two] = await Promise.all([connect(), connect()]);
    try {
      for (let round = 0; round < ROUNDS; round += 1) {
        await reset("r-rd");
        const parentId = `r-rd-post-${round}`;
        const replyId = `r-rd-reply-${round}`;
        await insertPost(parentId, "r-rd-a", "parent");
        const results = await race(
          () =>
            publishPost(one.db, {
              postId: replyId,
              authorId: "r-rd-b",
              content: "reply",
              parentId,
              quotedPostId: null,
              isPrivate: false,
              attachments: [],
            }),
          () => deletePost(two.db, "r-rd-a", parentId),
        );
        expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(2);
        expect(await scalar("select count(*)::int as n from post where id = $1", [replyId])).toBe(
          1,
        );
        expect(
          await scalar(
            "select count(*)::int as n from post where id = $1 and deleted_at is not null",
            [parentId],
          ),
        ).toBe(1);
        expect(
          await scalar(
            "select count(*)::int as n from notification where post_id = $1 and type = 'reply' and recipient_id = 'r-rd-a'",
            [replyId],
          ),
        ).toBe(1);
      }
    } finally {
      one.release();
      two.release();
    }
  }, 120_000);

  it("publish with images vs cleanup: a published image is never deleted", async () => {
    const [one, two] = await Promise.all([connect(), connect()]);
    try {
      for (let round = 0; round < ROUNDS; round += 1) {
        await reset("r-pc");
        const postId = `r-pc-post-${round}`;
        const key = `posts/r-pc-b/${postId}/image.png`;
        const mediaPath = `/media/${key}`;
        const files = new Set([key]);
        const removed: string[] = [];
        const storage = {
          remove: (objectKey: string) => {
            removed.push(objectKey);
            files.delete(objectKey);
            return Promise.resolve();
          },
        };

        await beginPostMediaUpload(one.db, postId, [key]);
        const results = await race(
          () =>
            publishPost(one.db, {
              postId,
              authorId: "r-pc-b",
              content: "image post",
              parentId: null,
              quotedPostId: null,
              isPrivate: false,
              imageUpload: true,
              attachments: [
                {
                  postId,
                  position: 0,
                  mediaPath,
                  contentType: "image/png",
                  byteSize: 24,
                  width: 2,
                  height: 2,
                },
              ],
            }),
          () => cleanupMediaIntents(two.db, storage, `post:${postId}`),
        );
        expect(isFulfilled(results[0]), `round ${round}: publication succeeds`).toBe(true);
        const published = await scalar("select count(*)::int as n from post where id = $1", [
          postId,
        ]);
        expect(published).toBe(1);
        expect(removed, `round ${round}: cleanup took a live upload`).toEqual([]);
        expect(files.has(key)).toBe(true);
      }
    } finally {
      one.release();
      two.release();
    }
  }, 120_000);

  it("a cleaned upload can never be published", async () => {
    const postId = randomUUID();
    const key = `posts/${randomUUID()}/${postId}/${randomUUID()}.png`;
    const files = new Set([key]);
    const storage = {
      remove: (objectKey: string) => {
        files.delete(objectKey);
        return Promise.resolve();
      },
    };

    await beginPostMediaUpload(pgDb.database, postId, [key]);
    // Expiry is the cleanup predicate; publication's claim requires it live.
    await pgDb.pool.query(
      "update media_intent set ready_at = clock_timestamp() - interval '1 minute' where scope = $1",
      [`post:${postId}`],
    );
    const cleaned = await cleanupMediaIntents(pgDb.database, storage, `post:${postId}`);
    expect(cleaned.completed).toBe(1);
    expect(files.has(key)).toBe(false);

    await expect(
      publishPost(pgDb.database, {
        postId,
        authorId: "r-pc-b",
        content: "too late",
        parentId: null,
        quotedPostId: null,
        isPrivate: false,
        imageUpload: true,
        attachments: [
          {
            postId,
            position: 0,
            mediaPath: `/media/${key}`,
            contentType: "image/png",
            byteSize: 24,
            width: 2,
            height: 2,
          },
        ],
      }),
    ).rejects.toThrow();
    expect(await scalar("select count(*)::int as n from post where id = $1", [postId])).toBe(0);
    expect(
      await scalar("select count(*)::int as n from post_attachment where post_id = $1", [postId]),
    ).toBe(0);
  });

  it("a published upload leaves cleanup nothing to take", async () => {
    const postId = randomUUID();
    const key = `posts/${randomUUID()}/${postId}/${randomUUID()}.png`;
    const files = new Set([key]);
    const removed: string[] = [];
    const storage = {
      remove: (objectKey: string) => {
        removed.push(objectKey);
        files.delete(objectKey);
        return Promise.resolve();
      },
    };

    await beginPostMediaUpload(pgDb.database, postId, [key]);
    await publishPost(pgDb.database, {
      postId,
      authorId: "r-pc-b",
      content: "published",
      parentId: null,
      quotedPostId: null,
      isPrivate: false,
      imageUpload: true,
      attachments: [
        {
          postId,
          position: 0,
          mediaPath: `/media/${key}`,
          contentType: "image/png",
          byteSize: 24,
          width: 2,
          height: 2,
        },
      ],
    });
    await pgDb.pool.query(
      "update media_intent set ready_at = clock_timestamp() - interval '1 minute' where scope = $1",
      [`post:${postId}`],
    );
    await cleanupMediaIntents(pgDb.database, storage, `post:${postId}`);

    expect(removed).toEqual([]);
    expect(files.has(key)).toBe(true);
    expect(await scalar("select count(*)::int as n from post where id = $1", [postId])).toBe(1);
  });

  it("publish vs block: no reply exists when the block wins; no orphan when it loses", async () => {
    const [one, two] = await Promise.all([connect(), connect()]);
    try {
      for (let round = 0; round < ROUNDS; round += 1) {
        await reset("r-pb");
        const parentId = `r-pb-post-${round}`;
        const replyId = `r-pb-reply-${round}`;
        await insertPost(parentId, "r-pb-a", "parent");
        const key = `posts/r-pb-b/${replyId}/a.png`;
        await beginPostMediaUpload(one.db, replyId, [key]);
        const results = await race(
          () =>
            publishPost(one.db, {
              postId: replyId,
              authorId: "r-pb-b",
              content: "reply before block",
              parentId,
              quotedPostId: null,
              isPrivate: false,
              imageUpload: true,
              attachments: [
                {
                  postId: replyId,
                  position: 0,
                  mediaPath: `/media/${key}`,
                  contentType: "image/png",
                  byteSize: 24,
                  width: 2,
                  height: 2,
                },
              ],
            }),
          () => blockUser(two.db, "r-pb-a", "r-pb-b"),
        );
        if (isFulfilled(results[0])) {
          expect(await scalar("select count(*)::int as n from post where id = $1", [replyId])).toBe(
            1,
          );
          expect(
            await scalar(
              "select count(*)::int as n from notification where post_id = $1 and type = 'reply'",
              [replyId],
            ),
          ).toBe(1);
        } else {
          expect(errorCode(results[0])).toBe("NOT_FOUND");
          expect(await scalar("select count(*)::int as n from post where id = $1", [replyId])).toBe(
            0,
          );
          expect(
            await scalar("select count(*)::int as n from post_attachment where post_id = $1", [
              replyId,
            ]),
          ).toBe(0);
          expect(
            await scalar("select count(*)::int as n from notification where post_id = $1", [
              replyId,
            ]),
          ).toBe(0);
        }
      }
    } finally {
      one.release();
      two.release();
    }
  }, 120_000);

  it("repost vs unrepost: one row or none, never two", async () => {
    const [one, two] = await Promise.all([connect(), connect()]);
    try {
      for (let round = 0; round < ROUNDS; round += 1) {
        await reset("r-ru");
        const postId = `r-ru-post-${round}`;
        await insertPost(postId, "r-ru-a", "repost target");
        await race(
          () => addPostReaction(one.db, { postId, actorId: "r-ru-b", kind: "repost" }),
          () => removePostReaction(two.db, { postId, actorId: "r-ru-b", kind: "repost" }),
        );
        const rows = await scalar("select count(*)::int as n from post_repost where post_id = $1", [
          postId,
        ]);
        expect(rows === 0 || rows === 1, `round ${round}: ${rows} rows`).toBe(true);
        const notices = await scalar(
          "select count(*)::int as n from notification where post_id = $1 and type = 'repost'",
          [postId],
        );
        // Notifications are history (notifications.int.test.ts: "an unrepost
        // removes nothing"): the repost happened exactly once in either order,
        // so exactly one notice remains, whether or not the row survived.
        expect(notices, `round ${round}: ${rows} rows`).toBe(1);
      }
      // The order the race rarely produces: the repost commits, then the undo.
      await reset("r-ru");
      const postId = "r-ru-post-ordered";
      await insertPost(postId, "r-ru-a", "repost target");
      await addPostReaction(one.db, { postId, actorId: "r-ru-b", kind: "repost" });
      await removePostReaction(two.db, { postId, actorId: "r-ru-b", kind: "repost" });
      expect(
        await scalar("select count(*)::int as n from post_repost where post_id = $1", [postId]),
      ).toBe(0);
      expect(
        await scalar(
          "select count(*)::int as n from notification where post_id = $1 and type = 'repost'",
          [postId],
        ),
      ).toBe(1);
    } finally {
      one.release();
      two.release();
    }
  }, 120_000);

  it("delete account vs reply: the reply never lands, or it survives under a tombstone", async () => {
    const [one, two] = await Promise.all([connect(), connect()]);
    try {
      for (let round = 0; round < ROUNDS; round += 1) {
        await reset("r-da");
        const parentId = `r-da-post-${round}`;
        const replyId = `r-da-reply-${round}`;
        await insertPost(parentId, "r-da-a", "parent");
        const [published] = await race(
          () =>
            publishPost(one.db, {
              postId: replyId,
              authorId: "r-da-b",
              content: "reply to a doomed parent",
              parentId,
              quotedPostId: null,
              isPrivate: false,
              attachments: [],
            }),
          () => two.db.execute(sql`delete from "user" where id = ${"r-da-a"}`),
        );
        // The user row lock orders the two: a reply that committed first keeps
        // its parent as a tombstone (docs/product.md); one that lost finds no parent.
        const landed = published.status === "fulfilled";
        if (!landed) expect(errorCode(published)).toBe("NOT_FOUND");
        const rows = async (id: string) =>
          scalar("select count(*)::int as n from post where id = $1", [id]);
        expect(await rows(parentId)).toBe(landed ? 1 : 0);
        expect(await rows(replyId)).toBe(landed ? 1 : 0);
        if (landed) {
          expect(
            await scalar(
              "select count(*)::int as n from post where id = $1 and author_id is null",
              [parentId],
            ),
          ).toBe(1);
        }
        expect(
          await scalar("select count(*)::int as n from notification where post_id = $1", [replyId]),
        ).toBe(0);
        await insertUser("r-da-a");
      }
    } finally {
      one.release();
      two.release();
    }
  }, 120_000);
});
