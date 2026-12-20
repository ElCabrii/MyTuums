import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { game, mediaIntent } from "@my-tuums/db/schema";
import { seedGamesFixture, stagedGameFixtureSchema } from "./games-fixture.js";
import { db } from "./testing/runtime.js";

const fixture = stagedGameFixtureSchema
  .array()
  .parse(
    JSON.parse(readFileSync(new URL("../../db/fixtures/games.json", import.meta.url), "utf8")),
  );

it("seeds the committed game catalog without storage", async () => {
  const result = await seedGamesFixture({ db, storage: null });
  expect(result).toEqual({ seeded: fixture.length, coversUploaded: 0 });
  const rows = await db
    .select({
      igdbId: game.igdbId,
      slug: game.slug,
      hashtagKey: game.hashtagKey,
      name: game.name,
      summary: game.summary,
      coverImageId: game.coverImageId,
      firstReleaseYear: game.firstReleaseYear,
      firstReleaseDate: game.firstReleaseDate,
      genres: game.genres,
      platforms: game.platforms,
      popularityRank: game.popularityRank,
      hypeCount: game.hypeCount,
      favoriteCount: game.favoriteCount,
      coverMediaPath: game.coverMediaPath,
    })
    .from(game);
  expect(rows.sort((a, b) => a.igdbId - b.igdbId)).toEqual(
    fixture
      .map((row) => ({
        ...row,
        firstReleaseDate: row.firstReleaseDate ?? null,
        hypeCount: row.hypeCount ?? 0,
        favoriteCount: 0,
        coverMediaPath: null,
      }))
      .sort((a, b) => a.igdbId - b.igdbId),
  );
});

it("uploads fixture covers and consumes their intents", async () => {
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
  const result = await seedGamesFixture({ db, storage });
  const expectedCovers = fixture.filter((row) => row.coverImageId !== null).length;
  expect(result.coversUploaded).toBe(expectedCovers);
  expect(keys).toHaveLength(expectedCovers);
  expect(await db.select().from(mediaIntent)).toHaveLength(0);
});
