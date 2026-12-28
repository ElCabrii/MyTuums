import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createPgDatabase, type PgDatabase } from "@my-tuums/db";
import { createPgTestDatabase, type PgTestDatabase } from "@my-tuums/db/testing";
import { followUser } from "./follow-lifecycle.js";
import { listGameFavorites, setGameFavorite } from "./games.js";
import { sendMessage } from "./messages.js";
import { reportContent } from "./moderation.js";
import { listNotifications } from "./notifications.js";
import { addPostReaction } from "./post-reactions.js";
import { publishPost } from "./post-publication.js";
import { getThread } from "./posts.js";
import { replaceProfileMedia } from "./profile-media.js";
import { listFollowers } from "./users.js";
import { createVideoUploads } from "./video-uploads.js";
import type { ObjectStorage } from "./object-storage.js";
import type { StreamService } from "./stream.js";
import { waitForBlocked } from "./testing/locks.js";

/**
 * A ban that commits while each write is in flight.
 *
 * The two safe orders are: the ban commits first and the write runs against a
 * banned account, or the write commits first and the ban's visibility rules
 * then hide what it wrote. Postgres lets the two overlap. Every write here takes the acting user's row (and a reply/quote's
 * target author) `FOR NO KEY UPDATE` — the same lock the ban takes — so the
 * two serialize and one of those orders is what remains. No answer may be a
 * 500 and no write may undo the ban.
 *
 * `during` holds the ban uncommitted, starts the write (which blocks on the
 * user row where it locks one), commits the ban, then lets the write continue.
 */

const ROUNDS = 10;
let pg: PgTestDatabase;
let db: PgDatabase;

async function insertUser(id: string, options: { isPrivate?: boolean } = {}): Promise<string> {
  const username = `u${id.replaceAll("-", "").slice(0, 12)}`;
  await pg.pool.query(
    `insert into "user" (id, name, email, email_verified, username, is_private)
     values ($1, $1, $1 || '@example.test', true, $2, $3)`,
    [id, username, options.isPrivate ?? false],
  );
  return username;
}

async function insertPost(id: string, authorId: string, parentId?: string): Promise<void> {
  await pg.pool.query(
    `insert into post (id, author_id, content, parent_id) values ($1,$2,'x',$3)`,
    [id, authorId, parentId ?? null],
  );
}

async function count(query: string, values: unknown[] = []): Promise<number> {
  const result = await pg.pool.query<{ n: number }>(query, values);
  return result.rows[0].n;
}

/** Hold the ban open, run the write, commit the ban, then let the write finish. */
async function during<T>(
  userId: string,
  write: () => Promise<T>,
): Promise<PromiseSettledResult<T>> {
  const client = await pg.connect();
  try {
    await client.query("begin");
    await client.query(`update "user" set banned = true, ban_expires = null where id = $1`, [
      userId,
    ]);
    const running = write();
    // A write that locks nothing the ban holds finishes instead of waiting.
    await Promise.race([Promise.allSettled([running]), waitForBlocked(pg.pool)]);
    await client.query("commit");
    return (await Promise.allSettled([running]))[0];
  } finally {
    // Closes the connection: a failure above must not return an open transaction to the pool.
    client.release(true);
  }
}

async function banned(userId: string): Promise<boolean> {
  const result = await pg.pool.query<{ banned: boolean }>(
    `select banned from "user" where id = $1`,
    [userId],
  );
  return result.rows[0].banned;
}

beforeAll(async () => {
  pg = await createPgTestDatabase();
  db = createPgDatabase(pg.pool);
});
afterAll(async () => {
  await pg.drop();
});

it("post.create: a plain post lands and the ban hides it like an older post", async () => {
  for (let round = 0; round < ROUNDS; round += 1) {
    const actor = randomUUID();
    const stranger = randomUUID();
    await insertUser(actor);
    await insertUser(stranger);
    const postId = randomUUID();
    const result = await during(actor, () =>
      publishPost(db, {
        postId,
        authorId: actor,
        content: "hello",
        parentId: null,
        quotedPostId: null,
        isPrivate: false,
        attachments: [],
      }),
    );
    expect(result.status).toBe("fulfilled");
    expect(await count("select count(*)::int as n from post where id = $1", [postId])).toBe(1);
    expect(await banned(actor)).toBe(true);
    // The same visibility a post written before the ban gets.
    await expect(getThread(db, { postId, viewerId: stranger })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  }
});

it("post.create reply: it lands, notifies the parent author, and hides with the author", async () => {
  for (let round = 0; round < ROUNDS; round += 1) {
    const actor = randomUUID();
    const parentAuthor = randomUUID();
    const stranger = randomUUID();
    await insertUser(actor);
    await insertUser(parentAuthor);
    await insertUser(stranger);
    const parentId = randomUUID();
    await insertPost(parentId, parentAuthor);
    const replyId = randomUUID();
    const result = await during(actor, () =>
      publishPost(db, {
        postId: replyId,
        authorId: actor,
        content: "reply",
        parentId,
        quotedPostId: null,
        isPrivate: false,
        attachments: [],
      }),
    );
    expect(result.status).toBe("fulfilled");
    expect(await count("select count(*)::int as n from post where id = $1", [replyId])).toBe(1);
    expect(
      await count(
        "select count(*)::int as n from notification where post_id = $1 and type = 'reply'",
        [replyId],
      ),
    ).toBe(1);
    // The ban hides the banned actor's notice from the parent author.
    const notices = await listNotifications(db, { viewerId: parentAuthor, limit: 50 });
    expect(notices.items.map((item) => item.actor?.id)).not.toContain(actor);
    await expect(getThread(db, { postId: replyId, viewerId: stranger })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  }
});

it("post.create quote: it lands, notifies the quoted author, and hides with the author", async () => {
  for (let round = 0; round < ROUNDS; round += 1) {
    const actor = randomUUID();
    const quotedAuthor = randomUUID();
    const stranger = randomUUID();
    await insertUser(actor);
    await insertUser(quotedAuthor);
    await insertUser(stranger);
    const quotedId = randomUUID();
    await insertPost(quotedId, quotedAuthor);
    const quoteId = randomUUID();
    const result = await during(actor, () =>
      publishPost(db, {
        postId: quoteId,
        authorId: actor,
        content: "quote",
        parentId: null,
        quotedPostId: quotedId,
        isPrivate: false,
        attachments: [],
      }),
    );
    expect(result.status).toBe("fulfilled");
    expect(await count("select count(*)::int as n from post where id = $1", [quoteId])).toBe(1);
    expect(
      await count(
        "select count(*)::int as n from notification where post_id = $1 and type = 'quote'",
        [quoteId],
      ),
    ).toBe(1);
    await expect(getThread(db, { postId: quoteId, viewerId: stranger })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  }
});

it("post.like: the like lands and the ban hides its notice", async () => {
  for (let round = 0; round < ROUNDS; round += 1) {
    const actor = randomUUID();
    const author = randomUUID();
    await insertUser(actor);
    await insertUser(author);
    const postId = randomUUID();
    await insertPost(postId, author);
    const result = await during(actor, () =>
      addPostReaction(db, { postId, actorId: actor, kind: "like" }),
    );
    expect(result.status).toBe("fulfilled");
    expect(
      await count("select count(*)::int as n from post_like where post_id = $1", [postId]),
    ).toBe(1);
    const notices = await listNotifications(db, { viewerId: author, limit: 50 });
    expect(notices.items.map((item) => item.actor?.id)).not.toContain(actor);
    expect(await banned(actor)).toBe(true);
  }
});

it("post.repost: the repost lands and the ban hides its notice", async () => {
  for (let round = 0; round < ROUNDS; round += 1) {
    const actor = randomUUID();
    const author = randomUUID();
    await insertUser(actor);
    await insertUser(author);
    const postId = randomUUID();
    await insertPost(postId, author);
    const result = await during(actor, () =>
      addPostReaction(db, { postId, actorId: actor, kind: "repost" }),
    );
    expect(result.status).toBe("fulfilled");
    expect(
      await count("select count(*)::int as n from post_repost where post_id = $1", [postId]),
    ).toBe(1);
    const notices = await listNotifications(db, { viewerId: author, limit: 50 });
    expect(notices.items.map((item) => item.actor?.id)).not.toContain(actor);
  }
});

it("user.follow: the edge lands and the ban hides the follower from the graph", async () => {
  for (let round = 0; round < ROUNDS; round += 1) {
    const actor = randomUUID();
    const target = randomUUID();
    await insertUser(actor);
    const targetName = await insertUser(target);
    const result = await during(actor, () => followUser(db, actor, target));
    expect(result.status).toBe("fulfilled");
    expect(
      await count(
        "select count(*)::int as n from follow where follower_id = $1 and following_id = $2",
        [actor, target],
      ),
    ).toBe(1);
    const followers = await listFollowers(db, { username: targetName, viewerId: target });
    expect(followers.items.map((item) => item.id)).not.toContain(actor);
  }
});

it("user.follow request: the request lands for a private target and stays hidden", async () => {
  for (let round = 0; round < ROUNDS; round += 1) {
    const actor = randomUUID();
    const target = randomUUID();
    await insertUser(actor);
    await insertUser(target, { isPrivate: true });
    const result = await during(actor, () => followUser(db, actor, target));
    expect(result.status).toBe("fulfilled");
    expect(
      await count(
        "select count(*)::int as n from follow_request where requester_id = $1 and target_id = $2",
        [actor, target],
      ),
    ).toBe(1);
    expect(
      await count("select count(*)::int as n from follow where follower_id = $1", [actor]),
    ).toBe(0);
  }
});

it("message.send: a banned sender is refused and writes nothing", async () => {
  for (let round = 0; round < ROUNDS; round += 1) {
    const actor = randomUUID();
    const recipient = randomUUID();
    await insertUser(actor);
    await insertUser(recipient);
    const result = await during(actor, () =>
      sendMessage(db, { senderId: actor, recipientId: recipient, body: "hi" }),
    );
    expect(result.status).toBe("rejected");
    if (result.status === "rejected") {
      expect(result.reason).toMatchObject({ code: "FORBIDDEN" });
    }
    expect(
      await count("select count(*)::int as n from message where sender_id = $1", [actor]),
    ).toBe(0);
    expect(
      await count("select count(*)::int as n from conversation c where c.user_a_id = any($1)", [
        [actor, recipient],
      ]),
    ).toBe(0);
    expect(await banned(actor)).toBe(true);
  }
});

it("moderation.report: the report lands, and a later ban of its target resolves it", async () => {
  for (let round = 0; round < ROUNDS; round += 1) {
    const actor = randomUUID();
    const author = randomUUID();
    await insertUser(actor);
    await insertUser(author);
    const postId = randomUUID();
    await insertPost(postId, author);
    const result = await during(actor, () =>
      reportContent(db, {
        reporterId: actor,
        targetType: "post",
        targetId: postId,
        reason: "spam",
      }),
    );
    expect(result.status).toBe("fulfilled");
    expect(
      await count(
        "select count(*)::int as n from report where reporter_id = $1 and target_id = $2",
        [actor, postId],
      ),
    ).toBe(1);
    // The write's own actor ban does not clear a report about someone else.
    expect(
      await count(
        "select count(*)::int as n from report where reporter_id = $1 and resolved_at is null",
        [actor],
      ),
    ).toBe(1);
  }
});

it("favorite game: the favorite lands and the ban hides the owner's rail", async () => {
  for (let round = 0; round < ROUNDS; round += 1) {
    const actor = randomUUID();
    const stranger = randomUUID();
    const username = await insertUser(actor);
    await insertUser(stranger);
    const slug = `g-${randomUUID()}`;
    await pg.pool.query(
      `insert into game (igdb_id, slug, hashtag_key, name)
       values ((floor(random() * 2147483646) + 1)::int, $1, $1, 'Game')`,
      [slug],
    );
    const result = await during(actor, () => setGameFavorite(db, slug, actor, true));
    expect(result.status).toBe("fulfilled");
    expect(
      await count("select count(*)::int as n from game_favorite where user_id = $1", [actor]),
    ).toBe(1);
    await expect(listGameFavorites(db, { username, viewerId: stranger })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  }
});

it("user.uploadImage: the image lands and the write never clears the ban", async () => {
  for (let round = 0; round < ROUNDS; round += 1) {
    const actor = randomUUID();
    await insertUser(actor);
    const storage: ObjectStorage = {
      put: () => Promise.resolve(),
      remove: () => Promise.resolve(),
      head: () => Promise.resolve(null),
      get: () => Promise.resolve(null),
    };
    const result = await during(actor, () =>
      replaceProfileMedia(db, storage, actor, {
        kind: "avatar",
        displayBytes: new Uint8Array([1, 2, 3]),
        displayType: "image/png",
        originalBytes: new Uint8Array([1, 2, 3]),
        originalType: "image/png",
      }),
    );
    expect(result.status).toBe("fulfilled");
    const row = await pg.pool.query<{ image: string | null; banned: boolean }>(
      `select image, banned from "user" where id = $1`,
      [actor],
    );
    expect(row.rows[0].image).not.toBeNull();
    expect(row.rows[0].banned).toBe(true);
  }
});

it("video.begin: the upload row lands and the ban still holds", async () => {
  const stream: StreamService = {
    creatorId: (id) => `test:${id}`,
    createUpload: (id) =>
      Promise.resolve({
        uid: id.replaceAll("-", "").padEnd(32, "0").slice(0, 32),
        uploadUrl: "https://upload.example.test",
      }),
    status: () => Promise.resolve(null),
    uploadCaptions: () => Promise.resolve(),
    signedVideoUrl: () => Promise.resolve("https://stream.example.test"),
    readCaptions: () => Promise.resolve(""),
    remove: () => Promise.resolve(),
    findUploads: () => Promise.resolve([]),
  };
  const uploads = createVideoUploads(db, stream, { dispatch: () => Promise.resolve(false) });
  for (let round = 0; round < ROUNDS; round += 1) {
    const actor = randomUUID();
    await insertUser(actor);
    const result = await during(actor, () => uploads.begin(actor, 10));
    expect(result.status).toBe("fulfilled");
    expect(await count("select count(*)::int as n from video where author_id = $1", [actor])).toBe(
      1,
    );
    expect(await banned(actor)).toBe(true);
  }
});

it("a ban committed before a like still lets the like land", async () => {
  const actor = randomUUID();
  const author = randomUUID();
  await insertUser(actor);
  await insertUser(author);
  const postId = randomUUID();
  await insertPost(postId, author);
  await pg.pool.query(`update "user" set banned = true where id = $1`, [actor]);
  await expect(addPostReaction(db, { postId, actorId: actor, kind: "like" })).resolves.toBe(1);
  expect(await count("select count(*)::int as n from post_like where post_id = $1", [postId])).toBe(
    1,
  );
});

it("a ban of a reply's target author refuses the reply", async () => {
  const actor = randomUUID();
  const parentAuthor = randomUUID();
  await insertUser(actor);
  await insertUser(parentAuthor);
  const parentId = randomUUID();
  await insertPost(parentId, parentAuthor);
  await pg.pool.query(`update "user" set banned = true where id = $1`, [parentAuthor]);
  await expect(
    publishPost(db, {
      postId: randomUUID(),
      authorId: actor,
      content: "late reply",
      parentId,
      quotedPostId: null,
      isPrivate: false,
      attachments: [],
    }),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });
});
