import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { countingPg } from "./counting.js";
import { createPgDatabase, type PgDatabase } from "@my-tuums/db/pg";
import { gameSummaryTranslation } from "@my-tuums/db/pg/schema";
import { createPgTestDatabase, type PgTestDatabase } from "@my-tuums/db/pg/testing";
import { ORPCError } from "@orpc/server";
import {
  extractHashtagKeys,
  getGameBySlug,
  gameMentionsFor,
  listGames,
  setGameFavorite,
} from "./games.js";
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
beforeEach(async () => {
  await pg.pool.query("delete from game_favorite");
  await pg.pool.query("update game set favorite_count = 0");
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

it("uses two trips per favourite and reports one after a double click", async () => {
  await pg.pool.query(
    `insert into "user" (id, name, email, email_verified) values ('trip-user', 'T', 'trip@example.test', true)`,
  );
  const first = await countingPg(pg);
  const second = await countingPg(pg);
  try {
    await setGameFavorite(first.db, "clean-me", "trip-user", true);
    expect(first.take()).toBe(2);

    const results = await Promise.all([
      setGameFavorite(first.db, "clean-me", "trip-user", true),
      setGameFavorite(second.db, "clean-me", "trip-user", true),
    ]);
    expect(results.map((result) => result.favoriteCount)).toEqual([1, 1]);
    expect(first.take()).toBe(2);
    expect(second.take()).toBe(2);

    const count = await pg.pool.query<{ favorite_count: number }>(
      "select favorite_count from game where slug = 'clean-me'",
    );
    expect(count.rows[0].favorite_count).toBe(1);
  } finally {
    first.close();
    second.close();
  }
});

it("rolls back the favourite edge when the count trigger fails", async () => {
  await pg.pool.query(
    `insert into "user" (id, name, email, email_verified) values ('rollback-user', 'R', 'r@example.test', true)`,
  );
  for (const favorited of [false, true]) {
    await pg.pool
      .query(`create function reject_game_count_test() returns trigger language plpgsql as $$
      begin raise exception 'injected favourite count failure'; end $$`);
    await pg.pool.query(
      "create trigger reject_game_count_test before update of favorite_count on game for each row execute function reject_game_count_test()",
    );
    try {
      await expect(setGameFavorite(db, "clean-me", "rollback-user", !favorited)).rejects.toThrow();
    } finally {
      await pg.pool.query("drop trigger reject_game_count_test on game");
      await pg.pool.query("drop function reject_game_count_test()");
    }
    const edges = await pg.pool.query(
      "select 1 from game_favorite where user_id = 'rollback-user'",
    );
    expect(edges.rowCount).toBe(favorited ? 1 : 0);
    if (!favorited) await setGameFavorite(db, "clean-me", "rollback-user", true);
  }
  await setGameFavorite(db, "clean-me", "rollback-user", false);
});

it("counts concurrent retries once and drops only the deleted account's edge", async () => {
  await pg.pool.query(
    `insert into "user" (id, name, email, email_verified) values
      ('retry-owner', 'O', 'owner@example.test', true),
      ('retry-other', 'X', 'other@example.test', true)`,
  );
  const results = await Promise.all(
    Array.from({ length: 6 }, () => setGameFavorite(db, "clean-me", "retry-owner", true)),
  );
  expect(results.every((result) => result.favoriteCount === 1)).toBe(true);
  await setGameFavorite(db, "clean-me", "retry-other", true);
  await pg.pool.query(`delete from "user" where id = 'retry-owner'`);

  const count = await pg.pool.query<{ favorite_count: number }>(
    "select favorite_count from game where slug = 'clean-me'",
  );
  expect(count.rows[0].favorite_count).toBe(1);
  const edges = await pg.pool.query<{ user_id: string }>(
    "select user_id from game_favorite where game_id = (select igdb_id from game where slug = 'clean-me')",
  );
  expect(edges.rows).toEqual([{ user_id: "retry-other" }]);
});

it("returns exactly the game page projection and NOT_FOUND for an unknown slug", async () => {
  const result = await getGameBySlug(db, { slug: "clean-me", locale: "en", viewerId: null });
  expect(Object.keys(result ?? {}).sort()).toEqual(
    [
      "coverMediaPath",
      "favoriteCount",
      "firstReleaseDate",
      "firstReleaseYear",
      "genres",
      "hypeCount",
      "name",
      "platforms",
      "slug",
      "summary",
      "viewerHasFavoritedGame",
    ].sort(),
  );
  expect(
    await getGameBySlug(db, { slug: "no-such-game", locale: "en", viewerId: null }),
  ).toBeNull();
});

it("answers the favourite read model per viewer with a public count", async () => {
  await pg.pool.query(
    `insert into "user" (id, name, email, email_verified) values
      ('reader-one', '1', 'one@example.test', true),
      ('reader-two', '2', 'two@example.test', true)`,
  );
  await setGameFavorite(db, "clean-me", "reader-one", true);

  const asOne = await getGameBySlug(db, {
    slug: "clean-me",
    locale: "en",
    viewerId: "reader-one",
  });
  const asTwo = await getGameBySlug(db, {
    slug: "clean-me",
    locale: "en",
    viewerId: "reader-two",
  });
  const anonymous = await getGameBySlug(db, { slug: "clean-me", locale: "en", viewerId: null });

  expect(asOne?.viewerHasFavoritedGame).toBe(true);
  expect(asTwo?.viewerHasFavoritedGame).toBe(false);
  expect(anonymous?.viewerHasFavoritedGame).toBe(false);
  expect(asOne?.favoriteCount).toBe(1);
  expect(anonymous?.favoriteCount).toBe(1);
  await setGameFavorite(db, "clean-me", "reader-one", false);
});

it("refuses a cursor minted under a different sort and serves anonymous lists", async () => {
  const first = await listGames(db, { sort: "popularity", limit: 1 });
  expect(first.nextCursor).toBeTruthy();
  await expect(
    listGames(db, { sort: "name", limit: 1, cursor: first.nextCursor ?? undefined }),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });

  const anonymous = await listGames(db, { sort: "popularity", limit: 2 });
  expect(anonymous.items).toHaveLength(2);
});

it("finds a game by its hashtag key as well as its name", async () => {
  await upsertGames(
    db,
    [
      row({
        igdbId: 50,
        slug: "unrelated",
        name: "Unrelated Title",
        hashtagKey: "worldofwarcraft",
      }),
    ],
    new Date(),
  );
  const byKey = await listGames(db, { sort: "name", q: "worldofwarcraft", limit: 10 });
  expect(byKey.items.map((item) => item.slug)).toEqual(["unrelated"]);
});

it("collects the client's canonical hashtag tokens", () => {
  expect(extractHashtagKeys(["#Zelda and #ZELDA and #world_of_warcraft", null, "#ok"])).toEqual([
    "zelda",
    "world_of_warcraft",
    "ok",
  ]);
});

it("resolves the full 200-key budget and only the keys the catalog answers", async () => {
  const games = Array.from({ length: 201 }, (_, index) => {
    const igdbId = 100 + index;
    return row({
      igdbId,
      slug: `bulk-${igdbId}`,
      hashtagKey: `bulk${igdbId}`,
      name: `Bulk ${igdbId}`,
    });
  });
  await upsertGames(db, games, new Date());

  const resolved = await gameMentionsFor(
    db,
    games.map((game) => `#${game.hashtagKey}`),
  );
  expect(Object.keys(resolved)).toHaveLength(200);
  expect(resolved.bulk100).toBe("bulk-100");
  expect(resolved.bulk300).toBeUndefined();
});
