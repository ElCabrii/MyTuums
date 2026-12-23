import { afterAll, beforeAll, expect, it } from "vitest";
import { createPgDatabase, type PgDatabase } from "@my-tuums/db";
import * as pg from "@my-tuums/db/schema";
import { createPgTestDatabase, type PgTestDatabase } from "@my-tuums/db/testing";
import { listPosts } from "./posts.js";
import { countingPg } from "./testing/counting.js";

/** Trips for a ranked first page and a ranked next page. */

const NOW = new Date();
let pgDb: PgTestDatabase;
let pgDatabase: PgDatabase;
const viewerId = "rank-trip-viewer";
const others = Array.from({ length: 10 }, (_, index) => `rank-trip-${index}`);

beforeAll(async () => {
  pgDb = await createPgTestDatabase();
  pgDatabase = createPgDatabase(pgDb.pool);
  await pgDatabase.insert(pg.user).values(
    [viewerId, ...others].map((id) => ({
      id,
      name: id,
      email: `${id}@example.test`,
      emailVerified: true,
      username: id,
    })),
  );

  for (let index = 0; index < 150; index += 1) {
    const authorId = others[index % others.length];
    if (!authorId) throw new Error("no author");
    const id = crypto.randomUUID();
    const createdAt = new Date(NOW.getTime() - (index + 1) * 60_000);
    const values = { id, authorId, content: `rank trip ${index}`, createdAt };
    await pgDatabase.insert(pg.post).values(values);
    if (index < 30) {
      const at = new Date(NOW.getTime() - index * 30_000);
      await pgDatabase
        .insert(pg.postLike)
        .values({ postId: id, userId: viewerId, createdAt: at })
        .onConflictDoNothing();
    }
    if (index < 20) {
      await pgDatabase
        .insert(pg.postRepost)
        .values({
          postId: id,
          userId: viewerId,
          createdAt: new Date(NOW.getTime() - index * 1000),
        })
        .onConflictDoNothing();
    }
  }
  const followedAuthor = others[0];
  if (!followedAuthor) throw new Error("no followed author");
  await pgDatabase
    .insert(pg.follow)
    .values({ followerId: viewerId, followingId: followedAuthor })
    .onConflictDoNothing();
});

afterAll(async () => {
  await pgDb.drop();
});

it("keeps ranked pages within their round-trip ceilings, one query at a time", async () => {
  const pgCounter = await countingPg(pgDb);
  const trips: { call: string; pg: number }[] = [];
  try {
    const pgFirst = await listPosts(pgCounter.db, {
      feed: "global",
      ranked: true,
      limit: 20,
      viewerId,
      now: NOW,
    });
    const pgFirstTrips = pgCounter.take();
    const pgCursor = pgFirst.nextCursor ?? undefined;
    const pgSnapshotId = pgFirst.ranking?.snapshotId;
    trips.push({ call: "ranked first", pg: pgFirstTrips });

    await listPosts(pgCounter.db, {
      feed: "global",
      ranked: true,
      limit: 20,
      cursor: pgCursor,
      snapshotId: pgSnapshotId,
      viewerId,
      now: NOW,
    });
    const pgNextTrips = pgCounter.take();
    trips.push({ call: "ranked next", pg: pgNextTrips });

    console.log("ranked trips:", JSON.stringify(trips));
    expect(pgFirstTrips).toBeLessThanOrEqual(10);
    expect(pgNextTrips).toBeLessThanOrEqual(3);
    expect(pgCounter.overlaps()).toBe(0);
  } finally {
    pgCounter.close();
  }
}, 180_000);
