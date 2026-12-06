import { afterAll, beforeAll, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { createPgDatabase, type PgDatabase } from "@my-tuums/db/pg";
import { createPgTestDatabase, type PgTestDatabase } from "@my-tuums/db/pg/testing";
import { addPostReaction, removePostReaction } from "./post-reactions.js";

/**
 * The post-like badge family, which `badges.test.ts` leaves to the posts part:
 * the like that first passes the 10,000 threshold stamps `noticed`, a retry
 * does not mint a second notice, unliking never withdraws the tier, and a
 * failed badge write rolls the like and its notice back with it.
 */

let pgDb: PgTestDatabase;
let db: PgDatabase;
let author: string;
let actor: string;
let target: string;
let author2: string;
let actor2: string;
let target2: string;

async function insertUser(id: string): Promise<void> {
  await db.execute(sql`
    insert into "user" (id, name, email, email_verified)
    values (${id}, ${id}, ${`${id}@example.test`}, true)`);
}

async function seedLikes(postId: string, count: number): Promise<void> {
  await db.execute(sql`
    insert into post_like (post_id, user_id)
    select ${postId}, 'bulk-like-' || g from generate_series(1, ${count}) as g
    on conflict do nothing`);
}

async function badgeRows(userId: string): Promise<string[]> {
  const result = await pgDb.pool.query<{ badge: string }>(
    "select badge from user_badge where user_id = $1 order by badge",
    [userId],
  );
  return result.rows.map((row) => row.badge);
}

async function noticeCount(postId: string): Promise<number> {
  const result = await pgDb.pool.query<{ n: number }>(
    "select count(*)::int as n from notification where post_id = $1 and type = 'like'",
    [postId],
  );
  return result.rows[0].n;
}

async function likeRows(postId: string, userId: string): Promise<number> {
  const result = await pgDb.pool.query<{ n: number }>(
    "select count(*)::int as n from post_like where post_id = $1 and user_id = $2",
    [postId, userId],
  );
  return result.rows[0].n;
}

beforeAll(async () => {
  pgDb = await createPgTestDatabase();
  db = createPgDatabase(pgDb.pool);
  author = "badge-post-author";
  actor = "badge-post-actor";
  target = "badge-post-target";
  author2 = "badge-post-author-2";
  actor2 = "badge-post-actor-2";
  target2 = "badge-post-target-2";

  await insertUser(author);
  await insertUser(actor);
  await insertUser(author2);
  await insertUser(actor2);
  await db.execute(sql`
    insert into "user" (id, name, email, email_verified)
    select 'bulk-like-' || g, 'Bulk', 'bulk-like-' || g || '@example.test', true
    from generate_series(1, 10000) as g
    on conflict do nothing`);
  await db.execute(sql`
    insert into post (id, author_id, content) values
      (${target}, ${author}, 'badge target'),
      (${target2}, ${author2}, 'second badge target')`);
  await seedLikes(target, 10_000);
  await seedLikes(target2, 10_000);
});

afterAll(async () => {
  await pgDb.drop();
});

it("stamps the like tier once, keeps it through unlike, and mints a notice per event", async () => {
  expect(await badgeRows(author)).toEqual([]);

  const first = await addPostReaction(db, { postId: target, actorId: actor, kind: "like" });
  expect(first).toBe(10_001);
  expect(await badgeRows(author)).toEqual(["noticed"]);
  expect(await noticeCount(target)).toBe(1);

  await addPostReaction(db, { postId: target, actorId: actor, kind: "like" });
  expect(await badgeRows(author)).toEqual(["noticed"]);
  expect(await noticeCount(target)).toBe(1);

  await removePostReaction(db, { postId: target, actorId: actor, kind: "like" });
  expect(await badgeRows(author)).toEqual(["noticed"]);
  const again = await addPostReaction(db, { postId: target, actorId: actor, kind: "like" });
  expect(again).toBe(10_001);
  expect(await noticeCount(target)).toBe(2);
});

it("rolls the like and its notice back when the badge write fails", async () => {
  await db.execute(sql`
    create function public.reject_badge_test() returns trigger language plpgsql as $$
    begin raise exception 'injected badge failure'; end; $$`);
  try {
    await db.execute(sql`
      create trigger reject_badge_test before insert on user_badge
      for each row execute function public.reject_badge_test()`);
    await expect(
      addPostReaction(db, { postId: target2, actorId: actor2, kind: "like" }),
    ).rejects.toThrow();
  } finally {
    await db.execute(sql`drop trigger reject_badge_test on user_badge`);
    await db.execute(sql`drop function public.reject_badge_test()`);
  }

  expect(await likeRows(target2, actor2)).toBe(0);
  expect(await noticeCount(target2)).toBe(0);
  expect(await badgeRows(author2)).toEqual([]);

  await addPostReaction(db, { postId: target2, actorId: actor2, kind: "like" });
  expect(await likeRows(target2, actor2)).toBe(1);
  expect(await noticeCount(target2)).toBe(1);
  expect(await badgeRows(author2)).toEqual(["noticed"]);
}, 60_000);
