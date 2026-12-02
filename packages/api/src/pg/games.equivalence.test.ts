import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { call } from "@orpc/server";
import { drizzle } from "drizzle-orm/node-postgres";
import { eq } from "drizzle-orm";
import { createDatabase, type Database } from "@my-tuums/db";
import { gameFavorite as d1GameFavorite } from "@my-tuums/db/schema";
import { createPgDatabase, type PgDatabase } from "@my-tuums/db/pg";
import * as pgSchema from "@my-tuums/db/pg/schema";
import { createPgTestDatabase, type PgTestDatabase } from "@my-tuums/db/pg/testing";
import { closeDb, db } from "../testing/runtime.js";
import {
  anonContext,
  contextFor,
  createTestUser,
  truncateAll,
  type TestUser,
} from "../testing/harness.js";
import { appRouter } from "../router.js";
import { upsertGames, type StagedGameRow } from "../games-sync.js";
import * as pgGames from "./games.js";
import { upsertGames as upsertGamesPg } from "./games-sync.js";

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
];

const SORTS = ["popularity", "name", "year", "favorites", "upcoming"] as const;

let pgDb: PgTestDatabase;
let pgDatabase: ReturnType<typeof createPgDatabase>;
let owner: TestUser;
let other: TestUser;
const trips: { call: string; d1: number; pg: number }[] = [];

/**
 * Count real D1 round trips: a `batch` is one, and a single statement is one
 * when its `all`/`first`/`run` executes. `prepare` alone is local.
 */
function countingD1(): { db: Database; take: () => number } {
  let count = 0;
  const binding = db.$client as unknown;
  const wrapStatement = (statement: unknown) =>
    new Proxy(statement as Record<PropertyKey, unknown>, {
      get(target, property) {
        if (property === "bind") {
          const method = target.bind as (...args: unknown[]) => unknown;
          return (...args: unknown[]) => wrapStatement(method.apply(target, args));
        }
        if (
          property === "all" ||
          property === "first" ||
          property === "run" ||
          property === "raw"
        ) {
          const method = target[property] as (...args: unknown[]) => unknown;
          return (...args: unknown[]) => {
            count += 1;
            return method.apply(target, args);
          };
        }
        const value = target[property];
        return typeof value === "function"
          ? (...args: unknown[]) => (value as (...inner: unknown[]) => unknown)(...args)
          : value;
      },
    });

  const wrapped = new Proxy(binding as Record<PropertyKey, unknown>, {
    get(target, property) {
      if (property === "prepare") {
        return (query: string) => wrapStatement((target.prepare as (q: string) => unknown)(query));
      }
      if (property === "batch") {
        return (statements: unknown[]) => {
          count += 1;
          return (target.batch as (s: unknown[]) => unknown)(statements);
        };
      }
      const value = target[property];
      return typeof value === "function"
        ? (...args: unknown[]) => (value as (...inner: unknown[]) => unknown)(...args)
        : value;
    },
  });

  return {
    db: createDatabase(wrapped as never),
    take: () => {
      const value = count;
      count = 0;
      return value;
    },
  };
}

async function countingPg() {
  const client = await pgDb.connect();
  let count = 0;
  const original = client.query.bind(client);
  (client as unknown as { query: (...args: unknown[]) => unknown }).query = (
    ...args: unknown[]
  ) => {
    count += 1;
    return (original as (...inner: unknown[]) => unknown)(...args);
  };
  return {
    db: drizzle(client, { schema: pgSchema }),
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

async function walkD1(sort: string, q?: string) {
  const seen = [];
  let cursor: string | undefined;
  for (let pageNumber = 0; pageNumber < 40; pageNumber += 1) {
    const page = await call(
      appRouter.game.list,
      { sort: sort as never, limit: 3, cursor, q },
      { context: anonContext },
    );
    seen.push(page);
    if (!page.nextCursor) return seen;
    cursor = page.nextCursor;
  }
  throw new Error("D1 keyset walk did not terminate");
}

async function walkPg(sort: string, q?: string) {
  const seen = [];
  let cursor: string | undefined;
  for (let pageNumber = 0; pageNumber < 40; pageNumber += 1) {
    const page = await pgGames.listGames(pgDatabase, {
      sort: sort as never,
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

  pgDb = await createPgTestDatabase();
  pgDatabase = createPgDatabase(pgDb.pool);
  await upsertGamesPg(pgDatabase, SEED, now);

  owner = await createTestUser({ username: "fixtureowner" });
  other = await createTestUser({ username: "fixtureother" });
  await pgDatabase.insert(pgSchema.user).values({
    id: owner.id,
    name: "Fixture Owner",
    email: `owner+${randomUUID()}@example.test`,
    emailVerified: true,
    username: "fixtureowner",
    role: "user",
  });
  await pgDatabase.insert(pgSchema.user).values({
    id: other.id,
    name: "Fixture Other",
    email: `other+${randomUUID()}@example.test`,
    emailVerified: true,
    username: "fixtureother",
    role: "user",
  });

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
    await pgDatabase
      .update(pgSchema.gameFavorite)
      .set({ createdAt })
      .where(eq(pgSchema.gameFavorite.gameId, gameRow.igdbId));
  }
});

afterAll(async () => {
  await truncateAll();
  await pgDb.drop();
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
      const d1Anonymous = await call(
        appRouter.game.bySlug,
        { slug: gameRow.slug },
        { context: anonContext },
      );
      const pgAnonymous = await pgGames.getGameBySlug(pgDatabase, {
        slug: gameRow.slug,
        locale: "en",
        viewerId: null,
      });
      expect(pgAnonymous).toEqual(d1Anonymous);

      const d1Owner = await call(
        appRouter.game.bySlug,
        { slug: gameRow.slug },
        { context: contextFor(owner) },
      );
      const pgOwner = await pgGames.getGameBySlug(pgDatabase, {
        slug: gameRow.slug,
        locale: "en",
        viewerId: owner.id,
      });
      expect(pgOwner).toEqual(d1Owner);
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
    const d1 = countingD1();
    const pgCounter = await countingPg();
    try {
      const runPair = async (
        name: string,
        d1Run: (database: Database) => Promise<unknown>,
        pgRun: (database: PgDatabase) => Promise<unknown>,
      ) => {
        await d1Run(d1.db);
        const d1Count = d1.take();
        await pgRun(pgCounter.db);
        const pgCount = pgCounter.take();
        trips.push({ call: name, d1: d1Count, pg: pgCount });
      };

      await runPair(
        "game.bySlug",
        (database) =>
          call(
            appRouter.game.bySlug,
            { slug: "game-2" },
            { context: { ...anonContext, db: database } },
          ),
        (database) =>
          pgGames.getGameBySlug(database, { slug: "game-2", locale: "en", viewerId: null }),
      );
      await runPair(
        "game.list",
        (database) =>
          call(appRouter.game.list, { limit: 5 }, { context: { ...anonContext, db: database } }),
        (database) => pgGames.listGames(database, { sort: "popularity", limit: 5 }),
      );
      await runPair(
        "game.favorite",
        (database) =>
          call(
            appRouter.game.favorite,
            { slug: "game-3" },
            { context: { ...contextFor(other), db: database } },
          ),
        (database) => pgGames.setGameFavorite(database, "game-3", other.id, true),
      );
      await runPair(
        "game.favorites",
        (database) =>
          call(
            appRouter.game.favorites,
            { username: "fixtureowner" },
            { context: { ...contextFor(other), db: database } },
          ),
        (database) =>
          pgGames.listGameFavorites(database, { username: "fixtureowner", viewerId: other.id }),
      );

      console.log("database trips (D1 vs Postgres):", trips);
      expect(trips).toHaveLength(4);
    } finally {
      pgCounter.close();
    }
  });
});
