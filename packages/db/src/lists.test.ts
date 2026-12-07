import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createPgTestDatabase, type PgTestDatabase } from "./testing/index.js";
import { insertConversation } from "./test-support.js";

/**
 * The list queries in packages/api/src, mirrored as SQL against a table big
 * enough for the planner to care. Each one must seek an index, in the order
 * the query reads it — this is what pins the design's "ascending list indexes"
 * rule (a btree is read backwards for the DESC walks).
 */
let db: PgTestDatabase;
let conversationId: string;
before(async () => {
  db = await createPgTestDatabase();
  await db.pool.query(`
  insert into "user" (id, name, email, email_verified, username)
  select 'u-' || g, 'User ' || g, 'u-' || g || '@example.test', true, 'u' || g
  from generate_series(1, 300) as g
`);
  await db.pool.query(`
  insert into post (id, author_id, content, created_at)
  select 'p-' || g, 'u-' || (1 + g % 250), 'post ' || g, now() - (g || ' seconds')::interval
  from generate_series(1, 8000) as g
`);
  await db.pool.query(`
  insert into post (id, author_id, content, parent_id, created_at)
  select 'r-' || g, 'u-' || (1 + g % 250), 'reply ' || g, 'p-1', now() - (g || ' seconds')::interval
  from generate_series(1, 300) as g
`);
  await db.pool.query(`
  insert into follow (follower_id, following_id, created_at)
  select 'u-' || (51 + g % 200), 'u-' || (1 + g % 50), now() - (g || ' seconds')::interval
  from generate_series(1, 8000) as g
  on conflict do nothing
`);
  await db.pool.query(`
  insert into follow (follower_id, following_id, created_at)
  select 'u-1', 'u-' || (2 + g % 200), now() - (g || ' seconds')::interval
  from generate_series(1, 500) as g
  on conflict do nothing
`);
  await db.pool.query(`
  insert into notification (id, recipient_id, actor_id, type, post_id, created_at)
  select 'n-' || g,
         case when g <= 600 then 'u-1' else 'u-' || (2 + g % 249) end,
         'u-' || (252 + g % 48),
         'like', 'p-' || (1 + g % 8000),
         now() - (g || ' seconds')::interval
  from generate_series(1, 30000) as g
`);
  conversationId = await insertConversation(db.pool, "u-1", "u-2");
  await db.pool.query(
    `insert into message (id, conversation_id, sender_id, body, created_at)
   select 'm-' || g, $1, case when g % 2 = 0 then 'u-1' else 'u-2' end, 'hello', now() - (g || ' seconds')::interval
   from generate_series(1, 2000) as g`,
    [conversationId],
  );
  await db.pool.query(`
  insert into post_bookmark (post_id, user_id, created_at)
  select 'p-' || (1 + g % 8000), 'u-' || (1 + g % 200), now() - (g || ' seconds')::interval
  from generate_series(1, 8000) as g
  on conflict do nothing
`);
  await db.pool.query(`
  insert into post_like (post_id, user_id, created_at)
  select 'p-' || (1 + g % 8000), 'u-' || (1 + g % 200), now() - (g || ' seconds')::interval
  from generate_series(1, 8000) as g
  on conflict do nothing
`);
  await db.pool.query(`
  insert into moderation_action (id, action, target_type, target_id, created_at)
  select 'a-' || g, 'post_removed', 'post', 'p-' || (1 + g % 8000), now() - (g || ' seconds')::interval
  from generate_series(1, 5000) as g
`);
  await db.pool.query(`
  insert into game (igdb_id, slug, hashtag_key, name, popularity_rank)
  select g, 'game-' || g, 'game' || g, 'Game ' || g, g
  from generate_series(1, 2000) as g
`);
  await db.pool.query("analyze");
});

after(async () => {
  await db.drop();
});

async function expectIndex(sql: string, index: string, values: unknown[] = []) {
  const { rows } = await db.pool.query(`explain ${sql}`, values);
  const plan = rows.map((row: Record<string, string>) => row["QUERY PLAN"]).join("\n");
  assert.match(plan, new RegExp(index), `expected ${index} in plan:\n${plan}`);
}

void test("the home feed walks post_created_idx backwards", async () => {
  await expectIndex(
    `select p.id from post p join "user" u on u.id = p.author_id
     where p.parent_id is null and p.deleted_at is null
     order by p.created_at desc, p.id desc limit 26`,
    "post_created_idx",
  );
});

void test("the reply list uses post_parent_created_idx", async () => {
  await expectIndex(
    `select p.id from post p where p.parent_id = 'p-1' and p.deleted_at is null
     order by p.created_at desc, p.id desc limit 26`,
    "post_parent_created_idx",
  );
});

void test("a profile feed uses post_author_created_idx", async () => {
  await expectIndex(
    `select p.id from post p where p.author_id = 'u-5' and p.deleted_at is null
     order by p.created_at desc, p.id desc limit 26`,
    "post_author_created_idx",
  );
});

void test("the notifications page uses notification_recipient_created_idx", async () => {
  await expectIndex(
    `select n.id from notification n where n.recipient_id = 'u-1'
     order by n.created_at desc, n.id desc limit 26`,
    "notification_recipient_created_idx",
  );
});

void test("a message thread uses message_conversation_created_idx", async () => {
  await expectIndex(
    `select m.id from message m where m.conversation_id = $1
     order by m.created_at desc, m.id desc limit 26`,
    "message_conversation_created_idx",
    [conversationId],
  );
});

void test("followers and following use their own ascending indexes", async () => {
  await expectIndex(
    `select f.follower_id from follow f join "user" u on u.id = f.follower_id
     where f.following_id = 'u-1' order by f.created_at desc, f.follower_id desc limit 26`,
    "follow_following_created_idx",
  );
  await expectIndex(
    `select f.following_id from follow f join "user" u on u.id = f.following_id
     where f.follower_id = 'u-1' order by f.created_at desc, f.following_id desc limit 26`,
    "follow_follower_created_idx",
  );
});

void test("the bookmarks page uses post_bookmark_user_created_idx", async () => {
  await expectIndex(
    `select b.post_id from post_bookmark b where b.user_id = 'u-3'
     order by b.created_at desc, b.post_id desc limit 26`,
    "post_bookmark_user_created_idx",
  );
});

void test("the ranked-feed interest history uses post_like_user_created_idx", async () => {
  await expectIndex(
    `select l.post_id from post_like l where l.user_id = 'u-4'
     order by l.created_at desc, l.post_id desc limit 26`,
    "post_like_user_created_idx",
  );
});

void test("the audit log uses moderation_action_created_idx", async () => {
  await expectIndex(
    `select a.id from moderation_action a order by a.created_at desc, a.id desc limit 26`,
    "moderation_action_created_idx",
  );
});

void test("the games index uses the coalesced popularity and year indexes", async () => {
  await expectIndex(
    `select g.igdb_id from game g
     order by coalesce(g.popularity_rank, 2147483647) asc, g.igdb_id asc limit 24`,
    "game_popularity_idx",
  );
  await expectIndex(
    `select g.igdb_id from game g
     order by coalesce(g.first_release_year, 0) desc, g.igdb_id desc limit 24`,
    "game_year_idx",
  );
  await expectIndex(
    `select g.igdb_id from game g order by g.name asc, g.igdb_id asc limit 24`,
    "game_name_idx",
  );
});
