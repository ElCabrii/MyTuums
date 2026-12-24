import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { createPgDatabase, type PgDatabase } from "@my-tuums/db";
import * as pgSchema from "@my-tuums/db/schema";
import { game, mediaIntent } from "@my-tuums/db/schema";
import { createPgTestDatabase, type PgTestDatabase } from "@my-tuums/db/testing";
import {
  beginGameCatalog,
  CatalogAlreadyCurrent,
  CatalogLeaseError,
  cleanupGameCatalogLease,
  publishGameCatalog,
  releaseGameCatalog,
} from "./game-catalog.js";
import { beginMediaUpload, cleanupMediaIntents } from "./media-intents.js";
import type { StagedGameRow } from "./games-sync.js";
import { upsertGames } from "./testing/games.js";

/**
 * The catalog publisher's behaviour on Postgres: the lease clock, the
 * `running_id` fence, and the four publish checks. Each test writes the
 * state a real sync would, then drives the boundary directly.
 */

let pg: PgTestDatabase;
let db: PgDatabase;

function row(overrides: Partial<StagedGameRow> & { igdbId: number }): StagedGameRow {
  return {
    slug: `game-${overrides.igdbId}`,
    hashtagKey: `game${overrides.igdbId}`,
    name: `Game ${overrides.igdbId}`,
    summary: null,
    coverMediaPath: null,
    coverImageId: null,
    firstReleaseYear: null,
    firstReleaseDate: null,
    hypeCount: 0,
    genres: [],
    platforms: [],
    popularityRank: null,
    ...overrides,
  };
}

function memoryStorage() {
  const objects = new Map<string, Uint8Array>();
  const removed: string[] = [];
  return {
    objects,
    removed,
    put(key: string, bytes: Uint8Array) {
      objects.set(key, bytes);
      return Promise.resolve();
    },
    remove(key: string) {
      removed.push(key);
      objects.delete(key);
      return Promise.resolve();
    },
  };
}

async function secondConnection() {
  const client = await pg.connect();
  return { db: drizzle(client, { schema: pgSchema }), close: () => client.release(true) };
}

async function reset() {
  await pg.pool.query("delete from media_intent");
  await pg.pool.query("delete from game_catalog_lease");
  await pg.pool.query("delete from game");
}

beforeAll(async () => {
  pg = await createPgTestDatabase();
  db = createPgDatabase(pg.pool);
});
afterAll(async () => {
  await pg.drop();
});
beforeEach(reset);

it("leases from the database clock, so a late start can still publish", async () => {
  const scheduledAt = new Date(Date.now() - 31 * 60_000);
  const runningId = await beginGameCatalog(db, scheduledAt);

  await expect(
    publishGameCatalog(db, runningId, [row({ igdbId: 1 })], scheduledAt, 1),
  ).resolves.toEqual({ written: 1, unchanged: 0 });
});

it("fences a lost run by running_id even when a retry has the same syncedAt", async () => {
  const syncedAt = new Date();
  const stale = await beginGameCatalog(db, syncedAt);
  await pg.pool.query(
    "update game_catalog_lease set lease_until = clock_timestamp() - interval '1 minute' where id = 1",
  );

  const current = await beginGameCatalog(db, syncedAt);
  expect(current).not.toBe(stale);

  await expect(
    publishGameCatalog(db, stale, [row({ igdbId: 1 })], syncedAt, 1),
  ).rejects.toBeInstanceOf(CatalogLeaseError);
  await releaseGameCatalog(db, stale);
  await expect(publishGameCatalog(db, current, [row({ igdbId: 2 })], syncedAt, 1)).resolves.toEqual(
    { written: 1, unchanged: 0 },
  );
});

it("refuses a dropped game, a changed hashtag, and the wrong row count", async () => {
  await upsertGames(db, [row({ igdbId: 1 })]);
  const before = await db.select().from(game);

  for (const [staged, expected] of [
    [[row({ igdbId: 2 })], 1],
    [[row({ igdbId: 1, hashtagKey: "replacement" })], 1],
    [[row({ igdbId: 1 })], 2],
    [[], 0],
  ] as const) {
    const runningId = await beginGameCatalog(db, new Date());
    try {
      await expect(
        publishGameCatalog(db, runningId, staged, new Date(), expected),
      ).rejects.toBeInstanceOf(CatalogLeaseError);
      expect(await db.select().from(game)).toEqual(before);
    } finally {
      await releaseGameCatalog(db, runningId);
    }
  }
});

it("refuses a new or changed cover with no live upload record", async () => {
  await upsertGames(db, [
    row({ igdbId: 1, coverMediaPath: "/media/old.jpg", coverImageId: "old" }),
  ]);

  for (const readyAt of [undefined, new Date(0)] as const) {
    const runningId = await beginGameCatalog(db, new Date());
    const path = `/media/new-${runningId}.jpg`;
    if (readyAt !== undefined) {
      const intent = await beginMediaUpload(db, `catalog:${runningId}`, [path]);
      await db.update(mediaIntent).set({ readyAt }).where(eq(mediaIntent.id, intent));
    }
    await expect(
      publishGameCatalog(
        db,
        runningId,
        [row({ igdbId: 1, coverMediaPath: path, coverImageId: "new" })],
        new Date(),
        1,
      ),
    ).rejects.toBeInstanceOf(CatalogLeaseError);
    await releaseGameCatalog(db, runningId);
  }
});

it("claims the live upload row and is safe to publish twice", async () => {
  const runningId = await beginGameCatalog(db, new Date());
  const path = `/media/cover-${runningId}.jpg`;
  await beginMediaUpload(db, `catalog:${runningId}`, [path]);

  const staged = [row({ igdbId: 1, coverMediaPath: path, coverImageId: "cover" })];
  expect(await publishGameCatalog(db, runningId, staged, new Date(), 1)).toEqual({
    written: 1,
    unchanged: 0,
  });
  expect(await db.select().from(mediaIntent)).toHaveLength(0);
  expect(await publishGameCatalog(db, runningId, staged, new Date(), 1)).toEqual({
    written: 0,
    unchanged: 1,
  });
  await releaseGameCatalog(db, runningId);
});

it("cleanup claims expired uploads before deleting files", async () => {
  const storage = memoryStorage();
  const runningId = await beginGameCatalog(db, new Date());
  const key = `games/1-cover${runningId.replaceAll("-", "").slice(0, 12)}.jpg`;
  const path = `/media/${key}`;
  const intent = await beginMediaUpload(db, `catalog:${runningId}`, [path]);
  await storage.put(key, new Uint8Array([1]));
  await db
    .update(mediaIntent)
    .set({ readyAt: new Date(0) })
    .where(eq(mediaIntent.id, intent));

  await cleanupMediaIntents(db, storage, `catalog:${runningId}`);

  expect(await db.select().from(mediaIntent)).toHaveLength(0);
  expect(storage.removed).toContain(key);
  expect(storage.objects.size).toBe(0);
});

it("does not let cleanup steal a cover a publish is claiming, in either order", async () => {
  const storage = memoryStorage();
  const [a, b] = await Promise.all([secondConnection(), secondConnection()]);
  try {
    // Publish first: the live intent is claimed by publish, so cleanup finds nothing.
    const first = await beginGameCatalog(a.db, new Date());
    const firstPath = `/media/games/1-live${first.replaceAll("-", "").slice(0, 12)}.jpg`;
    await beginMediaUpload(db, `catalog:${first}`, [firstPath]);
    await publishGameCatalog(
      a.db,
      first,
      [row({ igdbId: 1, coverMediaPath: firstPath, coverImageId: "one" })],
      new Date(),
      1,
    );
    await cleanupMediaIntents(b.db, storage, `catalog:${first}`);
    expect(await db.select().from(mediaIntent)).toHaveLength(0);
    await releaseGameCatalog(a.db, first);

    // Cleanup first: it claims the expired intent, so publish refuses.
    const second = await beginGameCatalog(a.db, new Date());
    const secondPath = `/media/games/1-stale${second.replaceAll("-", "").slice(0, 12)}.jpg`;
    const intent = await beginMediaUpload(db, `catalog:${second}`, [secondPath]);
    await storage.put(
      `games/1-stale${second.replaceAll("-", "").slice(0, 12)}.jpg`,
      new Uint8Array([1]),
    );
    await db
      .update(mediaIntent)
      .set({ readyAt: new Date(0) })
      .where(eq(mediaIntent.id, intent));
    await cleanupMediaIntents(b.db, storage, `catalog:${second}`);
    await expect(
      publishGameCatalog(
        a.db,
        second,
        [row({ igdbId: 1, coverMediaPath: secondPath, coverImageId: "two" })],
        new Date(),
        1,
      ),
    ).rejects.toBeInstanceOf(CatalogLeaseError);
  } finally {
    a.close();
    b.close();
  }
});

it("rejects duplicate or superseded schedules at lease acquisition", async () => {
  const scheduledAt = new Date("2026-09-15T00:00:00Z");
  const runningId = await beginGameCatalog(db, scheduledAt, true);
  await publishGameCatalog(db, runningId, [row({ igdbId: 1 })], scheduledAt, 1);
  await releaseGameCatalog(db, runningId);

  await expect(beginGameCatalog(db, scheduledAt, true)).rejects.toBeInstanceOf(
    CatalogAlreadyCurrent,
  );
  await expect(beginGameCatalog(db, new Date(0), true)).rejects.toBeInstanceOf(
    CatalogAlreadyCurrent,
  );
  const newer = await beginGameCatalog(db, new Date(scheduledAt.getTime() + 86_400_000), true);
  expect(newer).not.toBe(runningId);
  await expect(
    beginGameCatalog(db, new Date(scheduledAt.getTime() + 172_800_000), true),
  ).rejects.toBeInstanceOf(CatalogLeaseError);
  await releaseGameCatalog(db, newer);
});

it("rolls back every row when a mid-publish write fails", async () => {
  await upsertGames(db, [row({ igdbId: 1, name: "Original" })]);
  const before = await db.select().from(game);
  const runningId = await beginGameCatalog(db, new Date());
  await pg.pool.query(`create function reject_game_test() returns trigger language plpgsql as $$
    begin if new.igdb_id = 999 then raise exception 'injected'; end if; return new; end $$`);
  await pg.pool.query(
    "create trigger reject_game_test before insert on game for each row execute function reject_game_test()",
  );
  try {
    await expect(
      publishGameCatalog(
        db,
        runningId,
        [row({ igdbId: 1, name: "Changed" }), row({ igdbId: 999 })],
        new Date(),
        2,
      ),
    ).rejects.toThrow();
    expect(await db.select().from(game)).toEqual(before);
  } finally {
    await pg.pool.query("drop trigger reject_game_test on game");
    await pg.pool.query("drop function reject_game_test()");
    await releaseGameCatalog(db, runningId);
  }
});

it("keeps live favourites and the original creation time through a refresh", async () => {
  const createdAt = new Date("2026-01-01T00:00:00Z");
  await pg.pool.query(
    `insert into "user" (id, name, email, email_verified) values ('fav-user', 'F', 'fav@example.test', true)`,
  );
  await upsertGames(db, [row({ igdbId: 1, name: "Original" })]);
  await pg.pool.query("update game set created_at = $1 where igdb_id = 1", [createdAt]);
  await pg.pool.query("insert into game_favorite (game_id, user_id) values (1, 'fav-user')");

  const runningId = await beginGameCatalog(db, new Date());
  await publishGameCatalog(db, runningId, [row({ igdbId: 1, name: "Refreshed" })], new Date(), 1);
  await releaseGameCatalog(db, runningId);

  const [current] = await db.select().from(game).where(eq(game.igdbId, 1));
  expect(current).toMatchObject({
    name: "Refreshed",
    favoriteCount: 1,
    createdAt,
    hashtagKey: "game1",
  });
});

it("grants one lease to concurrent starters and clears an expired one", async () => {
  const starts = await Promise.allSettled(
    Array.from({ length: 5 }, () => beginGameCatalog(db, new Date())),
  );
  expect(starts.filter((result) => result.status === "fulfilled")).toHaveLength(1);
  const winner = starts.find((result) => result.status === "fulfilled")?.value;
  if (winner === undefined) throw new Error("no lease winner");

  await pg.pool.query(
    "update game_catalog_lease set lease_until = clock_timestamp() - interval '1 minute' where id = 1",
  );
  await cleanupGameCatalogLease(db);
  const next = await beginGameCatalog(db, new Date());
  expect(next).not.toBe(winner);
  await releaseGameCatalog(db, next);
});

it("hands slugs from one game to another, whichever of the two is written first", async () => {
  // 1 and 2 swap; 3, which is new, takes the slug 4 gives up.
  const staged = [
    row({ igdbId: 1, slug: "doom" }),
    row({ igdbId: 2, slug: "doom-2016" }),
    row({ igdbId: 3, slug: "quake" }),
    row({ igdbId: 4, slug: "quake-ii" }),
  ];
  for (const order of [staged, [...staged].reverse()]) {
    await reset();
    await upsertGames(db, [
      row({ igdbId: 1, slug: "doom-2016" }),
      row({ igdbId: 2, slug: "doom" }),
      row({ igdbId: 4, slug: "quake" }),
    ]);
    const runningId = await beginGameCatalog(db, new Date());
    await publishGameCatalog(db, runningId, order, new Date(), order.length);

    expect(
      await db.select({ igdbId: game.igdbId, slug: game.slug }).from(game).orderBy(game.igdbId),
    ).toEqual(staged.map(({ igdbId, slug }) => ({ igdbId, slug })));
  }
});

it("publishes 131 rows only when the expected count matches, and republishes safely", async () => {
  await upsertGames(db, [row({ igdbId: 1, name: "Original" })]);
  const before = await db.select().from(game);
  const rows = Array.from({ length: 131 }, (_, index) =>
    row({ igdbId: index + 1, name: `Refreshed ${index + 1}` }),
  );

  const runningId = await beginGameCatalog(db, new Date());
  await expect(
    publishGameCatalog(db, runningId, rows.slice(0, 130), new Date(), 131),
  ).rejects.toBeInstanceOf(CatalogLeaseError);
  expect(await db.select().from(game)).toEqual(before);

  expect(await publishGameCatalog(db, runningId, rows, new Date(), 131)).toEqual({
    written: 131,
    unchanged: 0,
  });
  expect(await db.select().from(game)).toHaveLength(131);
  expect(await publishGameCatalog(db, runningId, rows, new Date(), 131)).toEqual({
    written: 0,
    unchanged: 131,
  });
  await releaseGameCatalog(db, runningId);
});

it("publishes a released run again and never overwrites a newer one", async () => {
  const first = await beginGameCatalog(db, new Date());
  await publishGameCatalog(db, first, [row({ igdbId: 1, name: "First" })], new Date(), 1);
  await releaseGameCatalog(db, first);

  await expect(
    publishGameCatalog(db, first, [row({ igdbId: 1, name: "First" })], new Date(), 1),
  ).resolves.toEqual({ written: 0, unchanged: 1 });

  const second = await beginGameCatalog(db, new Date());
  await publishGameCatalog(db, second, [row({ igdbId: 1, name: "Second" })], new Date(), 1);
  await releaseGameCatalog(db, second);

  await expect(
    publishGameCatalog(db, first, [row({ igdbId: 1, name: "First" })], new Date(), 1),
  ).resolves.toEqual({ written: 0, unchanged: 1 });

  const [current] = await db.select().from(game).where(eq(game.igdbId, 1));
  expect(current.name).toBe("Second");
});
