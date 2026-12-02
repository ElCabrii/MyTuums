import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { createPgDatabase, type PgDatabase } from "@my-tuums/db/pg";
import * as pg from "@my-tuums/db/pg/schema";
import { createPgTestDatabase, type PgTestDatabase } from "@my-tuums/db/pg/testing";
import { FOLLOWER_BADGE_TIERS } from "../badges.js";
import { stampTierBadge } from "./badge-stamping.js";
import { followUser } from "./follow-lifecycle.js";
import { getProfileByUsername } from "./users.js";

/**
 * The follower-tier half of `../badges.int.test.ts`: a tier is stamped by the
 * follow that first passes its threshold, upgraded in place, never stacked
 * beside a sibling, and never withdrawn when the count recedes. The post-like
 * family, join badges and the founder grant belong to their own parts.
 */

let pgDb: PgTestDatabase;
let db: PgDatabase;

async function insertUser(prefix: string): Promise<string> {
  const id = `${prefix}-${randomUUID()}`;
  await db.insert(pg.user).values({
    id,
    name: "Badge Fixture",
    email: `badge+${id}@example.test`,
    emailVerified: true,
    username: `${prefix}${id.replaceAll("-", "").slice(-8)}`,
    role: "user",
  });
  return id;
}

async function stamped(userId: string): Promise<string[]> {
  const rows = await db
    .select({ badge: pg.userBadge.badge })
    .from(pg.userBadge)
    .where(eq(pg.userBadge.userId, userId));
  return rows.map((row) => row.badge);
}

/** Bulk followers, inserted directly so the fixture cost stays out of the test's subject. */
async function seedBulkFollowers(userId: string, count: number, offset = 0): Promise<void> {
  await db.execute(sql`
    insert into "user" (id, name, email, email_verified)
    select 'bulk-' || g, 'Bulk ' || g, 'bulk-' || g || '@example.test', true
    from generate_series(${offset + 1}::int, ${offset + count}::int) as g`);
  await db.execute(sql`
    insert into follow (follower_id, following_id)
    select 'bulk-' || g, ${userId}
    from generate_series(${offset + 1}::int, ${offset + count}::int) as g`);
}

beforeAll(async () => {
  pgDb = await createPgTestDatabase();
  db = createPgDatabase(pgDb.pool);
});
afterAll(async () => {
  await pgDb.drop();
});

it("upgrades the tier as thresholds are passed; unfollows and recedes never take it back", async () => {
  const subject = await insertUser("subject");
  await seedBulkFollowers(subject, 1_000);

  // Exactly at the threshold earns nothing: the tier waits for "passed".
  expect(await stamped(subject)).toEqual([]);

  const first = await insertUser("first");
  await followUser(db, first, subject);
  expect(await stamped(subject)).toEqual(["popular"]);

  // A retried follow is idempotent for the badge as well as the edge.
  await followUser(db, first, subject);
  expect(await stamped(subject)).toEqual(["popular"]);

  // Followers recede below the threshold; the achievement stays.
  await db.execute(
    sql`delete from follow where following_id = ${subject} and follower_id in ('bulk-1', 'bulk-2')`,
  );
  const viewer = await insertUser("viewer");
  const profile = await getProfileByUsername(db, {
    username: (
      await db.select({ username: pg.user.username }).from(pg.user).where(eq(pg.user.id, subject))
    )[0].username!,
    viewerId: viewer,
  });
  expect(profile.followerCount).toBe(999);
  expect(profile.badges).toEqual(["popular"]);

  // Climbing back over the threshold is not a second achievement.
  const second = await insertUser("second");
  const third = await insertUser("third");
  await followUser(db, second, subject);
  await followUser(db, third, subject);
  expect(await stamped(subject)).toEqual(["popular"]);

  // The next tier upgrades in place.
  await seedBulkFollowers(subject, 9_001, 1_000);
  const fourth = await insertUser("fourth");
  await followUser(db, fourth, subject);
  expect(await stamped(subject)).toEqual(["rising_star"]);

  // Receding below the lower tier stamps nothing: the family already holds
  // the higher tier, which is never withdrawn.
  await db.execute(sql`
    delete from follow where following_id = ${subject}
      and follower_id in (select 'bulk-' || g from generate_series(1::int, 9001::int) as g)`);
  const fifth = await insertUser("fifth");
  await followUser(db, fifth, subject);
  expect(await stamped(subject)).toEqual(["rising_star"]);
}, 120_000);

it("the helper's own author lock serialises two followers crossing one limit", async () => {
  const subject = await insertUser("locktarget");
  await seedBulkFollowers(subject, 9_999, 20_000);
  expect(await stamped(subject)).toEqual([]);

  const first = await insertUser("lockfirst");
  const second = await insertUser("locksecond");
  const [one, two] = await Promise.all([pgDb.connect(), pgDb.connect()]);
  const run = async (
    client: Awaited<ReturnType<typeof pgDb.connect>>,
    followerId: string,
  ): Promise<void> => {
    await drizzle(client, { schema: pg }).transaction(async (tx) => {
      await tx.insert(pg.follow).values({ followerId, followingId: subject });
      await stampTierBadge(tx, {
        userId: subject,
        tiers: FOLLOWER_BADGE_TIERS,
        count: sql<number>`(select count(*) from follow where following_id = ${subject})`,
      });
    });
  };
  try {
    await Promise.all([run(one, first), run(two, second)]);
  } finally {
    one.release(true);
    two.release(true);
  }

  // 9,999 before, 10,001 after: serialized by the author lock, the second
  // writer reads the first's edge and stamps the tier the pair crossed.
  expect(await stamped(subject)).toEqual(["rising_star"]);
}, 60_000);

it("redacts the founder badge on the suspended stub, like every authored field", async () => {
  const subject = await insertUser("founder");
  await db.insert(pg.userBadge).values([
    { userId: subject, badge: "founder" },
    { userId: subject, badge: "popular" },
  ]);
  await db
    .update(pg.user)
    .set({ banned: true, banReason: "test", banExpires: null })
    .where(eq(pg.user.id, subject));
  const viewer = await insertUser("suspviewer");
  const [row] = await db
    .select({ username: pg.user.username })
    .from(pg.user)
    .where(eq(pg.user.id, subject));

  const profile = await getProfileByUsername(db, {
    username: row.username!,
    viewerId: viewer,
  });
  expect(profile.suspended).toBe(true);
  expect(profile.badges).toEqual([]);
});
