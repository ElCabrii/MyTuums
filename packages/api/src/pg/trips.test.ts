import { afterAll, beforeAll, expect, it } from "vitest";
import { call } from "@orpc/server";
import { eq } from "drizzle-orm";
import { createDatabase } from "@my-tuums/db";
import { createPgDatabase, type PgDatabase } from "@my-tuums/db/pg";
import * as pgSchema from "@my-tuums/db/pg/schema";
import { createPgTestDatabase, type PgTestDatabase } from "@my-tuums/db/pg/testing";
import { game, user } from "@my-tuums/db/schema";
import { closeDb, db } from "../testing/runtime.js";
import { contextFor, createTestUser, truncateAll } from "../testing/harness.js";
import { appRouter } from "../router.js";
import {
  beginGameCatalog as beginD1,
  publishGameCatalog as publishD1,
  releaseGameCatalog as releaseD1,
  stageGameCatalog as stageD1,
} from "../game-catalog.js";
import { upsertGames as upsertD1, type StagedGameRow } from "../games-sync.js";
import {
  beginGameCatalog as beginPg,
  publishGameCatalog as publishPg,
  releaseGameCatalog as releasePg,
} from "./game-catalog.js";
import { listGameFavorites, setGameFavorite } from "./games.js";
import { upsertGames as upsertPg } from "./games-sync.js";
import { countingD1, countingPg } from "./counting.js";

/** Item 7: trips for the 1,000-row catalog publish and private-profile favourites. */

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
  await closeDb();
});

it("reports the trips for a 1,000-row catalog publish on both implementations", async () => {
  const rows = Array.from({ length: 1_000 }, (_, index) => row(index + 1));

  await truncateAll();
  await pg.pool.query("delete from media_intent");
  await pg.pool.query("delete from game_catalog_lease");
  await pg.pool.query("delete from game");

  const d1 = countingD1(db.$client);
  const d1Db = createDatabase(d1.binding);
  const d1Version = await beginD1(d1Db, now);
  await stageD1(d1Db, d1Version, rows);
  await publishD1(d1Db, d1Version, rows.length);
  await releaseD1(d1Db, d1Version);
  const d1Trips = d1.take();
  expect(await db.select().from(game)).toHaveLength(1_000);

  const pgCounter = await countingPg(pg);
  try {
    const runningId = await beginPg(pgCounter.db, now);
    await publishPg(pgCounter.db, runningId, rows, now, rows.length);
    await releasePg(pgCounter.db, runningId);
    const pgTrips = pgCounter.take();
    expect(await database.select().from(pgSchema.game)).toHaveLength(1_000);

    console.log(`1,000-row catalog trips: D1=${d1Trips} Postgres=${pgTrips}`);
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
  await db.update(user).set({ isPrivate: true }).where(eq(user.id, owner.id));
  await upsertD1(db, [row(1)], now);
  await call(appRouter.game.favorite, { slug: "trip-1" }, { context: contextFor(owner) });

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

  const d1 = countingD1(db.$client);
  const d1Db = createDatabase(d1.binding);
  await call(
    appRouter.game.favorites,
    { username: ownerUsername },
    { context: { ...contextFor(viewer), db: d1Db } },
  );
  const d1Trips = d1.take();

  const pgCounter = await countingPg(pg);
  try {
    await listGameFavorites(pgCounter.db, {
      username: ownerUsername,
      viewerId: viewer.id,
    });
    const pgTrips = pgCounter.take();
    console.log(`private favourites trips: D1=${d1Trips} Postgres=${pgTrips}`);
  } finally {
    pgCounter.close();
  }
});
