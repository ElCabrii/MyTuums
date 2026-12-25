import { countingPg } from "./testing/counting.js";
import { closeDb, db, local } from "./testing/runtime.js";

import { game, mediaIntent } from "@my-tuums/db/schema";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import {
  GAME_SLUG_MAX_LENGTH,
  GAME_SUMMARY_MAX_LENGTH,
  GAMES_CATALOG_SIZE,
  GAMES_TWITCH_SIZE,
} from "./constants.js";
import {
  addGameToCatalog,
  syncGamesCatalog,
  UnknownIgdbGameError,
  type AddGameResult,
  type StagedGameRow,
} from "./games-sync.js";
import { upsertGames } from "./testing/games.js";
import type { IgdbGameRow, IgdbTransport, TwitchTopGame } from "./igdb.js";
import { testStorage, testStorageObjects, truncateAll } from "./testing/harness.js";

/**
 * The sync's database behavior, against the real `_test` database with Twitch
 * and IGDB faked at the transport seam (the network is never reached — the
 * same contract `igdb.test.ts` pins at the client). One invariant per test,
 * and the first is the issue's own headline: fail-closed (Q28) — a run that
 * fails anywhere leaves the previous catalog byte-identical. The
 * `addGameToCatalog` describe pins the single-game operator command against
 * the same seam.
 */

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x00, 0x10]);

interface FakeTwitchOptions {
  /** Twitch `games/top` entries in returned order — the fake serves them 100 per page behind cursors. */
  top: TwitchTopGame[];
  /** `/games` hydration rows keyed by id. Omitting a requested id is how a
   * dropout "IGDB no longer returns" is simulated. */
  games: Map<number, IgdbGameRow>;
  /** Cover bytes keyed by image id. */
  covers: Map<string, Uint8Array>;
  /** When set, Helix answers 500 — the run must fail. */
  failHelix?: boolean;
  /** Page-visit popularity candidates, including overlaps with Twitch. */
  popularIds?: number[];
  /** IDs the upcoming (`sort hypes desc`) scan returns, in order. */
  upcomingIds?: number[];
}

let categorySeq = 0;

/**
 * One Helix entry. The category `id` is deliberately unrelated to the IGDB
 * id (`cat-<n>` vs the numeric `igdb_id`) — if the sync ever ranked by the
 * category id, hydration would miss and the run would fail, so every test
 * below pins `igdb_id` as the stored identity without saying so again.
 */
function topEntry(igdbId: string | null | undefined, name?: string): TwitchTopGame {
  const categoryId = `cat-${categorySeq++}`;
  return {
    id: categoryId,
    name: name ?? `Twitch Game ${String(igdbId)}`,
    box_art_url: `https://static-cdn.jtvnw.net/ttv-boxart/${categoryId}-{width}x{height}.jpg`,
    igdb_id: igdbId,
  };
}

/** A transport answering from data — no call-order coupling beyond the Helix cursors. */
interface FakeTwitch {
  transport: IgdbTransport;
  /** The `after` param of every Helix request (`null` for the first page) — the cursor-following pin. */
  afterCursors: (string | null)[];
  /** The IGDB ids of every `/games` hydration batch — the skip/dedupe pin. */
  requestedIds: number[][];
}

function fakeTwitch(options: FakeTwitchOptions): FakeTwitch {
  const afterCursors: (string | null)[] = [];
  const requestedIds: number[][] = [];
  const json = (body: readonly unknown[] | Record<string, never>, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  // The production `first=100` page shape: every page but the last carries
  // the cursor the next request sends back as `after`.
  const pages: TwitchTopGame[][] = [];
  for (let index = 0; index < options.top.length; index += 100) {
    pages.push(options.top.slice(index, index + 100));
  }

  // Synchronous routing wrapped in `Promise.resolve` — the repo's fake-
  // transport shape (see link-card-http.test.ts), keeping `require-await`
  // honest: nothing here needs the event loop.
  const route = (url: string, init: { body?: string }): Response => {
    if (url.startsWith("https://id.twitch.tv/")) {
      return new Response(JSON.stringify({ access_token: "test-token", expires_in: 3600 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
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
          return new Response(JSON.stringify({ data: [], pagination: {} }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
      }
      const entries = pages[pageIndex] ?? [];
      const cursor = pageIndex + 1 < pages.length ? `cursor-${pageIndex + 1}` : undefined;
      return new Response(JSON.stringify({ data: entries, pagination: cursor ? { cursor } : {} }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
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
      // The upcoming scan (`sort hypes desc`) asks for ids only — answer
      // from the upcoming list, not the hydration map.
      if (body.includes("sort hypes desc")) {
        return json((options.upcomingIds ?? []).map((id) => ({ id })));
      }
      const requested = /where id = \(([\d,]+)\)/.exec(body)?.[1]?.split(",").map(Number) ?? [];
      requestedIds.push(requested);
      const rows = requested
        .map((id) => options.games.get(id))
        .filter((row): row is IgdbGameRow => row !== undefined);
      return json(rows);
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
    transport: {
      fetch: (url, init) => Promise.resolve(route(url, init)),
    },
  };
}

/** The two-game DOOM fixture the hashtag tests reason with, hydrated. */
function doomGames(): Map<number, IgdbGameRow> {
  return new Map([
    [
      10,
      {
        id: 10,
        // Postgres refuses a NUL, so one left in would fail the whole catalog.
        name: "DO\u0000OM",
        slug: "doom",
        summary: "  The 1993\u0000 classic.  ",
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

/** A hydratable filler row: no cover, no dates, a distinct name/slug per id. */
function fillerGame(id: number): IgdbGameRow {
  return { id, name: `Filler Game ${id}`, slug: `filler-game-${id}` };
}

const FILLER_BASE = 5000;

/**
 * Pads the Twitch head to `GAMES_TWITCH_SIZE` and the combined popularity
 * selection to `GAMES_CATALOG_SIZE` with filler games. `headIds` declares the valid unique IGDB ids
 * the head contributes, in first-occurrence order — the test states what it
 * built, and a miscount fails the run loudly instead of passing quietly.
 */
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

/** The standard two-DOOM catalog: igdb 20 ranks first, igdb 10 second, fillers after. */
function doomCatalog(): FakeTwitchOptions {
  return snapshot([topEntry("20"), topEntry("10")], [20, 10]);
}

async function runSync(options: FakeTwitchOptions, storage = testStorage) {
  const fake = fakeTwitch(options);
  // One connection, like the scheduled run.
  const connection = await countingPg(local);
  const result = await syncGamesCatalog({
    db: connection.db,
    storage,
    transport: fake.transport,
    clientId: "client-id",
    clientSecret: "client-secret",
    // Fixed clock: rank windows and release-year bounds never flake.
    now: () => new Date("2026-09-04T00:00:00Z"),
    // The fake has no rate limit; `igdb.ts` owns the pacing a real one needs.
    minRequestIntervalMs: 0,
  }).finally(connection.close);
  expect(connection.overlaps()).toBe(0);
  return { ...result, afterCursors: fake.afterCursors, requestedIds: fake.requestedIds };
}

/** A row for direct seeding — the seeder's shape, bypassing the sync. */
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

// Each test syncs from its own empty catalog — the table state one test
// leaves behind is never another's starting point (the rank/cover
// expectations below are exact, not relative).
beforeEach(async () => {
  await truncateAll();
});

afterAll(async () => {
  await truncateAll();
  await closeDb();
});

/** The slugs these games hold now, in the order asked. */
async function slugsOf(...ids: number[]) {
  const rows = await db.select({ igdbId: game.igdbId, slug: game.slug }).from(game);
  const slugs = new Map(rows.map((row) => [row.igdbId, row.slug]));
  return ids.map((id) => slugs.get(id));
}

describe("syncGamesCatalog", () => {
  it("fills the 5000-game directory from IGDB without assigning extra Twitch ranks", async () => {
    const catalog = doomCatalog();
    const result = await runSync(catalog);
    const rows = await db.select().from(game);
    expect(rows).toHaveLength(5000);
    expect(result.scanned).toBe(1000);
    expect(result.selected).toBe(5000);
    expect(rows.filter((row) => row.popularityRank === null)).toHaveLength(4000);
    expect(new Set(result.requestedIds.flat()).size).toBe(5000);
  });

  it("replaces unavailable IGDB popularity game 417145 and fills the catalog from later pages", async () => {
    const catalog = doomCatalog();
    const result = await runSync({
      ...catalog,
      popularIds: [417145, ...(catalog.popularIds ?? [])],
    });
    const rows = await db.select().from(game);
    expect(result.selected).toBe(5000);
    expect(rows).toHaveLength(5000);
    expect(rows.some((row) => row.igdbId === 417145)).toBe(false);
    expect(rows.some((row) => row.igdbId === FILLER_BASE + GAMES_CATALOG_SIZE - 3)).toBe(true);
  });

  it("preserves existing rows when unavailable popularity records leave too few valid games", async () => {
    const catalog = doomCatalog();
    catalog.games.delete(FILLER_BASE + GAMES_CATALOG_SIZE - 3);
    await upsertGames(db, [stagedRow({ igdbId: 10 })]);
    const before = await db.select().from(game);
    testStorageObjects.clear();
    await expect(runSync(catalog)).rejects.toThrow(
      /combined popularity catalog contains 4999 unique games — need 5000/,
    );
    expect(await db.select().from(game)).toEqual(before);
    expect([...testStorageObjects.keys()]).toEqual([]);
  });

  it("preserves the catalog and covers when IGDB cannot fill the target", async () => {
    await upsertGames(db, [stagedRow({ igdbId: 10 })]);
    const before = await db.select().from(game);
    testStorageObjects.clear();
    await expect(runSync({ ...doomCatalog(), popularIds: [10, 20, 10] })).rejects.toThrow(
      /combined popularity catalog contains 1000 unique games — need 5000/,
    );
    expect(await db.select().from(game)).toEqual(before);
    expect([...testStorageObjects.keys()]).toEqual([]);
  });

  it("commits the snapshot: sticky collision keys, dense ranks, normalized labels, re-hosted covers", async () => {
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
    const byId = new Map(rows.map((row) => [row.igdbId, row]));
    expect(byId.get(10)).toMatchObject({
      name: "DOOM",
      slug: "doom",
      // The lower IGDB id keeps the bare key; the 2016 collider takes the
      // year suffix.
      hashtagKey: "doom",
      // Rank follows the snapshot's returned order: 20 precedes 10, so the
      // 1993 classic ranks second TODAY.
      popularityRank: 2,
      summary: "The 1993 classic.",
      firstReleaseYear: 1993,
      genres: ["Shooter"], // trimmed, empties dropped, duplicates collapsed
      platforms: ["DOS", "SNES"], // abbreviation preferred, name as fallback
      coverImageId: "co1993",
    });
    expect(byId.get(10)?.coverMediaPath).toMatch(/^\/media\/games\/10-co1993\.[a-f0-9]{32}\.jpg$/);
    expect(byId.get(20)).toMatchObject({
      hashtagKey: "doom2016",
      popularityRank: 1,
      summary: null,
    });
    expect([...testStorageObjects.keys()]).toContain(
      byId.get(10)?.coverMediaPath?.slice("/media/".length),
    );
    expect([...testStorageObjects.keys()]).toContain(
      byId.get(20)?.coverMediaPath?.slice("/media/".length),
    );
  });

  it("follows cursor pagination past the first 100-item page until the snapshot is complete", async () => {
    const result = await runSync(doomCatalog());

    expect(result.scanned).toBe(GAMES_TWITCH_SIZE);
    // Ten pages of 100: the first request carries no cursor, every later one
    // sends the previous page's cursor back as `after`.
    expect(result.afterCursors).toHaveLength(10);
    expect(result.afterCursors[0]).toBeNull();
    expect(new Set(result.afterCursors.slice(1)).size).toBe(9);

    // Ranks cross the page boundary without gaps: the snapshot is
    // [20, 10, 5000, 5001, …], so filler 5097 (index 99, last of page one)
    // ranks 100 and filler 5098 (index 100, first of page two) ranks 101.
    const rows = await db.select().from(game);
    const byId = new Map(rows.map((row) => [row.igdbId, row]));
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
    const byId = new Map(rows.map((row) => [row.igdbId, row]));
    // The six skipped entries consumed no ranks: the first valid games rank
    // exactly as if the skips were never there.
    expect(byId.get(20)?.popularityRank).toBe(1);
    expect(byId.get(10)?.popularityRank).toBe(2);
    expect(byId.get(FILLER_BASE)?.popularityRank).toBe(3);
    // And none of them ever reached IGDB hydration — every requested id is
    // a positive integer, so no skip or malformed spelling was looked up.
    for (const batch of result.requestedIds) {
      for (const id of batch) expect(id).toBeGreaterThan(0);
    }
    expect(rows.find((row) => row.name === "Just Chatting")).toBeUndefined();
  });

  it("deduplicates repeated igdb_ids, keeping the first occurrence's rank", async () => {
    const head = [topEntry("20"), topEntry("10"), topEntry("20"), topEntry("10")];
    const result = await runSync(snapshot(head, [20, 10]));

    expect(result.scanned).toBe(GAMES_TWITCH_SIZE);
    const rows = await db.select().from(game);
    const byId = new Map(rows.map((row) => [row.igdbId, row]));
    expect(byId.get(20)?.popularityRank).toBe(1);
    expect(byId.get(10)?.popularityRank).toBe(2);
    expect(byId.get(FILLER_BASE)?.popularityRank).toBe(3);
    // Each id hydrated exactly once, however often Twitch repeated it.
    const flat = result.requestedIds.flat();
    expect(flat.filter((id) => id === 20)).toHaveLength(1);
    expect(flat.filter((id) => id === 10)).toHaveLength(1);
  });

  it("assigns stable dense ranks 1..N across the snapshot in Twitch order", async () => {
    await runSync(doomCatalog());

    const rows = await db.select().from(game);
    const ranks = rows
      .map((row) => row.popularityRank)
      .filter((rank) => rank !== null)
      .sort((a, b) => (a ?? 0) - (b ?? 0));
    // Dense: every integer exactly once, no gaps from skips or duplicates.
    expect(ranks).toEqual(Array.from({ length: GAMES_TWITCH_SIZE }, (_, index) => index + 1));
    // Stable: the rank is the first-occurrence position — [20, 10, 5000, …].
    const byId = new Map(rows.map((row) => [row.igdbId, row]));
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
    // Nothing was staged, so nothing was written.
    expect(await db.select().from(game)).toHaveLength(0);
    expect([...testStorageObjects.keys()]).toEqual([]);
  });

  it("is fail-closed: a run whose API fails leaves the previous catalog byte-identical", async () => {
    await upsertGames(db, [
      stagedRow({ igdbId: 10, name: "DOOM", hashtagKey: "doom", slug: "doom" }),
    ]);
    const before = await db.select().from(game);
    testStorageObjects.clear();

    await expect(runSync({ ...doomCatalog(), failHelix: true })).rejects.toMatchObject({
      reason: "server",
    });

    // THE pin (Q28): every row unchanged — not "still present", identical.
    expect(await db.select().from(game)).toEqual(before);
    // And nothing reached the bucket either.
    expect([...testStorageObjects.keys()]).toEqual([]);
  });

  it("gives a dropped game's slug to the game IGDB names now, new or already known", async () => {
    // IGDB no longer returns 901 to 903. Game 10, new here, and game 20, known
    // under an older slug, now hold two of theirs. It returns 904 with no slug.
    const filler = fillerGame(FILLER_BASE).slug;
    await upsertGames(db, [
      stagedRow({ igdbId: 20, slug: "doom-4" }),
      stagedRow({ igdbId: 901, slug: "doom" }),
      stagedRow({ igdbId: 902, slug: "doom-2016" }),
      stagedRow({ igdbId: 903, slug: "doom-2016-902" }),
      stagedRow({ igdbId: 904, slug: filler }),
    ]);
    const catalog = doomCatalog();
    catalog.games.set(904, { id: 904, name: "No slug", slug: "" });

    await runSync(catalog);

    expect(await slugsOf(10, 20, FILLER_BASE)).toEqual(["doom", "doom-2016", filler]);
    // 902 cannot take `doom-2016-902`: 903 holds it.
    expect(await slugsOf(901, 902, 903)).toEqual(["doom-901", "doom-2016-902-2", "doom-2016-902"]);
    expect(await slugsOf(904)).toEqual([`${filler}-904`]);
  });

  it("refuses two games IGDB returns under one slug, before any write", async () => {
    await upsertGames(db, [stagedRow({ igdbId: 10 })]);
    const before = await db.select().from(game);
    testStorageObjects.clear();
    const catalog = doomCatalog();
    catalog.games.set(20, { ...catalog.games.get(20)!, slug: "doom" });

    await expect(runSync(catalog)).rejects.toThrow(/duplicate slug "doom"/);

    expect(await db.select().from(game)).toEqual(before);
    expect([...testStorageObjects.keys()]).toEqual([]);
  });

  it("keeps an unchanged cover — no upload, no key churn", { timeout: 45_000 }, async () => {
    const catalog = doomCatalog();
    await runSync(catalog);
    const before = (await db.select().from(game)).find((row) => row.igdbId === 10);

    const second = await runSync(catalog);
    expect(second).toMatchObject({
      knownIds: GAMES_CATALOG_SIZE,
      newGames: 0,
      coversKept: 2,
      coversUploaded: 0,
    });

    const after = (await db.select().from(game)).find((row) => row.igdbId === 10);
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

      const row = (await db.select().from(game)).find((current) => current.igdbId === 10);
      expect(row?.coverMediaPath).toMatch(/^\/media\/games\/10-co9999\.[a-f0-9]{32}\.jpg$/);
      expect(row?.coverImageId).toBe("co9999");
      // The old object left WITH the commit, not before it.
      expect([...testStorageObjects.keys()].some((key) => key.startsWith("games/10-co1993."))).toBe(
        false,
      );
      expect([...testStorageObjects.keys()]).toContain(
        row?.coverMediaPath?.slice("/media/".length),
      );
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
      // `co404` is absent from covers — the transport answers 404.

      const second = await runSync(failing);
      expect(second.coversFailed).toBe(1);

      const row = (await db.select().from(game)).find((current) => current.igdbId === 10);
      expect(row?.coverImageId).toBe("co1993");
      expect(row?.coverMediaPath).toMatch(/^\/media\/games\/10-co1993\.[a-f0-9]{32}\.jpg$/);
    },
  );

  it(
    "never deletes a dropout: it keeps its row and its last-known rank, refreshed from IGDB",
    { timeout: 45_000 },
    async () => {
      const catalog = doomCatalog();
      await runSync(catalog);

      // Run 2: only igdb 20 is in the snapshot (padded with fillers to the
      // full size); 10 is a dropout but still hydratable (its id is known, so
      // the union re-hydrates it).
      const dropoutScan = snapshot([topEntry("20")], [20]);
      await runSync(dropoutScan);

      const rows = await db.select().from(game);
      // The dropout plus the filler's replacement: run 2's snapshot holds one
      // filler (9998) run 1 never saw, while dropout 10 survives beside it —
      // the catalog never shrinks (Q29).
      expect(rows).toHaveLength(GAMES_CATALOG_SIZE + 1);
      const dropout = rows.find((row) => row.igdbId === 10);
      // Last-known rank (2 from run 1) — not null, and not clamped to the new
      // snapshot's composition; ordering dropouts "by where they last placed"
      // (Q29) is exactly this column's meaning.
      expect(dropout?.popularityRank).toBe(2);
      expect(dropout?.name).toBe("DOOM");

      // Run 3: the dropout stops hydrating entirely — the row still survives,
      // verbatim, with its sticky key and last-known rank (Q29).
      const vanished: FakeTwitchOptions = {
        ...dropoutScan,
        games: new Map([...dropoutScan.games].filter(([id]) => id !== 10)),
      };
      await runSync(vanished);

      const survivor = (await db.select().from(game)).find((row) => row.igdbId === 10);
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
          {
            id: 71,
            name: "TBA Mystery",
            slug: "tba-mystery",
            hypes: 900,
            first_release_date: null,
          },
        ],
      ]),
    };
    const result = await runSync(options);

    expect(result.upcoming).toBe(2);
    const rows = await db.select().from(game);
    const byId = new Map(rows.map((row) => [row.igdbId, row]));
    expect(byId.get(70)).toMatchObject({ hypeCount: 4200, firstReleaseDate: future });
    expect(byId.get(71)).toMatchObject({ hypeCount: 900, firstReleaseDate: null });
    // Upcoming ids outside the Twitch snapshot carry no popularity rank.
    expect(byId.get(70)?.popularityRank).toBeNull();
  });
});

describe("addGameToCatalog", () => {
  const NOSTALE = 55220;

  /** The game the issue names, hydrated the way IGDB answers it. */
  function nostaleRow(): IgdbGameRow {
    return {
      id: NOSTALE,
      name: "Nos\u0000Tale",
      slug: "nostale",
      summary: " An anime\u0000-style MMORPG. ",
      first_release_date: Date.UTC(2007, 5, 29) / 1000,
      cover: { image_id: "co55220" },
      genres: [{ name: " RPG " }, { name: "" }, { name: "RPG" }],
      platforms: [{ abbreviation: "PC" }],
    };
  }

  async function runAdd(
    options: FakeTwitchOptions,
    igdbId = NOSTALE,
    storage = testStorage,
  ): Promise<AddGameResult> {
    return addGameToCatalog({
      db,
      storage,
      transport: fakeTwitch(options).transport,
      clientId: "client-id",
      clientSecret: "client-secret",
      igdbId,
      now: () => new Date("2026-09-17T00:00:00Z"),
      minRequestIntervalMs: 0,
    });
  }

  it("publishes the requested game beside verbatim incumbents, cover uploaded and intent consumed", async () => {
    await upsertGames(db, [
      stagedRow({ igdbId: 10, name: "DOOM", hashtagKey: "doom", popularityRank: 2 }),
    ]);
    testStorageObjects.clear();

    const result = await runAdd({
      top: [],
      games: new Map([[NOSTALE, nostaleRow()]]),
      covers: new Map([["co55220", JPEG]]),
    });

    expect(result).toEqual({
      status: "added",
      name: "NosTale",
      hashtagKey: "nostale",
      coverUploaded: true,
    });

    const rows = await db.select().from(game);
    expect(rows).toHaveLength(2);
    // The incumbent survives the publication unchanged apart from its restamp.
    expect(rows.find((row) => row.igdbId === 10)).toMatchObject({
      name: "DOOM",
      hashtagKey: "doom",
      popularityRank: 2,
      coverMediaPath: null,
    });
    expect(rows.find((row) => row.igdbId === NOSTALE)).toMatchObject({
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

    // The cover landed under one versioned games/ key, and publication
    // consumed its upload intent.
    const stored = [...testStorageObjects.entries()];
    expect(stored).toHaveLength(1);
    const [key, object] = stored[0];
    expect(key.startsWith(`games/${String(NOSTALE)}-co55220.`)).toBe(true);
    expect(object).toEqual({ contentType: "image/jpeg", bytes: JPEG });
    expect(await db.select().from(mediaIntent)).toEqual([]);
  });

  it("never stores half an emoji where a long summary is cut", async () => {
    const kept = `${"a".repeat(GAME_SUMMARY_MAX_LENGTH - 1)}😀`;
    const long = { ...nostaleRow(), summary: `${kept} and more`, cover: null };
    await runAdd({ top: [], games: new Map([[NOSTALE, long]]), covers: new Map() });

    const [stored] = await db.select({ summary: game.summary }).from(game);
    expect(stored?.summary).toBe(kept);
  });

  it("gives the added game its slug and moves the game that held it aside, once", async () => {
    const longest = "a".repeat(GAME_SLUG_MAX_LENGTH);
    await upsertGames(db, [
      stagedRow({ igdbId: 10, slug: "nostale" }),
      stagedRow({ igdbId: 11, slug: longest }),
    ]);

    await runAdd({
      top: [],
      games: new Map([[NOSTALE, nostaleRow()]]),
      covers: new Map([["co55220", JPEG]]),
    });
    expect(await slugsOf(NOSTALE, 10)).toEqual(["nostale", "nostale-10"]);

    // The next run leaves that game alone, and a moved slug still fits the page's address.
    await runAdd(
      { top: [], games: new Map([[77, { ...fillerGame(77), slug: longest }]]), covers: new Map() },
      77,
    );
    expect(await slugsOf(10, 77, 11)).toEqual(["nostale-10", longest, `${"a".repeat(117)}-11`]);
  });

  it("refuses an unknown igdb id and leaves the published catalog untouched", async () => {
    await upsertGames(db, [stagedRow({ igdbId: 10 })]);
    const before = await db.select().from(game);

    await expect(runAdd({ top: [], games: new Map(), covers: new Map() })).rejects.toBeInstanceOf(
      UnknownIgdbGameError,
    );

    expect(await db.select().from(game)).toEqual(before);
  });

  it("fails the run when the cover download fails, publishing nothing", async () => {
    await upsertGames(db, [stagedRow({ igdbId: 10 })]);
    const before = await db.select().from(game);
    testStorageObjects.clear();

    // The cover image id hydrates but the CDN has no bytes for it: unlike the
    // sync's per-game tolerance, a single-game add has no cover to keep.
    await expect(
      runAdd({ top: [], games: new Map([[NOSTALE, nostaleRow()]]), covers: new Map() }),
    ).rejects.toThrow();

    expect(await db.select().from(game)).toEqual(before);
    expect([...testStorageObjects.keys()]).toEqual([]);
  });

  it("is a no-op for a game the catalog already holds", async () => {
    await upsertGames(db, [stagedRow({ igdbId: NOSTALE, name: "NosTale" })]);
    const before = await db.select().from(game);

    const result = await runAdd({
      top: [],
      games: new Map([[NOSTALE, nostaleRow()]]),
      covers: new Map([["co55220", JPEG]]),
    });

    expect(result).toEqual({ status: "already-present", name: "NosTale" });
    expect(await db.select().from(game)).toEqual(before);
  });
});
