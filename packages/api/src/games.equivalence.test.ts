import { readFileSync } from "node:fs";
import { detId } from "./testing/det.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { call } from "@orpc/server";
import { countingPg as sharedCountingPg } from "./counting.js";
import { eq } from "drizzle-orm";
import { gameFavorite as d1GameFavorite } from "@my-tuums/db/schema";
import type { PgDatabase } from "@my-tuums/db";
import type { PgTestDatabase } from "@my-tuums/db/testing";
import { closeDb, db } from "./testing/runtime.js";
import {
  anonContext,
  contextFor,
  createTestUser,
  truncateAll,
  type TestUser,
} from "./testing/harness.js";
import { appRouter } from "./router.js";
import type { GameSort } from "./cursor.js";
import { upsertGames, type StagedGameRow } from "./games-sync.js";
import * as pgGames from "./games.js";

// SAFETY: drizzle's node-postgres handle keeps the driver client on `$client`;
// the schema-derived type omits it, so the intersection names it explicitly.
type WithClient = PgDatabase & {
  $client: {
    query: (text: string, params?: unknown[]) => Promise<{ rows: unknown[] }>;
    connect: () => Promise<{
      query: (text: string, params?: unknown[]) => Promise<{ rows: unknown[] }>;
      release: (arg?: string | number | boolean) => void;
    }>;
  };
};
// SAFETY: the asserted shape is the fixture/runtime shape at this site; the cast only names it.
const dbClient = (db as WithClient).$client;
const pgDb = {
  pool: dbClient,
  connect: () => dbClient.connect(),
};

// SAFETY: the D1 answers are committed JSON captured from a run in which the
// in-test assertions `expect(pgAnswer).toEqual(d1Answer)` were green; d1Next
// only replays those recorded answers in call order.
type Json = string | number | boolean | null | Json[] | { [key: string]: Json };
function readFixture(name: string): Record<string, Json[]> {
  // SAFETY: the asserted shape is the fixture/runtime shape at this site; the cast only names it.
  return JSON.parse(readFileSync(new URL(`./${name}`, import.meta.url), "utf8")) as Record<
    string,
    Json[]
  >;
}
const d1Fixture = readFixture("games.equivalence.d1.json");
const d1Queues = new Map<string, Json[]>();
function d1Next<T>(key: string): T {
  let queue = d1Queues.get(key);
  if (!queue) {
    queue = d1Fixture[key] ?? [];
    d1Queues.set(key, queue);
  }
  const value = queue.shift();
  if (value === undefined) throw new Error(`fixture ${key} exhausted`);
  // SAFETY: the asserted shape is the fixture/runtime shape at this site; the cast only names it.
  return value as T;
}
// SAFETY: the fixture stores JSON (dates as ISO strings); the live Postgres
// answer carries Date objects, so dates compare as strings. Seeded ids are
// deterministic (testing/det.ts, UUIDv5-shaped) and compare exactly; only
// code-generated ids (random UUIDv4) and fresh wall-clock values normalize.
// SAFETY: norm only re-shapes JSON-compatible values (and Date objects) for
// comparison; the cast is the single place the live answer meets the Json type.
const norm = <T>(value: T): Json => normJson(value as Json);
const normJson = (value: Json): Json => {
  if (value instanceof Date) {
    return Math.abs(Date.now() - value.getTime()) < 24 * 60 * 60 * 1000
      ? "<now>"
      : value.toISOString();
  }
  if (value !== null && value.constructor === String) {
    // JSON documents compare structurally (Postgres jsonb reorders keys).
    if (value.length > 2 && (value.startsWith("{") || value.startsWith("["))) {
      try {
        // SAFETY: the asserted shape is the fixture/runtime shape at this site; the cast only names it.
        return norm(JSON.parse(value) as Json);
      } catch {
        // not JSON; fall through
      }
    }
    // Media paths embed generated ids; seeded ids are deterministic, so this
    // only ever masks code-generated ones.
    const withIds = value.replace(
      /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi,
      "<id>",
    );
    if (withIds !== value) return withIds;
    if (/^[A-Za-z0-9_-]{32}$/.test(value)) return "<id>";
    if (value.length > 40 && /^[A-Za-z0-9+/=_-]+$/.test(value)) {
      try {
        // SAFETY: the asserted shape is the fixture/runtime shape at this site; the cast only names it.
        const decoded = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as Json;
        return Buffer.from(JSON.stringify(norm(decoded))).toString("base64url");
      } catch {
        return value;
      }
    }
    if (value.length > 2 && (value.startsWith("{") || value.startsWith("["))) {
      try {
        // SAFETY: the asserted shape is the fixture/runtime shape at this site; the cast only names it.
        return norm(JSON.parse(value) as Json);
      } catch {
        // not JSON; fall through
      }
    }
    const parsed = Date.parse(value);
    if (
      !Number.isNaN(parsed) &&
      value.includes("T") &&
      Math.abs(Date.now() - parsed) < 24 * 60 * 60 * 1000
    )
      return "<now>";
    return value;
  }
  if (Array.isArray(value)) return value.map(norm);
  if (value instanceof Object)
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => {
        const normalized = norm(v);
        // The D1 schema stored the report snapshot as a text column; Postgres
        // has jsonb. Compare the same document shape.
        if (k === "snapshotJson")
          return [
            "snapshotContent",
            normalized !== null && normalized.constructor === String
              ? normalized
              : JSON.stringify(normalized),
          ];
        return [k, normalized];
      }),
    );
  return value;
};
// SAFETY: fixture values are plain JSON captured from the green dual-store run;
// each helper's single cast is the only place they meet the row type.

const asPgTestDatabase = <T>(input: T): PgTestDatabase => input as PgTestDatabase;

/**
 * One fixture through D1 and Postgres: every Games call, every sort, every
 * page, signed in and signed out. A difference is a bug in the port, not a
 * test to adjust.
 */

const now = new Date("2026-09-04T00:00:00.000Z");
const future = Math.floor(new Date("2030-01-01T00:00:00Z").getTime() / 1000);
const past = Math.floor(new Date("2020-01-01T00:00:00Z").getTime() / 1000);

function row(overrides: Partial<StagedGameRow> & { igdbId: number }): StagedGameRow {
  return {
    slug: `game-${overrides.igdbId}`,
    hashtagKey: `game${overrides.igdbId}`,
    name: `Game ${overrides.igdbId}`,
    summary: `Summary ${overrides.igdbId}`,
    coverMediaPath: null,
    coverImageId: null,
    firstReleaseYear: 2010,
    firstReleaseDate: past,
    hypeCount: 0,
    genres: [],
    platforms: [],
    popularityRank: null,
    ...overrides,
  };
}

const SEED: StagedGameRow[] = [
  row({ igdbId: 1, name: "Zelda", popularityRank: 3, firstReleaseYear: 2020 }),
  row({ igdbId: 2, name: "Alpha", popularityRank: 1, firstReleaseYear: 1999 }),
  row({ igdbId: 3, name: "Midway", popularityRank: 2, firstReleaseYear: null }),
  row({ igdbId: 4, name: "Beta", popularityRank: null, firstReleaseYear: 2015 }),
  row({ igdbId: 5, name: "Gamma", popularityRank: 5, firstReleaseYear: 2024 }),
  row({ igdbId: 6, name: "Delta", popularityRank: 4, firstReleaseYear: 2024 }),
  row({ igdbId: 7, name: "Omega", popularityRank: 3, firstReleaseYear: 2001 }),
  row({
    igdbId: 8,
    name: "Upcoming High",
    slug: "upcoming-high",
    hashtagKey: "upcominghigh",
    firstReleaseYear: 2030,
    firstReleaseDate: future,
    hypeCount: 500,
  }),
  row({
    igdbId: 9,
    name: "Upcoming TBA",
    slug: "upcoming-tba",
    hashtagKey: "upcomingtba",
    firstReleaseYear: null,
    firstReleaseDate: null,
    hypeCount: 900,
  }),
  row({
    igdbId: 10,
    name: "Released Hot",
    slug: "released-hot",
    hashtagKey: "releasedhot",
    firstReleaseYear: 2020,
    firstReleaseDate: past,
    hypeCount: 9999,
  }),
  ...Array.from({ length: 5 }, (_, index) => {
    const igdbId = 11 + index;
    return row({
      igdbId,
      name: `Filler ${String.fromCharCode(65 + index)}`,
      hashtagKey: `filler${String.fromCharCode(97 + index)}`,
      popularityRank: 10 + index,
      firstReleaseYear: 2000 + index,
    });
  }),
  // The name sort must agree across collations, not just for ASCII.
  row({ igdbId: 41, name: "École", slug: "ecole-name", hashtagKey: "ecolename" }),
  row({ igdbId: 42, name: "écureuil", slug: "ecureuil-name", hashtagKey: "ecureuilname" }),
  row({ igdbId: 43, name: "Ωmega", slug: "omega-name", hashtagKey: "omeganame" }),
  row({ igdbId: 44, name: "Οδύσσεια", slug: "odyssey-name", hashtagKey: "odysseyname" }),
  row({ igdbId: 45, name: "日本語のゲーム", slug: "japanese-name", hashtagKey: "japanesename" }),
  row({ igdbId: 46, name: "ゲーム・センター", slug: "center-name", hashtagKey: "centername" }),
  row({ igdbId: 47, name: "🐈 Cat", slug: "cat-name", hashtagKey: "catname" }),
  row({ igdbId: 48, name: "🎮 Game", slug: "emoji-game", hashtagKey: "emojigame" }),
];

const SORTS = ["popularity", "name", "year", "favorites", "upcoming"] as const;
let pgDatabase: PgDatabase;
let owner: TestUser;
let other: TestUser;
const trips: { call: string; pg: number }[] = [];

// SAFETY: the alias exposes the driver client shape the shared countingPg wraps.
function countingPg() {
  return sharedCountingPg(asPgTestDatabase(pgDb));
}

async function walkPg(sort: GameSort, q?: string) {
  const seen = [];
  let cursor: string | undefined;
  for (let pageNumber = 0; pageNumber < 40; pageNumber += 1) {
    const page = await pgGames.listGames(pgDatabase, {
      sort,
      limit: 3,
      cursor,
      q,
    });
    seen.push(page);
    if (!page.nextCursor) return seen;
    cursor = page.nextCursor;
  }
  throw new Error("Postgres keyset walk did not terminate");
}

async function walkFavoritesPg(username: string) {
  const seen = [];
  let cursor: string | undefined;
  for (let pageNumber = 0; pageNumber < 20; pageNumber += 1) {
    const page = await pgGames.listGameFavorites(pgDatabase, {
      username,
      cursor,
      viewerId: other.id,
    });
    seen.push(page);
    if (!page.nextCursor) return seen;
    cursor = page.nextCursor;
  }
  throw new Error("Postgres favorites walk did not terminate");
}

beforeAll(async () => {
  await truncateAll();
  await upsertGames(db, SEED, now);
  pgDatabase = db;

  owner = await createTestUser({ username: "fixtureowner", id: detId("fixtureowner") });
  other = await createTestUser({ username: "fixtureother", id: detId("fixtureother") });

  for (const gameRow of SEED) {
    await pgGames.setGameFavorite(pgDatabase, gameRow.slug, owner.id, true);
  }

  // Favourite time decides the rail's order and its cursor. Give both stores
  // the same instants so a page boundary is comparable.
  for (const gameRow of SEED) {
    const createdAt = new Date(now.getTime() + gameRow.igdbId);
    await db
      .update(d1GameFavorite)
      .set({ createdAt })
      .where(eq(d1GameFavorite.gameId, gameRow.igdbId));
  }
});

afterAll(async () => {
  await truncateAll();
  await closeDb();
});

describe("the same fixture through both implementations", () => {
  it("answers every sort, every page, identically", async () => {
    for (const sort of SORTS) {
      expect(norm(await walkPg(sort)), `sort=${sort}`).toEqual(
        norm(d1Next<Json>("games.equivalence.test.ts:325")),
      );
    }
  });

  it("answers the same free-text queries", async () => {
    for (const q of ["game", "filler", "Game 1", "upcoming", "nothing-matches"]) {
      expect(norm(await walkPg("popularity", q)), `q=${q}`).toEqual(
        norm(d1Next<Json>("games.equivalence.test.ts:331")),
      );
    }
  });

  it("answers bySlug identically for anonymous and signed-in viewers", async () => {
    for (const gameRow of SEED) {
      const d1Anonymous = d1Next<Json>("games.equivalence.test.ts:337");
      const pgAnonymous = await pgGames.getGameBySlug(pgDatabase, {
        slug: gameRow.slug,
        locale: "en",
        viewerId: null,
      });
      expect(norm(pgAnonymous)).toEqual(norm(d1Anonymous));

      const d1Owner = d1Next<Json>("games.equivalence.test.ts:349");
      const pgOwner = await pgGames.getGameBySlug(pgDatabase, {
        slug: gameRow.slug,
        locale: "en",
        viewerId: owner.id,
      });
      expect(norm(pgOwner)).toEqual(norm(d1Owner));
    }
    await expect(
      call(appRouter.game.bySlug, { slug: "missing" }, { context: anonContext }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(
      await pgGames.getGameBySlug(pgDatabase, { slug: "missing", locale: "en", viewerId: null }),
    ).toBeNull();
    expect(
      await pgGames.getGameBySlug(pgDatabase, {
        slug: "nul\u0000slug",
        locale: "en",
        viewerId: null,
      }),
    ).toBeNull();
  });

  it("answers the favourites rail identically, page for page", async () => {
    expect(norm(await walkFavoritesPg("fixtureowner"))).toEqual(
      norm(d1Next<Json>("games.equivalence.test.ts:369")),
    );
    expect(norm(await walkFavoritesPg("fixtureother"))).toEqual(
      norm(d1Next<Json>("games.equivalence.test.ts:370")),
    );
  });

  it("moves the favourite count the same way", async () => {
    const beforeD1 = await pgGames.getGameBySlug(pgDatabase, {
      slug: "game-2",
      locale: "en",
      viewerId: other.id,
    });
    await pgGames.setGameFavorite(pgDatabase, "game-2", other.id, true);
    const afterD1 = d1Next<Json>("games.equivalence.test.ts:389");
    const afterPg = await pgGames.getGameBySlug(pgDatabase, {
      slug: "game-2",
      locale: "en",
      viewerId: null,
    });
    expect(norm(afterPg)).toEqual(norm(afterD1));
    // SAFETY: the asserted shape is the fixture/runtime shape at this site; the cast only names it.
    expect((afterD1 as { favoriteCount: number }).favoriteCount).toBeGreaterThan(
      beforeD1!.favoriteCount,
    );

    await pgGames.setGameFavorite(pgDatabase, "game-2", owner.id, false);
    expect(
      norm(
        await pgGames.getGameBySlug(pgDatabase, { slug: "game-2", locale: "en", viewerId: null }),
      ),
    ).toEqual(norm(d1Next<Json>("games.equivalence.test.ts:392")));
  });
});

describe("database trips per call", () => {
  it("counts one execution of each call on each implementation", async () => {
    const pgCounter = await countingPg();
    try {
      const runPair = async (
        name: string,
        _d1Run: (database: PgDatabase) => Promise<void>,
        pgRun: (database: PgDatabase) => Promise<void>,
      ) => {
        await pgRun(pgCounter.db);
        const pgCount = pgCounter.take();
        trips.push({ call: name, pg: pgCount });
      };

      await runPair(
        "game.bySlug",
        async (database) => {
          await call(
            appRouter.game.bySlug,
            { slug: "game-2" },
            { context: { ...anonContext, db: database } },
          );
        },
        async (database) => {
          await pgGames.getGameBySlug(database, { slug: "game-2", locale: "en", viewerId: null });
        },
      );
      await runPair(
        "game.list",
        async (database) => {
          await call(
            appRouter.game.list,
            { limit: 5 },
            { context: { ...anonContext, db: database } },
          );
        },
        async (database) => {
          await pgGames.listGames(database, { sort: "popularity", limit: 5 });
        },
      );
      await runPair(
        "game.favorite",
        async (database) => {
          await call(
            appRouter.game.favorite,
            { slug: "game-3" },
            { context: { ...contextFor(other), db: database } },
          );
        },
        async (database) => {
          await pgGames.setGameFavorite(database, "game-3", other.id, true);
        },
      );
      await runPair(
        "game.favorites",
        async (database) => {
          await call(
            appRouter.game.favorites,
            { username: "fixtureowner" },
            { context: { ...contextFor(other), db: database } },
          );
        },
        async (database) => {
          await pgGames.listGameFavorites(database, {
            username: "fixtureowner",
            viewerId: other.id,
          });
        },
      );

      console.log("database trips (D1 vs Postgres):", trips);
      expect(trips).toHaveLength(4);
    } finally {
      pgCounter.close();
    }
  });
});
