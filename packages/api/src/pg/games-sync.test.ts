import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";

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

let categorySeq = 0;

interface FakeTwitchOptions {
  top: TwitchTopGame[];
  games: Map<number, IgdbGameRow>;
  covers: Map<string, Uint8Array>;
  failHelix?: boolean;
  popularIds?: number[];
  upcomingIds?: number[];
}

function topEntry(igdbId: string | null | undefined, name?: string): TwitchTopGame {
  const categoryId = `cat-${categorySeq++}`;
  return {
    id: categoryId,
    name: name ?? `Twitch Game ${String(igdbId)}`,
    box_art_url: `https://static-cdn.jtvnw.net/${categoryId}.jpg`,
    igdb_id: igdbId,
  };
}

interface FakeTwitch {
  transport: IgdbTransport;
  afterCursors: (string | null)[];
  requestedIds: number[][];
}

function fakeTwitch(options: FakeTwitchOptions): FakeTwitch {
  const afterCursors: (string | null)[] = [];
  const requestedIds: number[][] = [];
  const pages: TwitchTopGame[][] = [];
  for (let index = 0; index < options.top.length; index += 100) {
    pages.push(options.top.slice(index, index + 100));
  }
  type FakeBody =
    | readonly unknown[]
    | { data: readonly unknown[]; pagination: { cursor?: string } }
    | { access_token: string; expires_in: number };
  const json = (body: FakeBody, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });

  const route = (url: string, init: { body?: string }): Response => {
    if (url.startsWith("https://id.twitch.tv/")) {
      return json({ access_token: "test-token", expires_in: 3600 });
    }
    if (url.startsWith("https://api.twitch.tv/helix/games/top")) {
      if (options.failHelix) return json([{ error: "unavailable" }], 500);
      const after = new URL(url).searchParams.get("after");
      afterCursors.push(after);
      let pageIndex = 0;
      if (after !== null) {
        const match = /^cursor-(\d+)$/.exec(after);
        pageIndex = match ? Number(match[1]) : -1;
        if (pageIndex < 0 || pageIndex >= pages.length) {
          return json({ data: [], pagination: {} });
        }
      }
      const entries = pages[pageIndex] ?? [];
      const cursor = pageIndex + 1 < pages.length ? `cursor-${pageIndex + 1}` : undefined;
      return json({ data: entries, pagination: cursor ? { cursor } : {} });
    }
    if (url.endsWith("/v4/popularity_primitives")) {
      const offset = Number(/offset (\d+)/.exec(init.body ?? "")?.[1] ?? 0);
      const limit = Number(/limit (\d+)/.exec(init.body ?? "")?.[1] ?? 10);
      return json(
        (options.popularIds ?? []).slice(offset, offset + limit).map((game_id) => ({ game_id })),
      );
    }
    if (url.endsWith("/v4/games")) {
      const body = init.body ?? "";
      if (body.includes("sort hypes desc")) {
        return json((options.upcomingIds ?? []).map((id) => ({ id })));
      }
      const requested = /where id = \(([\d,]+)\)/.exec(body)?.[1]?.split(",").map(Number) ?? [];
      requestedIds.push(requested);
      return json(
        requested
          .map((id) => options.games.get(id))
          .filter((row): row is IgdbGameRow => row !== undefined),
      );
    }
    if (url.startsWith("https://images.igdb.com/")) {
      const imageId = /t_cover_big\/([a-z0-9]+)\.jpg/.exec(url)?.[1] ?? "";
      const bytes = options.covers.get(imageId);
      return bytes ? new Response(bytes, { status: 200 }) : json([{ error: "gone" }], 404);
    }
    return json([{ error: "unexpected" }], 404);
  };

  return {
    afterCursors,
    requestedIds,
    transport: { fetch: (url, init) => Promise.resolve(route(url, init)) },
  };
}

function doomGames(): Map<number, IgdbGameRow> {
  return new Map([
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
  ]);
}

function doomCovers(): Map<string, Uint8Array> {
  return new Map([
    ["co1993", JPEG],
    ["co2016", JPEG],
  ]);
}

function fillerGame(id: number): IgdbGameRow {
  return { id, name: `Filler Game ${id}`, slug: `filler-game-${id}` };
}

const FILLER_BASE = 5000;

function snapshot(head: readonly TwitchTopGame[], headIds: readonly number[]): FakeTwitchOptions {
  const avoid = new Set(headIds);
  const fillers: number[] = [];
  for (let id = FILLER_BASE; fillers.length < GAMES_CATALOG_SIZE - headIds.length; id++) {
    if (!avoid.has(id)) {
      avoid.add(id);
      fillers.push(id);
    }
  }
  return {
    top: [
      ...head,
      ...fillers.slice(0, GAMES_TWITCH_SIZE - headIds.length).map((id) => topEntry(String(id))),
    ],
    popularIds: [...headIds, ...fillers],
    games: new Map<number, IgdbGameRow>([
      ...doomGames(),
      ...fillers.map((id) => [id, fillerGame(id)] as const),
    ]),
    covers: doomCovers(),
  };
}

function doomCatalog(): FakeTwitchOptions {
  return snapshot([topEntry("20"), topEntry("10")], [20, 10]);
}

async function runSync(options: FakeTwitchOptions, target = storage) {
  const fake = fakeTwitch(options);
  const result = await syncGamesCatalog({
    db,
    storage: target,
    transport: fake.transport,
    clientId: "client-id",
    clientSecret: "client-secret",
    now: () => new Date("2026-09-04T00:00:00Z"),
  });
  return { ...result, afterCursors: fake.afterCursors, requestedIds: fake.requestedIds };
}

function stagedRow(overrides: Partial<StagedGameRow> & { igdbId: number }): StagedGameRow {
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

it("commits a full snapshot: sticky keys, dense ranks, normalized labels, covers", async () => {
  const result = await runSync(doomCatalog());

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

it("fills the 5000-game directory from IGDB without assigning extra Twitch ranks", async () => {
  const result = await runSync(doomCatalog());
  const rows = await db.select().from(game);
  expect(rows).toHaveLength(5000);
  expect(result.scanned).toBe(1000);
  expect(result.selected).toBe(5000);
  expect(rows.filter((entry) => entry.popularityRank === null)).toHaveLength(4000);
  expect(new Set(result.requestedIds.flat()).size).toBe(5000);
});

it("replaces unavailable IGDB popularity game 417145 and fills the catalog from later pages", async () => {
  const catalog = doomCatalog();
  const result = await runSync({ ...catalog, popularIds: [417145, ...(catalog.popularIds ?? [])] });
  const rows = await db.select().from(game);
  expect(result.selected).toBe(5000);
  expect(rows).toHaveLength(5000);
  expect(rows.some((entry) => entry.igdbId === 417145)).toBe(false);
  expect(rows.some((entry) => entry.igdbId === FILLER_BASE + GAMES_CATALOG_SIZE - 3)).toBe(true);
});

it("preserves existing rows when unavailable popularity records leave too few valid games", async () => {
  const catalog = doomCatalog();
  catalog.games.delete(FILLER_BASE + GAMES_CATALOG_SIZE - 3);
  await upsertGames(db, [stagedRow({ igdbId: 10 })], new Date());
  const before = await db.select().from(game);
  objects.clear();
  await expect(runSync(catalog)).rejects.toThrow(
    /combined popularity catalog contains 4999 unique games — need 5000/,
  );
  expect(await db.select().from(game)).toEqual(before);
  expect([...objects.keys()]).toEqual([]);
});

it("preserves the catalog and covers when IGDB cannot fill the target", async () => {
  await upsertGames(db, [stagedRow({ igdbId: 10 })], new Date());
  const before = await db.select().from(game);
  objects.clear();
  await expect(runSync({ ...doomCatalog(), popularIds: [10, 20, 10] })).rejects.toThrow(
    /combined popularity catalog contains 1000 unique games — need 5000/,
  );
  expect(await db.select().from(game)).toEqual(before);
  expect([...objects.keys()]).toEqual([]);
});

it("follows cursor pagination past the first 100-item page until the snapshot is complete", async () => {
  const result = await runSync(doomCatalog());
  expect(result.scanned).toBe(GAMES_TWITCH_SIZE);
  expect(result.afterCursors).toHaveLength(10);
  expect(result.afterCursors[0]).toBeNull();
  expect(new Set(result.afterCursors.slice(1)).size).toBe(9);

  const rows = await db.select().from(game);
  const byId = new Map(rows.map((entry) => [entry.igdbId, entry]));
  expect(byId.get(5097)?.popularityRank).toBe(100);
  expect(byId.get(5098)?.popularityRank).toBe(101);
});

it("skips non-game and malformed igdb_ids without consuming ranks or hydrating them", async () => {
  const head = [
    topEntry("", "Just Chatting"),
    topEntry(null, "IRL"),
    topEntry("0", "Zero"),
    topEntry("-7", "Negative"),
    topEntry("abc", "Gibberish"),
    topEntry("4.5", "Decimal"),
    topEntry("20"),
    topEntry("10"),
  ];
  const result = await runSync(snapshot(head, [20, 10]));
  expect(result.scanned).toBe(GAMES_TWITCH_SIZE);
  const rows = await db.select().from(game);
  const byId = new Map(rows.map((entry) => [entry.igdbId, entry]));
  expect(byId.get(20)?.popularityRank).toBe(1);
  expect(byId.get(10)?.popularityRank).toBe(2);
  expect(byId.get(FILLER_BASE)?.popularityRank).toBe(3);
  for (const batch of result.requestedIds) {
    for (const id of batch) expect(id).toBeGreaterThan(0);
  }
  expect(rows.find((entry) => entry.name === "Just Chatting")).toBeUndefined();
});

it("deduplicates repeated igdb_ids, keeping the first occurrence's rank", async () => {
  const head = [topEntry("20"), topEntry("10"), topEntry("20"), topEntry("10")];
  const result = await runSync(snapshot(head, [20, 10]));
  expect(result.scanned).toBe(GAMES_TWITCH_SIZE);
  const rows = await db.select().from(game);
  const byId = new Map(rows.map((entry) => [entry.igdbId, entry]));
  expect(byId.get(20)?.popularityRank).toBe(1);
  expect(byId.get(10)?.popularityRank).toBe(2);
  expect(byId.get(FILLER_BASE)?.popularityRank).toBe(3);
  const flat = result.requestedIds.flat();
  expect(flat.filter((id) => id === 20)).toHaveLength(1);
  expect(flat.filter((id) => id === 10)).toHaveLength(1);
});

it("assigns stable dense ranks 1..N across the snapshot in Twitch order", async () => {
  await runSync(doomCatalog());
  const rows = await db.select().from(game);
  const ranks = rows
    .map((entry) => entry.popularityRank)
    .filter((rank) => rank !== null)
    .sort((a, b) => (a ?? 0) - (b ?? 0));
  expect(ranks).toEqual(Array.from({ length: GAMES_TWITCH_SIZE }, (_, index) => index + 1));
  const byId = new Map(rows.map((entry) => [entry.igdbId, entry]));
  expect(byId.get(20)?.popularityRank).toBe(1);
  expect(byId.get(10)?.popularityRank).toBe(2);
  expect(byId.get(FILLER_BASE)?.popularityRank).toBe(3);
  expect(byId.get(FILLER_BASE + GAMES_TWITCH_SIZE - 3)?.popularityRank).toBe(GAMES_TWITCH_SIZE);
});

it("fails closed when the snapshot ends before GAMES_TWITCH_SIZE unique games", async () => {
  await expect(
    runSync({
      top: [topEntry("20"), topEntry("10"), topEntry("", "Just Chatting")],
      games: doomGames(),
      covers: new Map(),
    }),
  ).rejects.toThrow(/ended after 2 unique games/);
  expect(await db.select().from(game)).toHaveLength(0);
  expect([...objects.keys()]).toEqual([]);
});

it("keeps an unchanged cover — no upload, no key churn", { timeout: 45_000 }, async () => {
  const catalog = doomCatalog();
  await runSync(catalog);
  const before = (await db.select().from(game)).find((entry) => entry.igdbId === 10);

  const second = await runSync(catalog);
  expect(second).toMatchObject({
    knownIds: GAMES_CATALOG_SIZE,
    newGames: 0,
    coversKept: 2,
    coversUploaded: 0,
  });
  const after = (await db.select().from(game)).find((entry) => entry.igdbId === 10);
  expect(after?.coverMediaPath).toBe(before?.coverMediaPath);
});

it(
  "re-hosts a changed cover under an immutable version key, and removes the superseded object after commit",
  { timeout: 45_000 },
  async () => {
    const catalog = doomCatalog();
    await runSync(catalog);

    const changed: FakeTwitchOptions = {
      ...catalog,
      games: new Map(catalog.games),
      covers: new Map([
        ["co1993", JPEG],
        ["co2016", JPEG],
        ["co9999", JPEG],
      ]),
    };
    changed.games.set(10, { ...catalog.games.get(10)!, cover: { image_id: "co9999" } });

    const second = await runSync(changed);
    expect(second.coversUploaded).toBe(1);

    const entry = (await db.select().from(game)).find((current) => current.igdbId === 10);
    expect(entry?.coverMediaPath).toMatch(/^\/media\/games\/10-co9999\.[a-f0-9]{32}\.jpg$/);
    expect(entry?.coverImageId).toBe("co9999");
    expect([...objects.keys()].some((key) => key.startsWith("games/10-co1993."))).toBe(false);
    expect([...objects.keys()]).toContain(entry?.coverMediaPath?.slice("/media/".length));
  },
);

it(
  "keeps a cover that fails to download, with its compare key, so the change retries",
  { timeout: 45_000 },
  async () => {
    const catalog = doomCatalog();
    await runSync(catalog);

    const failing: FakeTwitchOptions = {
      ...catalog,
      games: new Map(catalog.games),
      covers: new Map(catalog.covers),
    };
    failing.games.set(10, { ...catalog.games.get(10)!, cover: { image_id: "co404" } });

    const second = await runSync(failing);
    expect(second.coversFailed).toBe(1);
    const entry = (await db.select().from(game)).find((current) => current.igdbId === 10);
    expect(entry?.coverImageId).toBe("co1993");
    expect(entry?.coverMediaPath).toMatch(/^\/media\/games\/10-co1993\.[a-f0-9]{32}\.jpg$/);
  },
);

it(
  "never deletes a dropout: it keeps its row and its last-known rank, refreshed from IGDB",
  { timeout: 45_000 },
  async () => {
    const catalog = doomCatalog();
    await runSync(catalog);

    const dropoutScan = snapshot([topEntry("20")], [20]);
    await runSync(dropoutScan);

    const rows = await db.select().from(game);
    expect(rows).toHaveLength(GAMES_CATALOG_SIZE + 1);
    const dropout = rows.find((entry) => entry.igdbId === 10);
    expect(dropout?.popularityRank).toBe(2);
    expect(dropout?.name).toBe("DOOM");

    const vanished: FakeTwitchOptions = {
      ...dropoutScan,
      games: new Map([...dropoutScan.games].filter(([id]) => id !== 10)),
    };
    await runSync(vanished);

    const survivor = (await db.select().from(game)).find((entry) => entry.igdbId === 10);
    expect(survivor).toMatchObject({ hashtagKey: "doom", popularityRank: 2, slug: "doom" });
  },
);

it("stages the upcoming scan's hypes and release dates alongside the Twitch ranks", async () => {
  const future = Date.UTC(2028, 0, 1) / 1000;
  const base = doomCatalog();
  const options: FakeTwitchOptions = {
    ...base,
    upcomingIds: [70, 71],
    games: new Map([
      ...base.games,
      [
        70,
        {
          id: 70,
          name: "Future Epic",
          slug: "future-epic",
          hypes: 4200,
          first_release_date: future,
        },
      ],
      [
        71,
        { id: 71, name: "TBA Mystery", slug: "tba-mystery", hypes: 900, first_release_date: null },
      ],
    ]),
  };
  const result = await runSync(options);
  expect(result.upcoming).toBe(2);
  const rows = await db.select().from(game);
  const byId = new Map(rows.map((entry) => [entry.igdbId, entry]));
  expect(byId.get(70)).toMatchObject({ hypeCount: 4200, firstReleaseDate: future });
  expect(byId.get(71)).toMatchObject({ hypeCount: 900, firstReleaseDate: null });
  expect(byId.get(70)?.popularityRank).toBeNull();
});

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

async function runAdd(games: IgdbGameRow[], igdbId = NOSTALE, covers = true) {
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

it("leaves the catalog byte-identical when the sync's API fails", async () => {
  await upsertGames(
    db,
    [stagedRow({ igdbId: 10, name: "DOOM", hashtagKey: "doom", slug: "doom" })],
    new Date(),
  );
  const before = await db.select().from(game);
  objects.clear();

  await expect(runSync({ ...doomCatalog(), failHelix: true })).rejects.toMatchObject({
    reason: "server",
  });

  expect(await db.select().from(game)).toEqual(before);
  expect([...objects.keys()]).toEqual([]);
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
