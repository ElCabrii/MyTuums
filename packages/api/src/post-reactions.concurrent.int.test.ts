import { afterAll, beforeAll, expect, it } from "vitest";
import { drizzle } from "drizzle-orm/node-postgres";
import * as pgSchema from "@my-tuums/db/schema";
import { createPgTestDatabase, type PgTestDatabase } from "@my-tuums/db/testing";
import { addPostReaction } from "./post-reactions.js";

/** Two likes on one post, sent together on two real connections. */

const ROUNDS = 100;
const POST = "like-post";
let pgDb: PgTestDatabase;

async function connect() {
  const client = await pgDb.connect();
  return { db: drizzle(client, { schema: pgSchema }), release: () => client.release(true) };
}

beforeAll(async () => {
  pgDb = await createPgTestDatabase();
  // 9,999 likes: one more is not enough for "noticed", which needs its limit passed.
  await pgDb.pool.query(`
    insert into "user" (id, name, email, email_verified)
    select id, id, id || '@example.test', true
    from (select 'like-fan-' || g from generate_series(1, 9999) as g
      union all values ('like-author'), ('like-a'), ('like-b')) as people(id)`);
  await pgDb.pool.query(
    "insert into post (id, author_id, content) values ($1, 'like-author', $1)",
    [POST],
  );
  await pgDb.pool.query(
    `insert into post_like (post_id, user_id) select $1, 'like-fan-' || g
     from generate_series(1, 9999) as g`,
    [POST],
  );
});
afterAll(async () => {
  await pgDb.drop();
});

// Neither like passes the limit alone: without a lock both would count one
// short, and the badge would never be earned.
it("two likes crossing a badge limit: both are counted, one badge", async () => {
  const [one, two] = await Promise.all([connect(), connect()]);
  try {
    for (let round = 0; round < ROUNDS; round += 1) {
      await pgDb.pool.query("delete from post_like where user_id in ('like-a', 'like-b')");
      await pgDb.pool.query("delete from user_badge where user_id = 'like-author'");
      const counts = await Promise.all([
        addPostReaction(one.db, { postId: POST, actorId: "like-a", kind: "like" }),
        addPostReaction(two.db, { postId: POST, actorId: "like-b", kind: "like" }),
      ]);
      expect(counts.sort(), `round ${round}`).toEqual([10_000, 10_001]);
      const { rows } = await pgDb.pool.query(
        "select badge from user_badge where user_id = 'like-author'",
      );
      expect(rows, `round ${round}`).toEqual([{ badge: "noticed" }]);
    }
  } finally {
    one.release();
    two.release();
  }
});
