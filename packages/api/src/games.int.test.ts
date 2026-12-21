import { closeDb, db } from "./testing/runtime.js";

import { eq } from "drizzle-orm";
import { createPgDatabase } from "@my-tuums/db";
import { gameSummaryTranslation } from "@my-tuums/db/schema";
import { createPgTestDatabase, type PgTestDatabase } from "@my-tuums/db/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { countingPg } from "./testing/counting.js";
import { translateGameSummaries } from "./game-translations.js";
import { upsertGames, type StagedGameRow } from "./games-sync.js";
import { getGameBySlug, listGames, setGameFavorite } from "./games.js";
import { createTestUser, truncateAll } from "./testing/harness.js";

/**
 * The public game directory's reads (issue #314, stage 2), against the real
 * `_test` database. One invariant per test: the anonymous surface works, the
 * page projection is exactly what the page renders (no more — the pin
 * users.int.test.ts made standard), the three sorts each walk their own
 * total order exactly once (the hand-rolled keyset walker's substitute for
 * the shared skeleton's enforcement), and the favorite read model answers
 * per viewer while its count stays public.
 */

const now = new Date("2026-09-04T00:00:00.000Z");

/**
 * Seven games whose rank, name and year orders all differ, with one null
 * rank and one null year — every sort has its own order, a tie inside it,
 * and a null key to place at the deterministic end.
 */
function seedRow(overrides: Partial<StagedGameRow> & { igdbId: number }): StagedGameRow {
  return {
    slug: `game-${overrides.igdbId}`,
    hashtagKey: `game${overrides.igdbId}`,
    name: `Game ${overrides.igdbId}`,
    summary: null,
    coverMediaPath: null,
    coverImageId: null,
    firstReleaseYear: 2010,
    firstReleaseDate: null,
    hypeCount: 0,
    genres: [],
    platforms: [],
    popularityRank: null,
    ...overrides,
  };
}

const SEED: StagedGameRow[] = [
  seedRow({ igdbId: 1, name: "Zelda", popularityRank: 3, firstReleaseYear: 2020 }),
  seedRow({ igdbId: 2, name: "Alpha", popularityRank: 1, firstReleaseYear: 1999 }),
  seedRow({ igdbId: 3, name: "Midway", popularityRank: 2, firstReleaseYear: null }),
  seedRow({ igdbId: 4, name: "Beta", popularityRank: null, firstReleaseYear: 2015 }),
  seedRow({ igdbId: 5, name: "Gamma", popularityRank: 5, firstReleaseYear: 2024 }),
  seedRow({ igdbId: 6, name: "Delta", popularityRank: 4, firstReleaseYear: 2024 }),
  seedRow({ igdbId: 7, name: "Omega", popularityRank: 3, firstReleaseYear: 2001 }),
];

beforeAll(async () => {
  await truncateAll();
  await upsertGames(db, SEED, now);
});

afterAll(async () => {
  await truncateAll();
  await closeDb();
});

/** Walks a sort's whole list two rows at a time, returning the seen order. */
async function walkAll(
  sort: "popularity" | "name" | "year" | "favorites" | "upcoming",
): Promise<number[]> {
  const seen: number[] = [];
  let cursor: string | undefined;
  let pages = 0;
  do {
    const page = await listGames(db, { sort, limit: 2, cursor });
    seen.push(...page.items.map((item) => item.igdbId));
    cursor = page.nextCursor ?? undefined;
    pages += 1;
    if (pages > 10) throw new Error("keyset walk did not terminate");
  } while (cursor);
  return seen;
}

describe("the game page read", () => {
  it("returns exactly the game page's projection — widening it must fail here first", async () => {
    const result = await getGameBySlug(db, { slug: "game-2", locale: "en", viewerId: null });
    if (!result) throw new Error("seeded game missing");

    expect(Object.keys(result).sort()).toEqual(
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
    expect(result).toMatchObject({ slug: "game-2", name: "Alpha", firstReleaseYear: 1999 });
  });

  it("answers null for an unknown slug — anonymous caller, no session demanded", async () => {
    expect(
      await getGameBySlug(db, { slug: "no-such-game", locale: "en", viewerId: null }),
    ).toBeNull();
  });

  it("answers the favorite read model per viewer, with a public count", async () => {
    const [favoriter, other] = await Promise.all([createTestUser(), createTestUser()]);
    // Write through the service: the count is denormalized on the row, so
    // a direct insert would not move it.
    await setGameFavorite(db, "game-2", favoriter.id, true);

    const asFavoriter = await getGameBySlug(db, {
      slug: "game-2",
      locale: "en",
      viewerId: favoriter.id,
    });
    const asOther = await getGameBySlug(db, { slug: "game-2", locale: "en", viewerId: other.id });
    const asAnonymous = await getGameBySlug(db, {
      slug: "game-2",
      locale: "en",
      viewerId: null,
    });
    if (!asFavoriter || !asOther || !asAnonymous) throw new Error("seeded game missing");

    expect(asFavoriter.viewerHasFavoritedGame).toBe(true);
    expect(asOther.viewerHasFavoritedGame).toBe(false);
    expect(asAnonymous.viewerHasFavoritedGame).toBe(false);
    // The showcase divergence (Q26): unlike bookmarks, the count is public —
    // the same number for every viewer, whatever their own favorite state.
    expect(asFavoriter.favoriteCount).toBe(1);
    expect(asAnonymous.favoriteCount).toBe(1);
  });
});

describe("the game list", () => {
  it("walks each sort's own total order exactly once — ties by id, nulls at the end", async () => {
    // (rank, id) ASC, unranked last: Alpha(1), Midway(2), Zelda(3, id 1),
    // Omega(3, id 7), Delta(4), Gamma(5), Beta(null).
    expect(await walkAll("popularity")).toEqual([2, 3, 1, 7, 6, 5, 4]);

    // (name, id) ASC — a completely different order than popularity's.
    expect(await walkAll("name")).toEqual([2, 4, 6, 5, 3, 7, 1]);

    // (coalesce(year, 0), id) DESC, unknown-year last: the 2024 tie breaks
    // id-desc (Delta 6 ahead of Gamma 5), and Midway's unknown year lands
    // after every dated game.
    expect(await walkAll("year")).toEqual([6, 5, 1, 4, 7, 2, 3]);
  });

  it("lists unreleased games only, most-wanted first — released games never surface no matter their hypes", async () => {
    const future = Math.floor(new Date("2028-01-01T00:00:00Z").getTime() / 1000);
    const past = Math.floor(new Date("2020-01-01T00:00:00Z").getTime() / 1000);
    await upsertGames(
      db,
      [
        {
          igdbId: 11,
          slug: "upcoming-high",
          hashtagKey: "upcominghigh",
          name: "Upcoming High",
          summary: null,
          coverMediaPath: null,
          coverImageId: null,
          firstReleaseYear: 2028,
          firstReleaseDate: future,
          hypeCount: 500,
          genres: [],
          platforms: [],
          popularityRank: null,
        },
        {
          igdbId: 12,
          slug: "upcoming-tba",
          hashtagKey: "upcomingtba",
          name: "Upcoming TBA",
          summary: null,
          coverMediaPath: null,
          coverImageId: null,
          firstReleaseYear: null,
          firstReleaseDate: null,
          hypeCount: 900,
          genres: [],
          platforms: [],
          popularityRank: null,
        },
        {
          igdbId: 13,
          slug: "released-hot",
          hashtagKey: "releasedhot",
          name: "Released Hot",
          summary: null,
          coverMediaPath: null,
          coverImageId: null,
          firstReleaseYear: 2020,
          firstReleaseDate: past,
          hypeCount: 9999,
          genres: [],
          platforms: [],
          popularityRank: null,
        },
      ],
      now,
    );

    const page = await listGames(db, { sort: "upcoming", limit: 50 });
    const slugs = page.items.map((item) => item.slug);
    // TBA (900 hypes) leads dated-future (500); the released row's 9999
    // hypes buy it nothing — unreleased-only means unreleased-only.
    expect(slugs.slice(0, 2)).toEqual(["upcoming-tba", "upcoming-high"]);
    expect(slugs).not.toContain("released-hot");
    // Keyset walk terminates over the filtered set.
    expect(await walkAll("upcoming")).toEqual(page.items.map((item) => item.igdbId));
  });

  it("refuses a cursor minted under a different sort as malformed", async () => {
    const firstPage = await listGames(db, { sort: "popularity", limit: 2 });
    expect(firstPage.nextCursor).toBeTruthy();

    await expect(
      listGames(db, {
        sort: "name",
        limit: 2,
        cursor: firstPage.nextCursor ?? undefined,
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("serves an anonymous caller — the public directory's whole point", async () => {
    const page = await listGames(db, { sort: "popularity", limit: 3 });
    expect(page.items).toHaveLength(3);
    expect(page.nextCursor).toBeTruthy();
  });

  it("narrows to a query by name or hashtag key — the page's search bar and /search's Games section", async () => {
    // Seeded here (not in SEED) so the walk tests above keep one catalog.
    await upsertGames(
      db,
      [
        {
          igdbId: 21,
          slug: "world-at-war",
          hashtagKey: "worldatwar",
          name: "World at War",
          rank: 2,
        },
        {
          igdbId: 22,
          slug: "unrelated",
          hashtagKey: "worldofwarcraft",
          name: "Unrelated Title",
          rank: 1,
        },
        { igdbId: 23, slug: "hades", hashtagKey: "hades", name: "Hades", rank: 3 },
      ].map(({ igdbId, slug, hashtagKey, name, rank }) => ({
        igdbId,
        slug,
        hashtagKey,
        name,
        summary: null,
        coverMediaPath: null,
        coverImageId: null,
        firstReleaseYear: 2020,
        firstReleaseDate: null,
        hypeCount: 0,
        genres: [],
        platforms: [],
        popularityRank: rank,
      })),
      now,
    );

    const byName = await listGames(db, { sort: "popularity", q: "world", limit: 20 });
    expect(byName.items.map((item) => item.slug)).toEqual(["unrelated", "world-at-war"]);

    // The hashtag-key half: `worldofwarcraft` finds the game whose NAME does
    // not match at all.
    const byKey = await listGames(db, {
      sort: "popularity",
      q: "worldofwarcraft",
      limit: 20,
    });
    expect(byKey.items.map((item) => item.slug)).toEqual(["unrelated"]);

    // The query is folded: case does not matter.
    const folded = await listGames(db, { sort: "popularity", q: "WORLD", limit: 20 });
    expect(folded.items.map((item) => item.slug)).toEqual(["unrelated", "world-at-war"]);

    // A query over a different sort keeps that sort's order.
    const sorted = await listGames(db, { sort: "name", q: "world", limit: 20 });
    expect(sorted.items.map((item) => item.slug)).toEqual(["unrelated", "world-at-war"]);
  });
});

describe("text hygiene on the way in and out", () => {
  it("cleans NUL from names and summaries on the way in", async () => {
    await upsertGames(
      db,
      [
        seedRow({
          igdbId: 61,
          slug: "clean-me",
          name: "Clean\u0000Name",
          summary: "Sum\u0000mary",
        }),
      ],
      now,
    );

    const cleaned = await getGameBySlug(db, { slug: "clean-me", locale: "en", viewerId: null });
    expect(cleaned?.name).toBe("CleanName");
    expect(cleaned?.summary).toBe("Summary");
  });

  it("answers NOT_FOUND for a slug carrying a NUL instead of a 500", async () => {
    expect(
      await getGameBySlug(db, { slug: "clean\u0000me", locale: "en", viewerId: null }),
    ).toBeNull();

    await expect(setGameFavorite(db, "clean\u0000me", "some-user", true)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });

  it("writes a translation with NUL cleaned and the exact source", async () => {
    await upsertGames(
      db,
      [
        seedRow({
          igdbId: 62,
          slug: "to-translate",
          name: "To Translate",
          summary: "English only",
        }),
      ],
      now,
    );

    // Everything up to the previous test's game (id 61) is already behind the cursor.
    const result = await translateGameSummaries({
      db,
      afterGameId: 61,
      translate: (text) => Promise.resolve(`FR ${text}\u0000`),
    });
    expect(result.translated).toBe(1);

    const saved = await db
      .select()
      .from(gameSummaryTranslation)
      .where(eq(gameSummaryTranslation.gameId, 62));
    expect(saved[0]).toMatchObject({
      sourceSummary: "English only",
      summary: "FR English only",
      locale: "fr",
    });
  });
});

describe("favourite round trips", () => {
  let pg: PgTestDatabase;

  beforeAll(async () => {
    // Its own database: the counter wraps a dedicated connection.
    pg = await createPgTestDatabase();
    await upsertGames(
      createPgDatabase(pg.pool),
      [seedRow({ igdbId: 1, slug: "clean-me", name: "Clean Me" })],
      now,
    );
  });
  afterAll(async () => {
    await pg.drop();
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
});
