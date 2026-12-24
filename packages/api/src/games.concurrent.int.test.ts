import { afterAll, beforeAll, expect, it } from "vitest";
import { drizzle } from "drizzle-orm/node-postgres";
import { eq } from "drizzle-orm";
import { createPgDatabase, type PgDatabase } from "@my-tuums/db";
import * as pgSchema from "@my-tuums/db/schema";
import { game } from "@my-tuums/db/schema";
import { createPgTestDatabase, type PgTestDatabase } from "@my-tuums/db/testing";
import {
  beginGameCatalog,
  CatalogLeaseError,
  publishGameCatalog,
  releaseGameCatalog,
} from "./game-catalog.js";
import { setGameFavorite } from "./games.js";
import type { StagedGameRow } from "./games-sync.js";
import { upsertGames } from "./testing/games.js";

/**
 * Two connections at once: the lease lets one sync start, a takeover fences
 * the old publisher out of the catalog, and the favourite pair never loses a
 * count.
 */

let pg: PgTestDatabase;
let db: PgDatabase;
const now = new Date();

function row(overrides: Partial<StagedGameRow> & { igdbId: number }): StagedGameRow {
  return {
    slug: `game-${overrides.igdbId}`,
    hashtagKey: `game${overrides.igdbId}`,
    name: `Game ${overrides.igdbId}`,
    summary: null,
    coverMediaPath: null,
    coverImageId: null,
    firstReleaseYear: 2020,
    firstReleaseDate: null,
    hypeCount: 0,
    genres: [],
    platforms: [],
    popularityRank: null,
    ...overrides,
  };
}

async function secondConnection(): Promise<{ db: PgDatabase; close: () => void }> {
  const client = await pg.connect();
  return {
    db: drizzle(client, { schema: pgSchema }),
    close: () => client.release(true),
  };
}

beforeAll(async () => {
  pg = await createPgTestDatabase();
  db = createPgDatabase(pg.pool);
  await upsertGames(db, [row({ igdbId: 1, name: "Original" })]);
});
afterAll(async () => {
  await pg.drop();
});

it("lets exactly one of two syncs take the lease", async () => {
  const [first, second] = await Promise.all([secondConnection(), secondConnection()]);
  try {
    const results = await Promise.allSettled([
      beginGameCatalog(first.db, now),
      beginGameCatalog(second.db, now),
    ]);
    const winners = results.filter((result) => result.status === "fulfilled");
    const losers = results.filter(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    );
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
    expect(losers[0].reason).toBeInstanceOf(CatalogLeaseError);

    const winner = winners[0].value;
    await releaseGameCatalog(db, winner);
  } finally {
    first.close();
    second.close();
  }
});

it("refuses to publish after its lease was taken over, writing nothing", async () => {
  const lease = await beginGameCatalog(db, now);

  // Simulate another sync acquiring the lease after expiry: a different
  // `lease_until` is the fence.
  await pg.pool.query(
    `update game_catalog_lease set running_id = 'replacement-run',
      lease_until = clock_timestamp() + interval '30 minutes' where id = 1`,
  );

  try {
    await expect(
      publishGameCatalog(
        db,
        lease,
        [row({ igdbId: 1, name: "Changed" }), row({ igdbId: 99 })],
        now,
        2,
      ),
    ).rejects.toBeInstanceOf(CatalogLeaseError);

    const [current] = await db.select({ name: game.name }).from(game).where(eq(game.igdbId, 1));
    expect(current.name).toBe("Original");
    const inserted = await pg.pool.query("select 1 from game where igdb_id = 99");
    expect(inserted.rowCount).toBe(0);
  } finally {
    await pg.pool.query(
      "update game_catalog_lease set running_id = null, lease_until = null where id = 1",
    );
  }
});

it("skips rows that did not change on a new run, and republishing a run is a no-op", async () => {
  const first = await beginGameCatalog(db, now);
  expect(await publishGameCatalog(db, first, [row({ igdbId: 1 })], now, 1)).toEqual({
    written: 1,
    unchanged: 0,
  });
  expect(
    await publishGameCatalog(db, first, [row({ igdbId: 1, name: "Changed in place" })], now, 1),
  ).toEqual({ written: 0, unchanged: 1 });
  await releaseGameCatalog(db, first);

  const second = await beginGameCatalog(db, now);
  expect(await publishGameCatalog(db, second, [row({ igdbId: 1 })], now, 1)).toEqual({
    written: 0,
    unchanged: 1,
  });
  await releaseGameCatalog(db, second);

  const third = await beginGameCatalog(db, now);
  try {
    expect(
      await publishGameCatalog(db, third, [row({ igdbId: 1, name: "Renamed" })], now, 1),
    ).toEqual({ written: 1, unchanged: 0 });
  } finally {
    await releaseGameCatalog(db, third);
  }
});

it("keeps one favourite and then zero under two concurrent writers", async () => {
  await pg.pool.query(
    `insert into "user" (id, name, email, email_verified) values ('concurrent-user', 'C', 'c@example.test', true)`,
  );

  const [first, second] = await Promise.all([secondConnection(), secondConnection()]);
  try {
    await Promise.all([
      setGameFavorite(first.db, "game-1", "concurrent-user", true),
      setGameFavorite(second.db, "game-1", "concurrent-user", true),
    ]);
    const added = await pg.pool.query<{ favorite_count: number }>(
      "select favorite_count from game where igdb_id = 1",
    );
    expect(added.rows[0].favorite_count).toBe(1);

    await Promise.all([
      setGameFavorite(first.db, "game-1", "concurrent-user", false),
      setGameFavorite(second.db, "game-1", "concurrent-user", false),
    ]);
    const removed = await pg.pool.query<{ favorite_count: number }>(
      "select favorite_count from game where igdb_id = 1",
    );
    expect(removed.rows[0].favorite_count).toBe(0);
  } finally {
    first.close();
    second.close();
  }
});
