import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import type pg from "pg";
import { createPgTestDatabase, type PgTestDatabase } from "./testing/index.js";
import {
  insertConversation,
  insertGame,
  insertMessage,
  insertMessageAttachment,
  insertPost,
  insertPostAttachment,
  insertUser,
  insertVideo,
} from "./test-support.js";

let pool: PgTestDatabase["pool"];
let database: PgTestDatabase;

before(async () => {
  database = await createPgTestDatabase();
  pool = database.pool;
});
after(async () => {
  await database.drop();
});

const rows = async <T extends pg.QueryResultRow>(sql: string, values: unknown[] = []) =>
  (await pool.query<T>(sql, values)).rows;

const one = async <T extends pg.QueryResultRow>(sql: string, values: unknown[] = []) =>
  (await rows<T>(sql, values))[0];

const run = async (sql: string, values: unknown[] = []) => {
  await pool.query(sql, values);
};

const intentCount = async (scope?: string) => {
  const [row] = await rows<{ count: number }>(
    scope === undefined
      ? "select count(*) from media_intent where kind = 'cleanup'"
      : "select count(*) from media_intent where kind = 'cleanup' and scope = $1",
    scope === undefined ? [] : [scope],
  );
  return row.count;
};

void test("handle normalisation: one trigger lowercases both handle columns on insert and update", async () => {
  const inserted = await insertUser(pool, { username: "MiXeD" });
  const afterInsert = await one<{ username: string; display_username: string }>(
    'select username, display_username from "user" where id = $1',
    [inserted],
  );
  assert.deepEqual(afterInsert, { username: "mixed", display_username: "mixed" });

  await run('update "user" set username = $1 where id = $2', ["NewHandle", inserted]);
  assert.deepEqual(
    await one<{ username: string; display_username: string }>(
      'select username, display_username from "user" where id = $1',
      [inserted],
    ),
    { username: "newhandle", display_username: "newhandle" },
  );

  // An unrelated column write does not touch the handle.
  await run('update "user" set bio = $1 where id = $2', ["hello", inserted]);
  assert.equal(
    (await one<{ username: string }>('select username from "user" where id = $1', [inserted]))
      .username,
    "newhandle",
  );

  // A null username is left alone.
  const anonymous = await insertUser(pool, { username: null });
  assert.deepEqual(
    await one<{ username: string | null; display_username: string | null }>(
      'select username, display_username from "user" where id = $1',
      [anonymous],
    ),
    { username: null, display_username: null },
  );
});

void test("favourite count triggers add and subtract, and only for the touched game", async () => {
  const userId = await insertUser(pool);
  await insertGame(pool, { igdbId: 101 });
  await insertGame(pool, { igdbId: 102 });

  await run("insert into game_favorite (game_id, user_id) values (101, $1)", [userId]);
  assert.equal(
    (await one<{ favorite_count: number }>("select favorite_count from game where igdb_id = 101"))
      .favorite_count,
    1,
  );
  assert.equal(
    (await one<{ favorite_count: number }>("select favorite_count from game where igdb_id = 102"))
      .favorite_count,
    0,
  );

  await run("delete from game_favorite where game_id = 101 and user_id = $1", [userId]);
  assert.equal(
    (await one<{ favorite_count: number }>("select favorite_count from game where igdb_id = 101"))
      .favorite_count,
    0,
  );
});

void test("user_media_replaced enqueues the replaced object once, and only on a media write", async () => {
  const userId = await insertUser(pool, { image: "/media/profile/a.webp" });

  await run('update "user" set image = $1 where id = $2', ["/media/profile/b.webp", userId]);
  const intent = await one<{ scope: string; paths: (string | null)[] }>(
    "select scope, paths from media_intent where scope = $1",
    [`profile:${userId}`],
  );
  assert.equal(intent.scope, `profile:${userId}`);
  assert.deepEqual(intent.paths, ["/media/profile/a.webp", null, null, null]);

  await run('update "user" set bio = $1 where id = $2', ["x", userId]);
  await run('update "user" set image = $1 where id = $2', ["/media/profile/b.webp", userId]);
  assert.equal(await intentCount(`profile:${userId}`), 1);
});

void test("user_media_deleted enqueues every profile object, and nothing for a media-less account", async () => {
  const withMedia = await insertUser(pool, {
    image: "/media/profile/a.webp",
    bannerImage: "/media/profile/b.webp",
  });
  await run('delete from "user" where id = $1', [withMedia]);
  const intent = await one<{ paths: (string | null)[] }>(
    "select paths from media_intent where scope = $1",
    [`profile:${withMedia}`],
  );
  assert.deepEqual(intent.paths, ["/media/profile/a.webp", null, "/media/profile/b.webp", null]);

  const plain = await insertUser(pool);
  const beforeDelete = await intentCount(`profile:${plain}`);
  await run('delete from "user" where id = $1', [plain]);
  assert.equal(await intentCount(`profile:${plain}`), beforeDelete);
});

void test("link_card_media_replaced enqueues the old image and ignores non-media updates", async () => {
  const url = "https://example.test/a";
  await run(
    "insert into link_card (id, url, domain, title, image_media_path) values ($1, $2, 'example.test', 't', '/media/link-cards/a.webp')",
    [randomUUID(), url],
  );
  await run("update link_card set image_media_path = $1 where url = $2", [
    "/media/link-cards/b.webp",
    url,
  ]);
  const intent = await one<{ paths: (string | null)[] }>(
    "select paths from media_intent where scope = $1",
    [`link:${url}`],
  );
  assert.deepEqual(intent.paths, ["/media/link-cards/a.webp"]);

  await run("update link_card set purged_reason = 'x' where url = $1", [url]);
  assert.equal(await intentCount(`link:${url}`), 1);
});

void test("post_attachment_media_deleted enqueues images but not video attachments", async () => {
  const author = await insertUser(pool);
  const postId = await insertPost(pool, { authorId: author });
  const imageId = await insertPostAttachment(pool, {
    postId,
    mediaPath: `/media/posts/${randomUUID()}.webp`,
  });
  await run("delete from post_attachment where id = $1", [imageId]);
  const intent = await one<{ paths: (string | null)[] }>(
    "select paths from media_intent where scope = $1",
    [`post:${postId}`],
  );
  assert.ok(intent.paths[0]?.startsWith("/media/posts/"));

  const video = await insertVideo(pool, {});
  const videoPost = await insertPost(pool, { authorId: author });
  const videoAttachment = await insertPostAttachment(pool, {
    postId: videoPost,
    videoId: video,
    contentType: "application/vnd.apple.mpegurl",
    mediaPath: `/media/videos/${video}/master.m3u8`,
  });
  await run("delete from post_attachment where id = $1", [videoAttachment]);
  assert.equal(await intentCount(`post:${videoPost}`), 0);
});

void test("game_cover_replaced enqueues the old cover and ignores other columns", async () => {
  await insertGame(pool, { igdbId: 201, coverMediaPath: "/media/games/old.webp" });
  await run("update game set cover_media_path = '/media/games/new.webp' where igdb_id = 201");
  const rowsBefore = await rows<{ paths: (string | null)[] }>(
    "select paths from media_intent where kind = 'cleanup' and scope = 'catalog'",
  );
  assert.deepEqual(
    rowsBefore.map((row) => row.paths),
    [["/media/games/old.webp"]],
  );

  await run("update game set name = 'Renamed' where igdb_id = 201");
  assert.equal(await intentCount("catalog"), 1);
});

void test("stream_video_cleanup claims a cancelled video once and clears the upload URL", async () => {
  const author = await insertUser(pool);
  const videoId = await insertVideo(pool, {
    authorId: author,
    state: "uploaded",
    streamUid: "stream-uid",
  });

  await run("update video set state = 'cancelled' where id = $1", [videoId]);
  const cleanup = await one<{ video_id: string; stream_uid: string | null }>(
    "select video_id, stream_uid from video_cleanup where video_id = $1",
    [videoId],
  );
  assert.deepEqual(cleanup, { video_id: videoId, stream_uid: "stream-uid" });
  assert.equal(
    (
      await one<{ upload_url: string | null }>("select upload_url from video where id = $1", [
        videoId,
      ])
    ).upload_url,
    null,
  );

  await run("update video set state = 'cancelled' where id = $1", [videoId]);
  const [counted] = await rows<{ count: number }>(
    "select count(*) from video_cleanup where video_id = $1",
    [videoId],
  );
  assert.equal(counted.count, 1);

  // A non-listed column does not fire the trigger at all.
  const untouched = await insertVideo(pool, { authorId: author, state: "uploaded" });
  await run("update video set byte_size = 2048 where id = $1", [untouched]);
  const [none] = await rows<{ count: number }>(
    "select count(*) from video_cleanup where video_id = $1",
    [untouched],
  );
  assert.equal(none.count, 0);
});

void test("message_attachment_media_deleted enqueues image and voice objects only", async () => {
  const a = await insertUser(pool);
  const b = await insertUser(pool);
  const conversationId = await insertConversation(pool, a, b);
  const messageId = await insertMessage(pool, { conversationId, senderId: a });
  const imageId = await insertMessageAttachment(pool, { messageId, kind: "image" });
  await run("delete from message_attachment where id = $1", [imageId]);
  const intent = await one<{ paths: (string | null)[] }>(
    "select paths from media_intent where scope = $1",
    [`message:${messageId}`],
  );
  assert.equal(intent.paths.length, 1);

  const video = await insertVideo(pool, { authorId: a, state: "uploaded" });
  const videoMessage = await insertMessage(pool, { conversationId, senderId: a });
  const videoAttachment = await insertMessageAttachment(pool, {
    messageId: videoMessage,
    kind: "video",
    videoId: video,
  });
  await run("delete from message_attachment where id = $1", [videoAttachment]);
  assert.equal(await intentCount(`message:${videoMessage}`), 0);
});

void test("message_attachment_video_deleted retires the video, and image deletes leave it alone", async () => {
  const a = await insertUser(pool);
  const b = await insertUser(pool);
  const conversationId = await insertConversation(pool, a, b);

  const video = await insertVideo(pool, { authorId: a, state: "uploaded" });
  const messageId = await insertMessage(pool, { conversationId, senderId: a });
  const attachmentId = await insertMessageAttachment(pool, {
    messageId,
    kind: "video",
    videoId: video,
  });
  await run("delete from message_attachment where id = $1", [attachmentId]);
  assert.equal(
    (await one<{ state: string }>("select state from video where id = $1", [video])).state,
    "deleted",
  );

  const survivor = await insertVideo(pool, { authorId: a, state: "uploaded" });
  const otherMessage = await insertMessage(pool, { conversationId, senderId: a });
  const imageId = await insertMessageAttachment(pool, {
    messageId: otherMessage,
    kind: "image",
  });
  await run("delete from message_attachment where id = $1", [imageId]);
  assert.equal(
    (await one<{ state: string }>("select state from video where id = $1", [survivor])).state,
    "uploaded",
  );
});

void test("notification_enqueue_push commits deliveries for live sessions only", async () => {
  const recipient = await insertUser(pool);
  const actor = await insertUser(pool);
  const postId = await insertPost(pool, { authorId: recipient });

  const liveSession = randomUUID();
  await run(
    "insert into session (id, token, expires_at, user_id) values ($1, $2, now() + interval '1 hour', $3)",
    [liveSession, `token-${liveSession}`, recipient],
  );
  const live = randomUUID();
  await run(
    "insert into push_subscription (id, user_id, session_id, endpoint, application_server_key) values ($1, $2, $3, $4, 'key')",
    [live, recipient, liveSession, `https://push.example.test/${live}`],
  );

  const expiredSession = randomUUID();
  await run(
    "insert into session (id, token, expires_at, user_id) values ($1, $2, now() - interval '1 hour', $3)",
    [expiredSession, `token-${expiredSession}`, recipient],
  );
  const expired = randomUUID();
  await run(
    "insert into push_subscription (id, user_id, session_id, endpoint, application_server_key) values ($1, $2, $3, $4, 'key')",
    [expired, recipient, expiredSession, `https://push.example.test/${expired}`],
  );

  const notificationId = randomUUID();
  await run(
    "insert into notification (id, recipient_id, actor_id, type, post_id) values ($1, $2, $3, 'like', $4)",
    [notificationId, recipient, actor, postId],
  );

  const deliveries = await rows<{ subscription_id: string }>(
    "select subscription_id from push_delivery where notification_id = $1",
    [notificationId],
  );
  assert.deepEqual(
    deliveries.map((row) => row.subscription_id),
    [live],
  );
});

void test("message body is immutable while the tombstone and other columns may move", async () => {
  const a = await insertUser(pool);
  const b = await insertUser(pool);
  const conversationId = await insertConversation(pool, a, b);
  const messageId = await insertMessage(pool, { conversationId, senderId: a });

  await assert.rejects(
    () => pool.query("update message set body = 'edited' where id = $1", [messageId]),
    (error: { code?: string; message?: string }) =>
      error.code === "P0001" && /immutable/.test(error.message ?? ""),
  );
  const erase = () => pool.query("update message set body = '' where id = $1", [messageId]);
  await assert.rejects(erase, /immutable/);
  await run("update message set deleted_at = now() where id = $1", [messageId]);
  assert.equal(
    (await one<{ body: string }>("select body from message where id = $1", [messageId])).body,
    "hello",
  );
  // A deleted message's text may be erased, and nothing else.
  await assert.rejects(
    () => pool.query("update message set body = 'edited' where id = $1", [messageId]),
    /immutable/,
  );
  await erase();
});
