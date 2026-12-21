import { afterAll, beforeAll, expect, it } from "vitest";
import { createPgDatabase, type PgDatabase } from "@my-tuums/db";
import * as pgSchema from "@my-tuums/db/schema";
import { createPgTestDatabase, type PgTestDatabase } from "@my-tuums/db/testing";
import { beginGameCatalog, publishGameCatalog, releaseGameCatalog } from "./game-catalog.js";
import type { StagedGameRow } from "./games-sync.js";
import { countingPg } from "./testing/counting.js";

/** A 1,000-row catalog publish lands every row; its round trips are printed. */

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

it("publishes a 1,000-row catalog", async () => {
  const rows = Array.from({ length: 1_000 }, (_, index) => row(index + 1));

  const counter = await countingPg(pg);
  try {
    const runningId = await beginGameCatalog(counter.db, now);
    await publishGameCatalog(counter.db, runningId, rows, now, rows.length);
    await releaseGameCatalog(counter.db, runningId);
    const trips = counter.take();
    expect(await database.select().from(pgSchema.game)).toHaveLength(1_000);

    console.log(`1,000-row catalog trips: ${trips}`);
  } finally {
    counter.close();
  }
});
