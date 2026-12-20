import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { createPgTestDatabase, type PgTestDatabase } from "./testing/index.js";
import {
  insertConversation,
  insertGame,
  insertMessage,
  insertModerationAction,
  insertPost,
  insertUser,
  insertVideo,
} from "./test-support.js";

let db: PgTestDatabase;
before(async () => {
  db = await createPgTestDatabase();
});
after(async () => {
  await db.drop();
});

const count = async (sql: string, values: unknown[] = []) =>
  Number((await db.pool.query<{ count: string }>(sql, values)).rows[0].count);

void test("deleting an account removes its rows, keeps replies by others under a tombstone and keeps evidence", async () => {
  const author = await insertUser(db.pool, { image: "/media/profile/author.webp" });
  const other = await insertUser(db.pool);

  const postId = await insertPost(db.pool, { authorId: author });
  const replyId = await insertPost(db.pool, { authorId: other, parentId: postId });
  const quotingId = await insertPost(db.pool, { authorId: other, quotedPostId: postId });

  await db.pool.query("insert into post_like (post_id, user_id) values ($1, $2)", [postId, author]);
  await db.pool.query("insert into post_bookmark (post_id, user_id) values ($1, $2)", [
    postId,
    author,
  ]);
  await db.pool.query("insert into follow (follower_id, following_id) values ($1, $2)", [
    author,
    other,
  ]);
  await db.pool.query(
    "insert into notification (id, recipient_id, actor_id, type, post_id) values ($1, $2, $3, 'like', $4)",
    [randomUUID(), author, other, postId],
  );
  const conversationId = await insertConversation(db.pool, author, other);
  await insertMessage(db.pool, { conversationId, senderId: author });
  await db.pool.query("insert into user_badge (user_id, badge) values ($1, 'founder')", [author]);
  await insertGame(db.pool, { igdbId: 301 });
  await db.pool.query("insert into game_favorite (game_id, user_id) values (301, $1)", [author]);
  const videoId = await insertVideo(db.pool, { authorId: author, state: "uploaded" });
  const actionId = await insertModerationAction(db.pool, { actorId: author, targetId: postId });

  await db.pool.query('delete from "user" where id = $1', [author]);

  assert.equal(await count('select count(*)::int as count from "user" where id = $1', [author]), 0);
  // The other author's reply survives, and the post it hangs under stays as an
  // author-less tombstone (trigger user_posts_tombstoned, migration 0012).
  const tombstone = await db.pool.query<{
    author_id: string | null;
    content: string;
    deleted: boolean;
  }>("select author_id, content, deleted_at is not null as deleted from post where id = $1", [
    postId,
  ]);
  assert.deepEqual(tombstone.rows, [{ author_id: null, content: "", deleted: true }]);
  const reply = await db.pool.query<{ author_id: string; deleted: boolean }>(
    "select author_id, deleted_at is not null as deleted from post where id = $1",
    [replyId],
  );
  assert.deepEqual(reply.rows, [{ author_id: other, deleted: false }]);
  // A quote is a reference, not a thread edge: it survives, dangling.
  const quoting = await db.pool.query("select quoted_post_id from post where id = $1", [quotingId]);
  assert.deepEqual(quoting.rows, [{ quoted_post_id: postId }]);

  for (const [table, column, value] of [
    ["post_like", "user_id", author],
    ["post_bookmark", "user_id", author],
    ["follow", "follower_id", author],
    ["notification", "recipient_id", author],
    ["message", "sender_id", author],
    ["user_badge", "user_id", author],
    ["game_favorite", "user_id", author],
  ] as const) {
    assert.equal(
      await count(`select count(*)::int as count from ${table} where ${column} = $1`, [value]),
      0,
      `${table} still has rows for the deleted account`,
    );
  }
  assert.equal(
    await count("select count(*)::int as count from conversation where id = $1", [conversationId]),
    0,
  );
  assert.equal(
    (
      await db.pool.query<{ favorite_count: number }>(
        "select favorite_count from game where igdb_id = 301",
      )
    ).rows[0].favorite_count,
    0,
  );

  // Evidence and cleanup outlive the account.
  assert.equal(
    (
      await db.pool.query<{ author_id: string | null; state: string }>(
        "select author_id, state from video where id = $1",
        [videoId],
      )
    ).rows[0].author_id,
    null,
  );
  assert.equal(
    (
      await db.pool.query<{ actor_id: string | null }>(
        "select actor_id from moderation_action where id = $1",
        [actionId],
      )
    ).rows[0].actor_id,
    null,
  );
  assert.equal(
    await count("select count(*)::int as count from media_intent where scope = $1", [
      `profile:${author}`,
    ]),
    1,
  );
});

void test("deleting the root of a 5,000-reply chain deletes the whole chain", async () => {
  const author = await insertUser(db.pool);
  const rootId = "chain-0";
  await db.pool.query(
    `insert into post (id, author_id, content, parent_id, created_at)
     select 'chain-' || g, $1, 'reply', case when g = 0 then null else 'chain-' || (g - 1) end,
            now() + (g || ' milliseconds')::interval
     from generate_series(0, 4999) as g`,
    [author],
  );
  assert.equal(
    await count("select count(*)::int as count from post where id like 'chain-%'"),
    5000,
  );

  await db.pool.query("delete from post where id = $1", [rootId]);

  assert.equal(await count("select count(*)::int as count from post where id like 'chain-%'"), 0);
});
