import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { createPgDatabase, type PgDatabase } from "@my-tuums/db/pg";
import { createPgTestDatabase, type PgTestDatabase } from "@my-tuums/db/pg/testing";
import { beginPostMediaUpload } from "./post-media-upload.js";
import { publishPost } from "./post-publication.js";
import { addPostBookmark } from "./post-reactions.js";
import { listPosts } from "./posts.js";

/**
 * The write and cursor boundaries that must answer a clean domain error rather
 * than a raw Postgres SQLSTATE: a bookmark by a vanished account or onto a
 * vanished post (23503), and a cursor with a NUL or a pre-year-1 date
 * (22021/22008).
 */

let pgDb: PgTestDatabase;
let db: PgDatabase;
let viewer: string;
let author: string;
let target: string;

async function insertUser(id: string): Promise<void> {
  await db.execute(sql`
    insert into "user" (id, name, email, email_verified, username)
    values (${id}, ${id}, ${`${id}@example.test`}, true, ${id})`);
}

interface EventCursorPayload {
  createdAt: string;
  first: string;
  second?: string;
}

function cursor(payload: EventCursorPayload): string {
  return Buffer.from(JSON.stringify(payload)).toString("base64url");
}

beforeAll(async () => {
  pgDb = await createPgTestDatabase();
  db = createPgDatabase(pgDb.pool);
  viewer = "guard-viewer";
  author = "guard-author";
  target = randomUUID();
  await insertUser(viewer);
  await insertUser(author);
  await db.execute(sql`
    insert into post (id, author_id, content) values (${target}, ${author}, 'guard target')`);
});

afterAll(async () => {
  await pgDb.drop();
});

describe("bookmark boundaries", () => {
  it("answers INTERNAL_SERVER_ERROR for an account deleted before the write", async () => {
    const gone = "guard-gone";
    await insertUser(gone);
    await db.execute(sql`delete from "user" where id = ${gone}`);
    await expect(addPostBookmark(db, target, gone)).rejects.toMatchObject({
      code: "INTERNAL_SERVER_ERROR",
    });
  });

  it("answers NOT_FOUND for a post deleted between the check and the insert", async () => {
    // Simulate the interleaving: the real insert's builder is wrapped so the
    // post is hard-deleted on another connection, committed, before the
    // insert executes. A trigger cannot do this — its delete rolls back with
    // the failed statement.
    const insert = db.insert.bind(db);
    const racingDb: Pick<PgDatabase, "select" | "insert"> = {
      select: db.select.bind(db),
      // SAFETY: the production call only uses `insert(...).values(...)
      // .onConflictDoNothing()`, which this wrapper keeps; the cast only
      // narrows the builder's wider fluent surface away.
      insert: ((table: Parameters<typeof insert>[0]) => {
        const builder = insert(table);
        return {
          values: (values: Parameters<typeof builder.values>[0]) => ({
            onConflictDoNothing: async () => {
              await pgDb.pool.query("delete from post where id = $1", [target]);
              return builder.values(values).onConflictDoNothing();
            },
          }),
        };
      }) as typeof db.insert,
    };
    await expect(addPostBookmark(racingDb, target, viewer)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await db.execute(sql`
      insert into post (id, author_id, content) values (${target}, ${author}, 'guard target')
      on conflict (id) do nothing`);
  });
});

describe("cursor boundaries", () => {
  it("refuses a date before year 1 instead of reaching Postgres with 22008", async () => {
    const raw = cursor({ createdAt: "0000-01-01T00:00:00.000Z", first: randomUUID() });
    await expect(
      listPosts(db, { feed: "global", cursor: raw, viewerId: viewer, limit: 2 }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST", message: "Malformed pagination cursor." });
  });

  it("refuses a NUL in the cursor's second id instead of reaching Postgres with 22021", async () => {
    const raw = cursor({
      createdAt: "2026-01-01T00:00:00.000Z",
      first: randomUUID(),
      second: "a\u0000b",
    });
    await expect(
      listPosts(db, { feed: "global", cursor: raw, viewerId: viewer, limit: 2 }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST", message: "Malformed pagination cursor." });
  });
});

describe("post image boundaries", () => {
  const publish = (postId: string, paths: string[], imageUpload: boolean) =>
    publishPost(db, {
      postId,
      authorId: author,
      content: "images",
      parentId: null,
      quotedPostId: null,
      isPrivate: false,
      imageUpload,
      attachments: paths.map((mediaPath, position) => ({
        postId,
        position,
        mediaPath,
        contentType: "image/png",
        byteSize: 24,
        width: 2,
        height: 2,
      })),
    });

  it("publishes exactly the images its upload recorded", async () => {
    const uploaded = ["a", "b"].map((name) => `posts/${author}/${randomUUID()}-${name}.png`);
    const paths = uploaded.map((key) => `/media/${key}`);
    const other = `/media/posts/someone-else/${randomUUID()}.png`;
    for (const [wrong, imageUpload] of [
      [[paths[0], other], true],
      [[paths[0]], true],
      [[], true],
      [paths, false],
    ] as const) {
      const postId = randomUUID();
      await beginPostMediaUpload(db, postId, uploaded);
      await expect(publish(postId, [...wrong], imageUpload)).rejects.toMatchObject({
        code: "INTERNAL_SERVER_ERROR",
      });
      const kept = await db.execute(
        sql`select paths from media_intent where scope = ${`post:${postId}`}`,
      );
      expect(kept.rows).toEqual([{ paths }]);
    }
    const postId = randomUUID();
    await beginPostMediaUpload(db, postId, uploaded);
    await expect(publish(postId, [...paths].reverse(), true)).resolves.toMatchObject({
      id: postId,
    });
  });
});
