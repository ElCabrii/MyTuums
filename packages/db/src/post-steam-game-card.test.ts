import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, test } from "node:test";
import { createPgTestDatabase, type PgTestDatabase } from "./testing/index.js";
import { insertPost, insertUser } from "./test-support.js";

/**
 * Migration 0022: nothing changes a posted Steam card but achievements being turned off, which
 * erases its counts, and it never outlives its link or its post.
 */

let database: PgTestDatabase;
let pool: PgTestDatabase["pool"];
before(async () => {
  database = await createPgTestDatabase();
  pool = database.pool;
});
after(async () => {
  await database.drop();
});

/** A Steam link with achievements on. */
async function publishLink(userId: string): Promise<string> {
  const linkId = randomBytes(12).toString("base64url");
  await pool.query(
    `insert into user_gaming_account
       (link_id, user_id, provider, display_name, consented_at, consent_version,
        achievements_consented_at, achievements_consent_version)
     values ($1, $2, 'steam', 'Player', now(), 'v1', now(), 'v1')`,
    [linkId, userId],
  );
  return linkId;
}

const insertCard = (postId: string, linkId: string, counts: [number, number] | null = [12, 57]) =>
  pool.query(
    `insert into post_steam_game_card (post_id, link_id, app_id, name, igdb_id, playtime_minutes,
       achievements_unlocked, achievements_total, captured_at, consent_version)
     values ($1, $2, 70, 'Half-Life', 126, 14940, $3, $4, now(), 'v1')`,
    [postId, linkId, counts?.[0] ?? null, counts?.[1] ?? null],
  );

/** What each post's card holds: its play time and counts, null for no card, "gone" for no post. */
async function left(...postIds: string[]) {
  const { rows } = await pool.query<{ id: string; card: string | null }>(
    `select post.id, case when card.post_id is not null
       then concat_ws('/', card.playtime_minutes, card.achievements_unlocked, card.achievements_total)
       end as card
     from post left join post_steam_game_card card on card.post_id = post.id
     where post.id = any($1)`,
    [postIds],
  );
  return postIds.map((id) => {
    const row = rows.find((found) => found.id === id);
    return row ? row.card : "gone";
  });
}

const [full, countless] = ["14940/12/57", "14940"];

void test("a card refuses impossible counts and every update but erasing both", async () => {
  const author = await insertUser(pool);
  const postId = await insertPost(pool, { authorId: author });
  const linkId = await publishLink(author);
  for (const counts of [
    [58, 57],
    [-1, 57],
    [0, 0],
  ] as const) {
    await assert.rejects(insertCard(postId, linkId, [...counts]), { code: "23514" });
  }
  await insertCard(postId, linkId);
  for (const change of [
    "playtime_minutes = 1",
    "name = 'Portal'",
    "post_id = post_id",
    "achievements_unlocked = 13",
    "achievements_unlocked = null",
    "achievements_unlocked = null, achievements_total = null, captured_at = captured_at + interval '1 day'",
  ]) {
    await assert.rejects(
      pool.query(`update post_steam_game_card set ${change} where post_id = $1`, [postId]),
      { code: "23514", message: "post_steam_game_card_immutable" },
    );
  }
  assert.deepEqual(await left(postId), [full]);
  await pool.query(
    `update post_steam_game_card set achievements_unlocked = null, achievements_total = null
     where post_id = $1`,
    [postId],
  );
  assert.deepEqual(await left(postId), [countless]);
});

void test("achievements turned off erases the counts of that link alone, for good; other settings change nothing", async () => {
  const author = await insertUser(pool);
  const [withdrawn, kept] = [await publishLink(author), await publishLink(author)];
  const [first, second, other] = [
    await insertPost(pool, { authorId: author }),
    await insertPost(pool, { authorId: author }),
    await insertPost(pool, { authorId: author }),
  ];
  await insertCard(first, withdrawn);
  await insertCard(second, withdrawn, null);
  await insertCard(other, kept);
  const set = (change: string) =>
    pool.query(`update user_gaming_account set ${change} where link_id = $1`, [withdrawn]);

  await set("show_library = true, visibility = 'everyone', display_name = 'Renamed'");
  assert.deepEqual(await left(first, second, other), [full, countless, full]);
  await set("achievements_consented_at = null, achievements_consent_version = null");
  assert.deepEqual(await left(first, second, other), [countless, countless, full]);
  await set("achievements_consented_at = now(), achievements_consent_version = 'v2'");
  assert.deepEqual(await left(first, second, other), [countless, countless, full]);
});

void test("an unlink deletes the cards of that link alone, and no post", async () => {
  const author = await insertUser(pool);
  const [ended, kept] = [await publishLink(author), await publishLink(author)];
  const first = await insertPost(pool, { authorId: author });
  const other = await insertPost(pool, { authorId: author });
  await insertCard(first, ended);
  await insertCard(other, kept);
  await pool.query("delete from user_gaming_account where link_id = $1", [ended]);
  assert.deepEqual(await left(first, other), [null, full]);
});

void test("a deleted post loses its card, its row kept or not; a moderator's removal keeps it", async () => {
  const author = await insertUser(pool);
  const linkId = await publishLink(author);
  const [erased, tombstoned, removed] = [
    await insertPost(pool, { authorId: author }),
    await insertPost(pool, { authorId: author }),
    await insertPost(pool, { authorId: author }),
  ];
  for (const postId of [erased, tombstoned, removed]) await insertCard(postId, linkId);
  await pool.query("delete from post where id = $1", [erased]);
  await pool.query("update post set deleted_at = now() where id = $1", [tombstoned]);
  await pool.query("update post set removed_at = now() where id = $1", [removed]);
  assert.deepEqual(await left(erased, tombstoned, removed), ["gone", null, full]);
});

void test("deleting an account leaves no card, not even on the tombstone of an answered post", async () => {
  const author = await insertUser(pool);
  const linkId = await publishLink(author);
  const answered = await insertPost(pool, { authorId: author });
  const unanswered = await insertPost(pool, { authorId: author });
  await insertPost(pool, { authorId: await insertUser(pool), parentId: answered });
  await insertCard(answered, linkId);
  await insertCard(unanswered, linkId);
  await pool.query('delete from "user" where id = $1', [author]);
  assert.deepEqual(await left(answered, unanswered), [null, "gone"]);
  const cards = await pool.query("select from post_steam_game_card where link_id = $1", [linkId]);
  assert.equal(cards.rowCount, 0);
});
