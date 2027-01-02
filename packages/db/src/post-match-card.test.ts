import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, test } from "node:test";
import { createPgTestDatabase, type PgTestDatabase } from "./testing/index.js";
import { insertPost, insertUser } from "./test-support.js";

/**
 * Migrations 0019 and 0028: a posted match card never changes, and never outlives its link, its post
 * or, for a Dota 2 one, the consent.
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

async function publishLink(userId: string): Promise<string> {
  const linkId = randomBytes(12).toString("base64url");
  await pool.query(
    `insert into user_gaming_account
       (link_id, user_id, provider, display_name, consented_at, consent_version)
     values ($1, $2, 'riot', 'Player', now(), 'v1')`,
    [linkId, userId],
  );
  return linkId;
}

const insertCard = (postId: string, linkId: string, game = "lol") =>
  pool.query(
    `insert into post_match_card (post_id, link_id, version, game, match_id, match_started_at, card)
     values ($1, $2, 1, $3, 'EUW1_1', now(), '{"champion":"Ahri"}')`,
    [postId, linkId, game],
  );

/** Which of these posts still exist, and which still have a card. */
async function left(...postIds: string[]) {
  const { rows } = await pool.query<{ id: string; card: boolean }>(
    `select post.id, card.post_id is not null as card
     from post left join post_match_card card on card.post_id = post.id
     where post.id = any($1)`,
    [postIds],
  );
  return postIds.map((id) => rows.find((row) => row.id === id)?.card ?? "gone");
}

void test("a card refuses every update and a game it does not know, and can be deleted", async () => {
  const author = await insertUser(pool);
  const postId = await insertPost(pool, { authorId: author });
  const linkId = await publishLink(author);
  await assert.rejects(insertCard(postId, linkId, "valorant"), { code: "23514" });
  await insertCard(postId, linkId);
  for (const change of ["card = '{}'", "match_started_at = now()", "post_id = post_id"]) {
    await assert.rejects(pool.query(`update post_match_card set ${change}`), {
      code: "23514",
      message: "post_match_card_immutable",
    });
  }
  await pool.query("delete from post_match_card where post_id = $1", [postId]);
  assert.deepEqual(await left(postId), [false]);
});

void test("an unlink deletes the cards of that link alone, and no post", async () => {
  const author = await insertUser(pool);
  const [first, second, other] = [
    await insertPost(pool, { authorId: author }),
    await insertPost(pool, { authorId: author }),
    await insertPost(pool, { authorId: author }),
  ];
  const [ended, kept] = [await publishLink(author), await publishLink(author)];
  await insertCard(first, ended);
  await insertCard(second, ended);
  await insertCard(other, kept);
  await pool.query("delete from user_gaming_account where link_id = $1", [ended]);
  assert.deepEqual(await left(first, second, other), [false, false, true]);
});

void test("turning Dota 2 off deletes the cards of that link alone, and no post; other settings delete none", async () => {
  const author = await insertUser(pool);
  const [first, second, other] = [
    await insertPost(pool, { authorId: author }),
    await insertPost(pool, { authorId: author }),
    await insertPost(pool, { authorId: author }),
  ];
  const [withdrawn, kept] = [await publishLink(author), await publishLink(author)];
  const set = (change: string, linkIds = [withdrawn]) =>
    pool.query(`update user_gaming_account set ${change} where link_id = any($1)`, [linkIds]);
  await set("provider = 'steam', dota2_consented_at = now(), dota2_consent_version = 'v1'", [
    withdrawn,
    kept,
  ]);
  await insertCard(first, withdrawn, "dota2");
  await insertCard(second, withdrawn, "dota2");
  await insertCard(other, kept, "dota2");

  await set("show_matches = false, dota2_consented_at = dota2_consented_at + interval '1 day'");
  assert.deepEqual(await left(first, second, other), [true, true, true]);
  await set("dota2_consented_at = null, dota2_consent_version = null");
  assert.deepEqual(await left(first, second, other), [false, false, true]);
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
  assert.deepEqual(await left(erased, tombstoned, removed), ["gone", false, true]);
  assert.equal(
    (await pool.query("select from post_match_card where post_id = $1", [erased])).rowCount,
    0,
  );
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
  assert.deepEqual(await left(answered, unanswered), [false, "gone"]);
  const cards = await pool.query("select from post_match_card where link_id = $1", [linkId]);
  assert.equal(cards.rowCount, 0);
});
