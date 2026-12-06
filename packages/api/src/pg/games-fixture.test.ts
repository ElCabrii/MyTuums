import { afterAll, beforeAll, expect, it } from "vitest";
import { createDatabase } from "@my-tuums/db";
import { createTestDatabase } from "@my-tuums/db/testing/d1";
import { game as d1Game } from "@my-tuums/db/schema";
import { isNotNull } from "drizzle-orm";
import { createPgDatabase, type PgDatabase } from "@my-tuums/db/pg";
import * as pg from "@my-tuums/db/pg/schema";
import { createPgTestDatabase, type PgTestDatabase } from "@my-tuums/db/pg/testing";
import { seedGamesFixture as d1Seed } from "../games-fixture.js";
import { seedGamesFixture as pgSeed } from "./games-fixture.js";

/** The committed fixture seeds the same catalog through both publishers. */

let d1Runtime: Awaited<ReturnType<typeof createTestDatabase>>;
let d1: ReturnType<typeof createDatabase>;
let pgDb: PgTestDatabase;
let pgDatabase: PgDatabase;

beforeAll(async () => {
  d1Runtime = await createTestDatabase();
  d1 = d1Runtime.db;
  pgDb = await createPgTestDatabase();
  pgDatabase = createPgDatabase(pgDb.pool);
});
afterAll(async () => {
  await pgDb.drop();
  await d1Runtime.dispose();
});

function normalizeCover(path: string | null): string | null {
  return path === null ? null : path.replace(/\.([0-9a-f]{32})\.(jpg|png)$/u, ".<version>.$2");
}

it("seeds the same catalog without storage", async () => {
  const d1Result = await d1Seed({ db: d1, storage: null });
  const pgResult = await pgSeed({ db: pgDatabase, storage: null });
  expect(pgResult).toEqual(d1Result);

  const d1Rows = await d1.select().from(d1Game).orderBy(d1Game.igdbId);
  const pgRows = await pgDatabase.select().from(pg.game).orderBy(pg.game.igdbId);
  expect(pgRows.length).toBe(d1Rows.length);
  for (const [index, pageRow] of pgRows.entries()) {
    const row = d1Rows[index];
    expect({
      igdbId: pageRow.igdbId,
      slug: pageRow.slug,
      hashtagKey: pageRow.hashtagKey,
      name: pageRow.name,
      summary: pageRow.summary,
      coverImageId: pageRow.coverImageId ?? null,
      firstReleaseYear: pageRow.firstReleaseYear,
      genres: pageRow.genres,
      platforms: pageRow.platforms,
      popularityRank: pageRow.popularityRank,
      favoriteCount: pageRow.favoriteCount,
      hypeCount: pageRow.hypeCount,
      firstReleaseDate: pageRow.firstReleaseDate,
      cover: normalizeCover(pageRow.coverMediaPath),
    }).toEqual({
      igdbId: row.igdbId,
      slug: row.slug,
      hashtagKey: row.hashtagKey,
      name: row.name,
      summary: row.summary,
      coverImageId: row.coverImageId,
      firstReleaseYear: row.firstReleaseYear,
      genres: row.genres,
      platforms: row.platforms,
      popularityRank: row.popularityRank,
      favoriteCount: row.favoriteCount,
      hypeCount: row.hypeCount,
      firstReleaseDate: row.firstReleaseDate,
      cover: normalizeCover(row.coverMediaPath),
    });
  }
});

it("uploads one cover per fixture cover and consumes every intent", async () => {
  const keys: string[] = [];
  const storage = {
    put(key: string) {
      keys.push(key);
      return Promise.resolve();
    },
    remove() {
      return Promise.resolve();
    },
    head() {
      return Promise.resolve(null);
    },
    get() {
      return Promise.resolve(null);
    },
  };
  const d1Result = await d1Seed({ db: d1, storage });
  const d1Keys = [...keys];
  keys.length = 0;
  const pgResult = await pgSeed({ db: pgDatabase, storage });
  expect(pgResult.coversUploaded).toBe(d1Result.coversUploaded);
  expect(keys.length).toBe(d1Keys.length);
  expect(await pgDatabase.select().from(pg.mediaIntent)).toHaveLength(0);
  const pgCovers = await pgDatabase
    .select({ cover: pg.game.coverMediaPath })
    .from(pg.game)
    .where(isNotNull(pg.game.coverMediaPath));
  expect(pgCovers.every((row) => row.cover !== null)).toBe(true);
});
