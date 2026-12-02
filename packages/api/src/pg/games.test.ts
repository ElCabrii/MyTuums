import { afterAll, beforeAll, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { createPgDatabase, type PgDatabase } from "@my-tuums/db/pg";
import { gameSummaryTranslation } from "@my-tuums/db/pg/schema";
import { createPgTestDatabase, type PgTestDatabase } from "@my-tuums/db/pg/testing";
import { ORPCError } from "@orpc/server";
import { getGameBySlug, gameMentionsFor, listGames, setGameFavorite } from "./games.js";
import { translateGameSummaries } from "./game-translations.js";
import { upsertGames, type StagedGameRow } from "./games-sync.js";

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
    firstReleaseYear: 2020,
    firstReleaseDate: null,
    hypeCount: 0,
    genres: [],
    platforms: [],
    popularityRank: null,
    ...overrides,
  };
}

beforeAll(async () => {
  pg = await createPgTestDatabase();
  db = createPgDatabase(pg.pool);
  await upsertGames(
    db,
    [
      row({ igdbId: 1, slug: "clean-me", name: "Clean\u0000Name", summary: "Sum\u0000mary" }),
      row({ igdbId: 2, slug: "translated", name: "Translated", summary: "English source" }),
      row({ igdbId: 3, slug: "world-at-war", name: "World at War", hashtagKey: "worldatwar" }),
    ],
    new Date(),
  );
});
afterAll(async () => {
  await pg.drop();
});

it("cleans NUL from names and summaries on the way in", async () => {
  const game = await getGameBySlug(db, { slug: "clean-me", locale: "en", viewerId: null });
  expect(game?.name).toBe("CleanName");
  expect(game?.summary).toBe("Summary");
});

it("answers NOT_FOUND for a slug carrying a NUL instead of a 500", async () => {
  expect(
    await getGameBySlug(db, { slug: "clean\u0000me", locale: "en", viewerId: null }),
  ).toBeNull();

  await expect(setGameFavorite(db, "clean\u0000me", "some-user", true)).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
});

it("reads a translation only while it matches the English source", async () => {
  await db.insert(gameSummaryTranslation).values({
    gameId: 2,
    locale: "fr",
    sourceSummary: "English source",
    summary: "Source anglaise",
  });

  const translated = await getGameBySlug(db, {
    slug: "translated",
    locale: "fr",
    viewerId: null,
  });
  expect(translated?.summary).toBe("Source anglaise");

  await upsertGames(
    db,
    [row({ igdbId: 2, slug: "translated", name: "Translated", summary: "New source" })],
    new Date(),
  );
  const stale = await getGameBySlug(db, { slug: "translated", locale: "fr", viewerId: null });
  expect(stale?.summary).toBe("New source");
});

it("writes a translation with NUL cleaned and the exact source", async () => {
  await upsertGames(
    db,
    [row({ igdbId: 4, slug: "to-translate", name: "To Translate", summary: "English only" })],
    new Date(),
  );

  const result = await translateGameSummaries({
    db,
    afterGameId: 3,
    translate: (text) => Promise.resolve(`FR ${text}\u0000`),
  });
  expect(result.translated).toBe(1);

  const saved = await db
    .select()
    .from(gameSummaryTranslation)
    .where(eq(gameSummaryTranslation.gameId, 4));
  expect(saved[0]).toMatchObject({
    sourceSummary: "English only",
    summary: "FR English only",
    locale: "fr",
  });
});

it("resolves hashtag mentions and lists by the folded search", async () => {
  expect(await gameMentionsFor(db, ["look #worldatwar and #nothing"])).toEqual({
    worldatwar: "world-at-war",
  });

  const page = await listGames(db, { sort: "name", q: "WORLD", limit: 10 });
  expect(page.items.map((item) => item.slug)).toEqual(["world-at-war"]);
});

it("maps ORPCError and leaves the count right after repeated favourites", async () => {
  const user = "favourite-user";
  await pg.pool.query(
    `insert into "user" (id, name, email, email_verified) values ($1, 'F', 'f@example.test', true)`,
    [user],
  );
  const first = await setGameFavorite(db, "clean-me", user, true);
  const second = await setGameFavorite(db, "clean-me", user, true);
  expect(first.favoriteCount).toBe(1);
  expect(second.favoriteCount).toBe(1);

  const removed = await setGameFavorite(db, "clean-me", user, false);
  const again = await setGameFavorite(db, "clean-me", user, false);
  expect(removed.favoriteCount).toBe(0);
  expect(again.favoriteCount).toBe(0);

  await expect(setGameFavorite(db, "no-such-game", user, true)).rejects.toBeInstanceOf(ORPCError);
});
