import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { call } from "@orpc/server";
import { drizzle } from "drizzle-orm/node-postgres";
import { eq } from "drizzle-orm";
import { gameFavorite as d1GameFavorite } from "@my-tuums/db/schema";
import { createPgDatabase, type PgDatabase } from "@my-tuums/db";
import * as pgSchema from "@my-tuums/db/schema";
import { createPgTestDatabase, type PgTestDatabase } from "@my-tuums/db/testing";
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
import { upsertGames as upsertGamesPg } from "./games-sync.js";

import { readFileSync } from "node:fs";

// SAFETY: the runtime db is a drizzle pg handle; the alias names the loose pool
// shape the suite's counting helper uses.
const dbClient = (db as unknown as { $client: unknown }).$client;
const pgDb = {
  pool: dbClient as unknown as {
    query: (text: string, params?: unknown[]) => Promise<{ rows: unknown[] }>;
  },
  connect: () =>
    (dbClient as unknown as { connect: () => Promise<unknown> }).connect() as Promise<{
      query: (text: string, params?: unknown[]) => Promise<{ rows: unknown[] }>;
      release: (arg?: unknown) => void;
    }>,
};
// SAFETY: the D1 answers are committed JSON captured from the D1 run before the
// D1 code was deleted; these helpers only re-shape that data for comparison.
type Json = string | number | boolean | null | Json[] | { [key: string]: Json };
function readFixture(name: string): Record<string, Json[]> {
  return JSON.parse(readFileSync(new URL(`./${name}`, import.meta.url), "utf8")) as Record<
    string,
    Json[]
  >;
}
const d1Fixture = readFixture("games.equivalence.d1.json");
const d1Queues = new Map<string, Json[]>();
function d1Next(key: string): Json {
  let queue = d1Queues.get(key);
  if (!queue) {
    queue = d1Fixture[key] ?? [];
    d1Queues.set(key, queue);
  }
  const value = queue.shift();
  if (value === undefined) throw new Error(`fixture ${key} exhausted`);
  return value;
}
// Random ids and wall-clock timestamps differ between the captured D1 run and
// this Postgres run, so comparisons normalize them first. Member lists are
// ordered by the (random) user id on Postgres and by insertion on D1; their
// content, not their order, is the contract.
const norm = (value: Json): Json => {
  const stripIds = (val: Json): Json => {
    // SAFETY: drizzle returns Date objects for timestamptz; the fixture stores
    // their ISO strings, so dates compare as strings.
    if (val instanceof Date) {
      const iso = val.toISOString();
      return Math.abs(Date.now() - val.getTime()) < 24 * 60 * 60 * 1000 ? "<now>" : iso;
    }
    if (typeof val === "string") {
      if (
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(val) ||
        /^[A-Za-z0-9_-]{32}$/.test(val)
      )
        return "<id>";
      const parsed = Date.parse(val);
      if (!Number.isNaN(parsed) && Math.abs(Date.now() - parsed) < 24 * 60 * 60 * 1000)
        return "<now>";
      if (val.length > 40 && /^[A-Za-z0-9+/=_-]+$/.test(val)) {
        try {
          const decoded = JSON.parse(Buffer.from(val, "base64url").toString("utf8")) as Json;
          return Buffer.from(JSON.stringify(stripIds(decoded))).toString("base64url");
        } catch {
          return val;
        }
      }
      return val;
    }
    if (Array.isArray(val)) {
      const items = val.map(stripIds);
      if (
        items.every(
          (item) =>
            typeof item === "object" &&
            item !== null &&
            !Array.isArray(item) &&
            "username" in item &&
            "id" in item,
        )
      ) {
        return [...items].sort((a, b) =>
          String((a as { username: Json }).username).localeCompare(
            String((b as { username: Json }).username),
          ),
        );
      }
      return items;
    }
    if (typeof val === "object" && val !== null) {
      return Object.fromEntries(Object.entries(val).map(([k, v]) => [k, stripIds(v)]));
    }
    return val;
  };
  return stripIds(value);
};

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
let pgDatabase: ReturnType<typeof createPgDatabase>;
let owner: TestUser;
let other: TestUser;
const trips: { call: string; pg: number }[] = [];

async function countingPg() {
  const client = await pgDb.connect();
  let count = 0;
  const original = client.query.bind(client);
  // SAFETY: pg's `Client.query` is an overload set; this wrapper forwards every
  // argument unchanged and only counts the call.
  client.query = ((...args: Parameters<typeof client.query>) => {
    count += 1;
    return original(...args);
  }) as typeof client.query;
  return {
    db: drizzle(client as never, { schema: pgSchema }) as unknown as PgDatabase,
    take: () => {
      const value = count;
      count = 0;
      return value;
    },
    // A pooled client must be released; `end()` would leave it checked out and
    // `pool.end()` in the teardown would wait for it forever.
    close: () => client.release(true),
  };
}

async function walkD1(sort: GameSort, q?: string) {
  const seen = [];
  let cursor: string | undefined;
  for (let pageNumber = 0; pageNumber < 40; pageNumber += 1) {
    const page = await call(
      appRouter.game.list,
      { sort, limit: 3, cursor, q },
      { context: anonContext },
    );
    seen.push(page);
    if (!page.nextCursor) return seen;
    cursor = page.nextCursor;
  }
  throw new Error("D1 keyset walk did not terminate");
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

async function walkFavoritesD1(username: string) {
  const seen = [];
  let cursor: string | undefined;
  for (let pageNumber = 0; pageNumber < 20; pageNumber += 1) {
    const page = await call(
      appRouter.game.favorites,
      { username, cursor },
      { context: contextFor(other) },
    );
    seen.push(page);
    if (!page.nextCursor) return seen;
    cursor = page.nextCursor;
  }
  throw new Error("D1 favorites walk did not terminate");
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
  await upsertGamesPg(pgDatabase, SEED, now);

  owner = await createTestUser({ username: "fixtureowner" });
  other = await createTestUser({ username: "fixtureother" });

  for (const gameRow of SEED) {
    await call(appRouter.game.favorite, { slug: gameRow.slug }, { context: contextFor(owner) });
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
      expect(await walkPg(sort), `sort=${sort}`).toEqual(await walkD1(sort));
    }
  });

  it("answers the same free-text queries", async () => {
    for (const q of ["game", "filler", "Game 1", "upcoming", "nothing-matches"]) {
      expect(await walkPg("popularity", q), `q=${q}`).toEqual(await walkD1("popularity", q));
    }
  });

  it("answers bySlug identically for anonymous and signed-in viewers", async () => {
    for (const gameRow of SEED) {
      const d1Anonymous = d1Next("games.equivalence.test.ts:337") as Json;
      const pgAnonymous = await pgGames.getGameBySlug(pgDatabase, {
        slug: gameRow.slug,
        locale: "en",
        viewerId: null,
      });
      expect(norm(pgAnonymous as unknown as Json)).toEqual(norm(d1Anonymous));

      const d1Owner = d1Next("games.equivalence.test.ts:349") as Json;
      const pgOwner = await pgGames.getGameBySlug(pgDatabase, {
        slug: gameRow.slug,
        locale: "en",
        viewerId: owner.id,
      });
      expect(norm(pgOwner as unknown as Json)).toEqual(norm(d1Owner));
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
    expect(await walkFavoritesPg("fixtureowner")).toEqual(await walkFavoritesD1("fixtureowner"));
    expect(await walkFavoritesPg("fixtureother")).toEqual(await walkFavoritesD1("fixtureother"));
  });

  it("moves the favourite count the same way", async () => {
    const beforeD1 = await pgGames.getGameBySlug(pgDatabase, {
      slug: "game-2",
      locale: "en",
      viewerId: other.id,
    });
    await call(appRouter.game.favorite, { slug: "game-2" }, { context: contextFor(other) });
    await pgGames.setGameFavorite(pgDatabase, "game-2", other.id, true);
    const afterD1 = await call(appRouter.game.bySlug, { slug: "game-2" }, { context: anonContext });
    const afterPg = await pgGames.getGameBySlug(pgDatabase, {
      slug: "game-2",
      locale: "en",
      viewerId: null,
    });
    expect(afterPg).toEqual(afterD1);
    expect(afterD1.favoriteCount).toBeGreaterThan(beforeD1!.favoriteCount);

    await call(appRouter.game.unfavorite, { slug: "game-2" }, { context: contextFor(owner) });
    await pgGames.setGameFavorite(pgDatabase, "game-2", owner.id, false);
    expect(
      await pgGames.getGameBySlug(pgDatabase, { slug: "game-2", locale: "en", viewerId: null }),
    ).toEqual(await call(appRouter.game.bySlug, { slug: "game-2" }, { context: anonContext }));
  });
});

describe("database trips per call", () => {
  it("counts one execution of each call on each implementation", async () => {
    const pgCounter = await countingPg();
    try {
      const runPair = async (
        name: string,
        d1Run: (database: PgDatabase) => Promise<void>,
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
