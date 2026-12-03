import { afterAll, beforeAll, expect, it } from "vitest";
import { call } from "@orpc/server";
import { eq } from "drizzle-orm";
import { createDatabase } from "@my-tuums/db";
import {
  follow as d1Follow,
  post as d1Post,
  postLike as d1Like,
  postRepost as d1Repost,
  user as d1User,
} from "@my-tuums/db/schema";
import { createPgDatabase, type PgDatabase } from "@my-tuums/db/pg";
import * as pg from "@my-tuums/db/pg/schema";
import { createPgTestDatabase, type PgTestDatabase } from "@my-tuums/db/pg/testing";
import { closeDb, db } from "../testing/runtime.js";
import { contextFor, createTestUser, truncateAll, type TestUser } from "../testing/harness.js";
import { appRouter } from "../router.js";
import { listPosts } from "./posts.js";
import { countingD1, countingPg } from "./counting.js";

/** Trips for a ranked first page and a ranked next page, D1 and Postgres. */

const NOW = new Date();
let pgDb: PgTestDatabase;
let pgDatabase: PgDatabase;
let viewer: TestUser;
const postIds: string[] = [];

async function copyUser(testUser: TestUser): Promise<void> {
  const [row] = await db.select().from(d1User).where(eq(d1User.id, testUser.id));
  if (!row) throw new Error("copyUser: no row");
  await pgDatabase.insert(pg.user).values({
    id: row.id,
    name: row.name,
    email: row.email,
    emailVerified: row.emailVerified,
    image: row.image,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    username: row.username,
    displayUsername: row.displayUsername,
    role: row.role,
    banned: row.banned,
    banExpires: row.banExpires,
    isPrivate: row.isPrivate,
  });
}

beforeAll(async () => {
  await truncateAll();
  pgDb = await createPgTestDatabase();
  pgDatabase = createPgDatabase(pgDb.pool);
  viewer = await createTestUser({ username: "rank-trip-viewer" });
  const others: TestUser[] = [];
  for (let index = 0; index < 10; index += 1) {
    others.push(await createTestUser({ username: `rank-trip-${index}` }));
  }
  await copyUser(viewer);
  for (const other of others) await copyUser(other);

  for (let index = 0; index < 150; index += 1) {
    const author = others[index % others.length];
    if (!author) throw new Error("no author");
    const id = crypto.randomUUID();
    const createdAt = new Date(NOW.getTime() - (index + 1) * 60_000);
    const values = { id, authorId: author.id, content: `rank trip ${index}`, createdAt };
    await db.insert(d1Post).values(values);
    await pgDatabase.insert(pg.post).values(values);
    postIds.push(id);
    if (index < 30) {
      const at = new Date(NOW.getTime() - index * 30_000);
      await db
        .insert(d1Like)
        .values({ postId: id, userId: viewer.id, createdAt: at })
        .onConflictDoNothing();
      await pgDatabase
        .insert(pg.postLike)
        .values({ postId: id, userId: viewer.id, createdAt: at })
        .onConflictDoNothing();
    }
    if (index < 20) {
      await db
        .insert(d1Repost)
        .values({
          postId: id,
          userId: viewer.id,
          createdAt: new Date(NOW.getTime() - index * 1000),
        })
        .onConflictDoNothing();
      await pgDatabase
        .insert(pg.postRepost)
        .values({
          postId: id,
          userId: viewer.id,
          createdAt: new Date(NOW.getTime() - index * 1000),
        })
        .onConflictDoNothing();
    }
  }
  const followedAuthor = others[0];
  if (!followedAuthor) throw new Error("no followed author");
  await db
    .insert(d1Follow)
    .values({ followerId: viewer.id, followingId: followedAuthor.id })
    .onConflictDoNothing();
  await pgDatabase
    .insert(pg.follow)
    .values({ followerId: viewer.id, followingId: followedAuthor.id })
    .onConflictDoNothing();
});

afterAll(async () => {
  await truncateAll();
  await pgDb.drop();
  await closeDb();
});

it("reports the trips for a ranked first page and next page on both implementations", async () => {
  const d1 = countingD1(db.$client);
  const d1Db = createDatabase(d1.binding);
  const pgCounter = await countingPg(pgDb);
  const trips: { call: string; d1: number; pg: number }[] = [];
  try {
    const d1First = await call(
      appRouter.post.list,
      { feed: "global", ranked: true, limit: 20 },
      { context: { ...contextFor(viewer), db: d1Db } },
    );
    const d1FirstTrips = d1.take();
    const d1Cursor = d1First.nextCursor ?? undefined;
    const d1SnapshotId = d1First.ranking?.snapshotId;

    const pgFirst = await listPosts(pgCounter.db, {
      feed: "global",
      ranked: true,
      limit: 20,
      viewerId: viewer.id,
      now: NOW,
    });
    const pgFirstTrips = pgCounter.take();
    const pgCursor = pgFirst.nextCursor ?? undefined;
    const pgSnapshotId = pgFirst.ranking?.snapshotId;
    trips.push({ call: "ranked first", d1: d1FirstTrips, pg: pgFirstTrips });

    await call(
      appRouter.post.list,
      { feed: "global", ranked: true, limit: 20, cursor: d1Cursor, snapshotId: d1SnapshotId },
      { context: { ...contextFor(viewer), db: d1Db } },
    );
    const d1NextTrips = d1.take();
    await listPosts(pgCounter.db, {
      feed: "global",
      ranked: true,
      limit: 20,
      cursor: pgCursor,
      snapshotId: pgSnapshotId,
      viewerId: viewer.id,
      now: NOW,
    });
    const pgNextTrips = pgCounter.take();
    trips.push({ call: "ranked next", d1: d1NextTrips, pg: pgNextTrips });

    console.log("ranked trips (D1 vs Postgres):", JSON.stringify(trips));
    const next = trips.find((trip) => trip.call === "ranked next");
    expect(next?.pg).toBeLessThanOrEqual(4);
  } finally {
    pgCounter.close();
  }
}, 180_000);
