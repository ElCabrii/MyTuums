import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { createPgDatabase, type PgDatabase } from "@my-tuums/db/pg";
import { game, mediaIntent } from "@my-tuums/db/pg/schema";
import { createPgTestDatabase, type PgTestDatabase } from "@my-tuums/db/pg/testing";
import type { IgdbGameRow, IgdbTransport, TwitchTopGame } from "../igdb.js";
import { GAMES_CATALOG_SIZE, GAMES_TWITCH_SIZE } from "../constants.js";
import type { ObjectStorage } from "../object-storage.js";
import {
  addGameToCatalog,
  syncGamesCatalog,
  UnknownIgdbGameError,
  upsertGames,
  type StagedGameRow,
} from "./games-sync.js";

/**
 * The single-game add path (D1 `games-sync.int`'s `addGameToCatalog` block)
 * against Postgres. The network is faked at the transport seam; the catalog,
 * cover media intents and publication are real.
 */

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x00, 0x10]);
const NOSTALE = 55220;
const SEEDED_AT = new Date("2026-01-01T00:00:00Z");

let categorySeq = 0;
function topEntry(igdbId: string): TwitchTopGame {
  const categoryId = `cat-${categorySeq++}`;
  return {
    id: categoryId,
    name: `Twitch ${igdbId}`,
    box_art_url: `https://static-cdn.jtvnw.net/${categoryId}.jpg`,
    igdb_id: igdbId,
  };
}

function snapshotTransport(options: {
  top: TwitchTopGame[];
  games: Map<number, IgdbGameRow>;
  covers: Map<string, Uint8Array>;
  popularIds: number[];
}): IgdbTransport {
  const pages: TwitchTopGame[][] = [];
  for (let index = 0; index < options.top.length; index += 100) {
    pages.push(options.top.slice(index, index + 100));
  }
  type FakeBody =
    | readonly unknown[]
    | { data: readonly unknown[]; pagination: { cursor?: string } }
    | { access_token: string; expires_in: number };
  const json = (body: FakeBody) =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  return {
    fetch(url, init) {
      if (url.startsWith("https://id.twitch.tv/")) {
        return Promise.resolve(json({ access_token: "test-token", expires_in: 3600 }));
      }
      if (url.startsWith("https://api.twitch.tv/helix/games/top")) {
        const after = new URL(url).searchParams.get("after");
        const pageIndex = after === null ? 0 : Number(/^cursor-(\d+)$/.exec(after)?.[1] ?? -1);
        const entries = pages[pageIndex] ?? [];
        const cursor = pageIndex + 1 < pages.length ? { cursor: `cursor-${pageIndex + 1}` } : {};
        return Promise.resolve(json({ data: entries, pagination: cursor }));
      }
      if (url.endsWith("/v4/popularity_primitives")) {
        const offset = Number(/offset (\d+)/.exec(init.body ?? "")?.[1] ?? 0);
        const limit = Number(/limit (\d+)/.exec(init.body ?? "")?.[1] ?? 10);
        return Promise.resolve(
          json(options.popularIds.slice(offset, offset + limit).map((game_id) => ({ game_id }))),
        );
      }
      if (url.endsWith("/v4/games")) {
        const requested =
          /where id = \(([\d,]+)\)/
            .exec(init.body ?? "")?.[1]
            ?.split(",")
            .map(Number) ?? [];
        return Promise.resolve(
          json(
            requested
              .map((id) => options.games.get(id))
              .filter((entry): entry is IgdbGameRow => entry !== undefined),
          ),
        );
      }
      if (url.startsWith("https://images.igdb.com/")) {
        const imageId = /t_cover_big\/([a-z0-9]+)\.jpg/.exec(url)?.[1] ?? "";
        const bytes = options.covers.get(imageId);
        return Promise.resolve(bytes ? new Response(bytes) : new Response("gone", { status: 404 }));
      }
      return Promise.resolve(new Response("unexpected", { status: 404 }));
    },
  };
}

function fillerGame(id: number): IgdbGameRow {
  return { id, name: `Filler Game ${id}`, slug: `filler-game-${id}` };
}

function snapshot() {
  const head = [20, 10];
  const avoid = new Set(head);
  const fillers: number[] = [];
  for (let id = 5000; fillers.length < GAMES_CATALOG_SIZE - head.length; id++) {
    if (!avoid.has(id)) {
      avoid.add(id);
      fillers.push(id);
    }
  }
  const games = new Map<number, IgdbGameRow>([
    [
      10,
      {
        id: 10,
        name: "DOOM",
        slug: "doom",
        summary: "  The 1993 classic.  ",
        first_release_date: Date.UTC(1993, 11, 10) / 1000,
        cover: { image_id: "co1993" },
        genres: [{ name: " Shooter " }, { name: "" }, { name: "Shooter" }],
        platforms: [{ abbreviation: "DOS" }, { abbreviation: null, name: "SNES" }],
      },
    ],
    [
      20,
      {
        id: 20,
        name: "DOOM",
        slug: "doom-2016",
        summary: null,
        first_release_date: Date.UTC(2016, 4, 13) / 1000,
        cover: { image_id: "co2016" },
        genres: [{ name: "Shooter" }],
        platforms: [],
      },
    ],
    ...fillers.map((id) => [id, fillerGame(id)] as const),
  ]);
  return {
    transport: snapshotTransport({
      top: [
        ...head.map((id) => topEntry(String(id))),
        ...fillers.slice(0, GAMES_TWITCH_SIZE - head.length).map((id) => topEntry(String(id))),
      ],
      popularIds: [...head, ...fillers],
      games,
      covers: new Map([
        ["co1993", JPEG],
        ["co2016", JPEG],
      ]),
    }),
    games,
  };
}

let pg: PgTestDatabase;
let db: PgDatabase;
const objects = new Map<string, Uint8Array>();
const storage: Pick<ObjectStorage, "put" | "remove"> = {
  put(key, bytes) {
    objects.set(key, bytes);
    return Promise.resolve();
  },
  remove(key) {
    objects.delete(key);
    return Promise.resolve();
  },
};

function row(overrides: Partial<StagedGameRow> & { igdbId: number }): StagedGameRow {
  return {
    slug: `game-${overrides.igdbId}`,
    hashtagKey: `game${overrides.igdbId}`,
    name: `Game ${overrides.igdbId}`,
    summary: null,
    coverMediaPath: null,
    coverImageId: null,
    firstReleaseYear: null,
    firstReleaseDate: null,
    hypeCount: 0,
    genres: [],
    platforms: [],
    popularityRank: null,
    ...overrides,
  };
}

function nostaleRow(): IgdbGameRow {
  return {
    id: NOSTALE,
    name: "NosTale",
    slug: "nostale",
    summary: " An anime-style MMORPG. ",
    first_release_date: Date.UTC(2007, 5, 29) / 1000,
    cover: { image_id: "co55220" },
    genres: [{ name: " RPG " }, { name: "" }, { name: "RPG" }],
    platforms: [{ abbreviation: "PC" }],
  };
}

function transportFor(games: IgdbGameRow[], covers = true): IgdbTransport {
  return {
    fetch(url, init) {
      if (url.startsWith("https://id.twitch.tv/")) {
        return Promise.resolve(
          new Response(JSON.stringify({ access_token: "test-token", expires_in: 3600 }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        );
      }
      if (url.startsWith("https://api.igdb.com/v4/games")) {
        const ids = [...(init.body ?? "").matchAll(/\d+/gu)].map((match) => Number(match[0]));
        const rows = games.filter((entry) => ids.includes(entry.id));
        return Promise.resolve(
          new Response(JSON.stringify(rows), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        );
      }
      if (url.startsWith("https://images.igdb.com/") && covers) {
        return Promise.resolve(new Response(JPEG, { headers: { "content-type": "image/jpeg" } }));
      }
      return Promise.resolve(new Response("not found", { status: 404 }));
    },
  };
}

async function runAdd(
  games: IgdbGameRow[],
  igdbId = NOSTALE,
  covers = true,
): Promise<Awaited<ReturnType<typeof addGameToCatalog>>> {
  return addGameToCatalog({
    db,
    storage,
    transport: transportFor(games, covers),
    clientId: "client-id",
    clientSecret: "client-secret",
    igdbId,
    now: () => new Date("2026-09-17T00:00:00Z"),
  });
}

beforeAll(async () => {
  pg = await createPgTestDatabase();
  db = createPgDatabase(pg.pool);
});
afterAll(async () => {
  await pg.drop();
});
beforeEach(async () => {
  await pg.pool.query("delete from media_intent");
  await pg.pool.query("delete from game_catalog_lease");
  await pg.pool.query("delete from game");
  objects.clear();
});

it("publishes the requested game beside incumbents, cover uploaded and intent consumed", async () => {
  await upsertGames(
    db,
    [row({ igdbId: 10, name: "DOOM", hashtagKey: "doom", popularityRank: 2 })],
    SEEDED_AT,
  );

  const result = await runAdd([nostaleRow()]);
  expect(result).toEqual({
    status: "added",
    name: "NosTale",
    hashtagKey: "nostale",
    coverUploaded: true,
  });

  const rows = await db.select().from(game);
  expect(rows).toHaveLength(2);
  expect(rows.find((entry) => entry.igdbId === 10)).toMatchObject({
    name: "DOOM",
    hashtagKey: "doom",
    popularityRank: 2,
    coverMediaPath: null,
  });
  expect(rows.find((entry) => entry.igdbId === NOSTALE)).toMatchObject({
    name: "NosTale",
    slug: "nostale",
    hashtagKey: "nostale",
    summary: "An anime-style MMORPG.",
    firstReleaseYear: 2007,
    genres: ["RPG"],
    platforms: ["PC"],
    popularityRank: null,
    coverImageId: "co55220",
  });

  expect([...objects.keys()]).toHaveLength(1);
  expect([...objects.keys()][0].startsWith(`games/${String(NOSTALE)}-co55220.`)).toBe(true);
  expect(await db.select().from(mediaIntent)).toEqual([]);
});

it("refuses an unknown igdb id and leaves the catalog untouched", async () => {
  await upsertGames(db, [row({ igdbId: 10 })], SEEDED_AT);
  const before = await db.select().from(game);
  await expect(runAdd([], NOSTALE)).rejects.toBeInstanceOf(UnknownIgdbGameError);
  expect(await db.select().from(game)).toEqual(before);
});

it("fails the run when the cover download fails, publishing nothing", async () => {
  await upsertGames(db, [row({ igdbId: 10 })], SEEDED_AT);
  const before = await db.select().from(game);
  await expect(runAdd([nostaleRow()], NOSTALE, false)).rejects.toThrow();
  expect(await db.select().from(game)).toEqual(before);
  expect([...objects.keys()]).toEqual([]);
});

it("is a no-op for a game the catalog already holds", async () => {
  await upsertGames(db, [row({ igdbId: NOSTALE, name: "NosTale" })], SEEDED_AT);
  const before = await db.select().from(game);
  await expect(runAdd([nostaleRow()])).resolves.toEqual({
    status: "already-present",
    name: "NosTale",
  });
  expect(await db.select().from(game)).toEqual(before);
});

it("keeps the published catalog unchanged when the API fails", async () => {
  await upsertGames(db, [row({ igdbId: 10, name: "DOOM" })], SEEDED_AT);
  const before = await db.select().from(game).where(eq(game.igdbId, 10));
  const failing: IgdbTransport = {
    fetch: () => Promise.resolve(new Response("unavailable", { status: 500 })),
  };
  await expect(
    addGameToCatalog({
      db,
      storage: null,
      transport: failing,
      clientId: "client-id",
      clientSecret: "client-secret",
      igdbId: NOSTALE,
      now: () => new Date(),
    }),
  ).rejects.toThrow();
  expect(await db.select().from(game).where(eq(game.igdbId, 10))).toEqual(before);
});

it("leaves the catalog byte-identical when the sync's API fails", async () => {
  await upsertGames(db, [row({ igdbId: 10, name: "DOOM" })], SEEDED_AT);
  const before = await db.select().from(game);
  const failing: IgdbTransport = {
    fetch: () => Promise.resolve(new Response("unavailable", { status: 500 })),
  };
  await expect(
    syncGamesCatalog({
      db,
      storage: null,
      transport: failing,
      clientId: "client-id",
      clientSecret: "client-secret",
      now: () => new Date(),
    }),
  ).rejects.toThrow();
  expect(await db.select().from(game)).toEqual(before);
});

it("commits a full snapshot: sticky keys, dense ranks, normalized labels, covers", async () => {
  const { transport } = snapshot();
  const result = await syncGamesCatalog({
    db,
    storage,
    transport,
    clientId: "client-id",
    clientSecret: "client-secret",
    now: () => new Date("2026-09-04T00:00:00Z"),
  });

  expect(result).toMatchObject({
    scanned: GAMES_TWITCH_SIZE,
    knownIds: 0,
    newGames: GAMES_CATALOG_SIZE,
    coversUploaded: 2,
    coversFailed: 0,
  });

  const rows = await db.select().from(game);
  expect(rows).toHaveLength(GAMES_CATALOG_SIZE);
  const byId = new Map(rows.map((entry) => [entry.igdbId, entry]));
  expect(byId.get(10)).toMatchObject({
    slug: "doom",
    hashtagKey: "doom",
    popularityRank: 2,
    summary: "The 1993 classic.",
    firstReleaseYear: 1993,
    genres: ["Shooter"],
    platforms: ["DOS", "SNES"],
    coverImageId: "co1993",
  });
  expect(byId.get(10)?.coverMediaPath).toMatch(/^\/media\/games\/10-co1993\.[a-f0-9]{32}\.jpg$/);
  expect(byId.get(20)).toMatchObject({ hashtagKey: "doom2016", popularityRank: 1, summary: null });
  expect([...objects.keys()]).toContain(byId.get(10)?.coverMediaPath?.slice("/media/".length));
  expect([...objects.keys()]).toContain(byId.get(20)?.coverMediaPath?.slice("/media/".length));
});
