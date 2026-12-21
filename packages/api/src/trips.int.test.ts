import { afterAll, beforeAll, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { createPgDatabase, type PgDatabase } from "@my-tuums/db";
import * as pgSchema from "@my-tuums/db/schema";
import { createPgTestDatabase, type PgTestDatabase } from "@my-tuums/db/testing";
import { user } from "@my-tuums/db/schema";
import { createTestUser, truncateAll } from "./testing/harness.js";
import {
  beginGameCatalog as beginPg,
  publishGameCatalog as publishPg,
  releaseGameCatalog as releasePg,
} from "./game-catalog.js";
import { upsertGames as upsertPg, type StagedGameRow } from "./games-sync.js";
import { listGameFavorites, setGameFavorite } from "./games.js";
import { countingPg } from "./counting.js";

/** Item 7: Postgres trips for the 1,000-row catalog publish and the private favourites rail. */

let pg: PgTestDatabase;
let database: PgDatabase;
const now = new Date();

function row(igdbId: number): StagedGameRow {
  return {
    igdbId,
    slug: `trip-${igdbId}`,
    hashtagKey: `trip${igdbId}`,
    name: `Trip ${igdbId}`,
    summary: null,
    coverMediaPath: null,
    coverImageId: null,
    firstReleaseYear: null,
    firstReleaseDate: null,
    hypeCount: 0,
    genres: [],
    platforms: [],
    popularityRank: null,
  };
}

beforeAll(async () => {
  pg = await createPgTestDatabase();
  database = createPgDatabase(pg.pool);
});
afterAll(async () => {
  await pg.drop();
});

it("reports the trips for a 1,000-row catalog publish", async () => {
  const rows = Array.from({ length: 1_000 }, (_, index) => row(index + 1));

  await truncateAll();
  await pg.pool.query("delete from media_intent");
  await pg.pool.query("delete from game_catalog_lease");
  await pg.pool.query("delete from game");

  const pgCounter = await countingPg(pg);
  try {
    const runningId = await beginPg(pgCounter.db, now);
    await publishPg(pgCounter.db, runningId, rows, now, rows.length);
    await releasePg(pgCounter.db, runningId);
    const pgTrips = pgCounter.take();
    expect(await database.select().from(pgSchema.game)).toHaveLength(1_000);

    console.log(`1,000-row catalog trips on Postgres: ${pgTrips}`);
  } finally {
    pgCounter.close();
  }
});

it("reports the trips for a private profile's favourites rail", async () => {
  await truncateAll();
  await pg.pool.query("delete from game_favorite");
  await pg.pool.query("delete from game");
  await pg.pool.query(`delete from "user"`);

  const [owner, viewer] = await Promise.all([createTestUser(), createTestUser()]);
  const ownerUsername = owner.session.user.username ?? `private${owner.id}`;
  const viewerUsername = viewer.session.user.username ?? `viewer${viewer.id}`;
  await database.update(user).set({ isPrivate: true }).where(eq(user.id, owner.id));

  await database.insert(pgSchema.user).values([
    {
      id: owner.id,
      name: "Private Owner",
      email: `private+${owner.id}@example.test`,
      emailVerified: true,
      username: ownerUsername,
      role: "user",
      isPrivate: true,
    },
    {
      id: viewer.id,
      name: "Viewer",
      email: `viewer+${viewer.id}@example.test`,
      emailVerified: true,
      username: viewerUsername,
      role: "user",
    },
  ]);
  await upsertPg(database, [row(1)], now);
  await setGameFavorite(database, "trip-1", owner.id, true);

  const pgCounter = await countingPg(pg);
  try {
    await listGameFavorites(pgCounter.db, {
      username: ownerUsername,
      viewerId: viewer.id,
    });
    const pgTrips = pgCounter.take();
    console.log(`private favourites trips on Postgres: ${pgTrips}`);
  } finally {
    pgCounter.close();
  }
});
