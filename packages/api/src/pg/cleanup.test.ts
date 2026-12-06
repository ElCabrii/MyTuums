import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { createPgDatabase, type PgDatabase } from "@my-tuums/db/pg";
import * as pgSchema from "@my-tuums/db/pg/schema";
import { mediaIntent } from "@my-tuums/db/pg/schema";
import { createPgTestDatabase, type PgTestDatabase } from "@my-tuums/db/pg/testing";
import { beginMediaUpload, cleanupMediaIntents } from "./media-intents.js";

/**
 * Cleanup keeps D1's durable retry: a claim is an UPDATE, files are removed
 * outside a transaction, and the row disappears only after every file went.
 */

let pg: PgTestDatabase;
let db: PgDatabase;

function storage() {
  const removed: string[] = [];
  const fail = new Set<string>();
  return {
    removed,
    fail,
    remove(key: string) {
      if (fail.has(key)) return Promise.reject(new Error("storage unavailable"));
      removed.push(key);
      return Promise.resolve();
    },
  };
}

function keyFor(index: number): string {
  return `games/1-cover${String(index).padStart(6, "0")}.jpg`;
}

async function seedIntent(
  index: number,
  readyAt = new Date(0),
): Promise<{
  id: string;
  key: string;
  path: string;
}> {
  const key = keyFor(index);
  const path = `/media/${key}`;
  const id = await beginMediaUpload(db, "catalog", [path]);
  await db.update(mediaIntent).set({ readyAt }).where(eq(mediaIntent.id, id));
  return { id, key, path };
}

async function intent(id: string) {
  return db
    .select()
    .from(mediaIntent)
    .where(eq(mediaIntent.id, id))
    .then((rows) => rows[0]);
}

beforeAll(async () => {
  pg = await createPgTestDatabase();
  db = createPgDatabase(pg.pool);
});
afterAll(async () => {
  await pg.drop();
});
beforeEach(async () => {
  await pg.pool.query("delete from media_intent");
});

it("keeps the row when storage fails, then removes it on the retry", async () => {
  const first = storage();
  const { id, key } = await seedIntent(1);
  first.fail.add(key);

  expect(await cleanupMediaIntents(db, first, "catalog")).toEqual({ completed: 0, failed: 1 });
  const afterFailure = await intent(id);
  expect(afterFailure).toMatchObject({ kind: "cleanup", paths: [`/media/${key}`] });
  expect(afterFailure.readyAt.getTime()).toBeGreaterThan(Date.now());

  // The five-minute delay is what a real retry waits for; move it back.
  await db
    .update(mediaIntent)
    .set({ readyAt: new Date(0) })
    .where(eq(mediaIntent.id, id));
  const second = storage();
  expect(await cleanupMediaIntents(db, second, "catalog")).toEqual({ completed: 1, failed: 0 });
  expect(await intent(id)).toBeUndefined();
  expect(second.removed).toContain(key);
});

it("keeps a claimed row when the cleaner crashes before deleting it", async () => {
  const { id, key } = await seedIntent(2);
  // A crash after the claim: the row is already kind cleanup and delayed.
  await db.execute(sql`
    update media_intent set kind = 'cleanup',
      ready_at = clock_timestamp() + interval '5 minutes' where id = ${id}`);
  const afterCrash = await intent(id);
  expect(afterCrash.kind).toBe("cleanup");

  await db
    .update(mediaIntent)
    .set({ readyAt: new Date(0) })
    .where(eq(mediaIntent.id, id));
  const retry = storage();
  expect(await cleanupMediaIntents(db, retry, "catalog")).toEqual({ completed: 1, failed: 0 });
  expect(retry.removed).toContain(key);
  expect(await intent(id)).toBeUndefined();
});

it("never removes a file twice when two cleaners run at once", async () => {
  const [a, b] = await Promise.all([pg.connect(), pg.connect()]);
  const first = storage();
  const second = storage();
  try {
    await seedIntent(3);
    await seedIntent(4);
    const results = await Promise.all([
      cleanupMediaIntents(drizzle(a, { schema: pgSchema }), first, "catalog"),
      cleanupMediaIntents(drizzle(b, { schema: pgSchema }), second, "catalog"),
    ]);
    expect(results.reduce((sum, result) => sum + result.completed, 0)).toBe(2);
    expect(await db.select().from(mediaIntent)).toHaveLength(0);
    const removed = [...first.removed, ...second.removed];
    expect(new Set(removed).size).toBe(removed.length);
  } finally {
    a.release(true);
    b.release(true);
  }
});

it("moves one bad row behind the others and retries it without blocking 59 good rows", async () => {
  const ids: string[] = [];
  for (let index = 0; index < 60; index += 1) {
    const readyAt = new Date(index);
    ids.push((await seedIntent(index, readyAt)).id);
  }
  const badKey = keyFor(0);
  const first = storage();
  first.fail.add(badKey);

  const firstRun = await cleanupMediaIntents(db, first, "catalog");
  expect(firstRun).toEqual({ completed: 49, failed: 1 });
  expect(await db.select().from(mediaIntent)).toHaveLength(11);
  const bad = await intent(ids[0]);
  expect(bad.kind).toBe("cleanup");
  expect(bad.readyAt.getTime()).toBeGreaterThan(Date.now());

  await db
    .update(mediaIntent)
    .set({ readyAt: new Date(0) })
    .where(eq(mediaIntent.id, ids[0]));
  const second = storage();
  expect(await cleanupMediaIntents(db, second, "catalog")).toEqual({ completed: 11, failed: 0 });
  expect(await db.select().from(mediaIntent)).toHaveLength(0);
});

it("keeps the kind CHECK and releases the post-upload unique scope when claiming", async () => {
  const { id, key } = await seedIntent(10);
  await db.update(mediaIntent).set({ scope: "post:abc" }).where(eq(mediaIntent.id, id));

  const failing = storage();
  failing.fail.add(key);
  await cleanupMediaIntents(db, failing);
  const claimed = await intent(id);
  expect(claimed.kind).toBe("cleanup");

  // The partial unique index only covers kind = 'upload', so a new upload for
  // the same post scope is allowed while the cleanup row exists.
  const replacement = await beginMediaUpload(db, "post:abc", ["/media/games/1-replacement.jpg"]);
  expect(await intent(replacement)).toBeDefined();

  await expect(
    db.execute(sql`update media_intent set kind = 'bogus' where id = ${id}`),
  ).rejects.toThrow();
  await db
    .update(mediaIntent)
    .set({ readyAt: new Date(0) })
    .where(eq(mediaIntent.id, id));
  await db
    .update(mediaIntent)
    .set({ readyAt: new Date(0) })
    .where(eq(mediaIntent.id, replacement));
  const retry = storage();
  expect(await cleanupMediaIntents(db, retry)).toEqual({ completed: 2, failed: 0 });
});
