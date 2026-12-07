import { afterAll, beforeAll, expect, it } from "vitest";
import { db } from "./testing/runtime.js";
import { game as d1Game } from "@my-tuums/db/schema";
import { isNotNull } from "drizzle-orm";
import type { PgDatabase } from "@my-tuums/db";
import * as pg from "@my-tuums/db/schema";
import { createPgTestDatabase, type PgTestDatabase } from "@my-tuums/db/testing";
import { seedGamesFixture as d1Seed } from "./games-fixture.js";
import { seedGamesFixture as pgSeed } from "./games-fixture.js";

import { readFileSync } from "node:fs";
// SAFETY: the D1 answers are committed JSON captured from the D1 run before the
// D1 code was deleted; these helpers only re-shape that data for comparison.
type Json = string | number | boolean | null | Json[] | { [key: string]: Json };
function readFixture(name: string): Record<string, Json[]> {
  return JSON.parse(readFileSync(new URL(`./${name}`, import.meta.url), "utf8")) as Record<
    string,
    Json[]
  >;
}
const d1Fixture = readFixture("games-fixture.d1.json");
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

/** The committed fixture seeds the same catalog through both publishers. */
let pgDatabase: PgDatabase;

beforeAll(async () => {
  pgDatabase = db;
});
afterAll(async () => {});

function normalizeCover(path: string | null): string | null {
  return path === null ? null : path.replace(/\.([0-9a-f]{32})\.(jpg|png)$/u, ".<version>.$2");
}

it("seeds the same catalog without storage", async () => {
  const d1Result = (d1Next("games-fixture.test.ts:35") ?? null) as {
    coversUploaded: number;
  } | null;
  const pgResult = await pgSeed({ db: pgDatabase, storage: null });
  expect(norm(pgResult as unknown as Json)).toEqual(norm(d1Result));

  const d1Rows = (d1Next("games-fixture.test.ts:39") ?? []) as Json[];
  const pgRows = await pgDatabase.select().from(pg.game).orderBy(pg.game.igdbId);
  expect(pgRows.length).toBe(d1Rows.length);
  for (const [index, pageRow] of pgRows.entries()) {
    const row = d1Rows[index] as Record<string, Json>;
    expect({
      igdbId: pageRow.igdbId,
      slug: pageRow.slug,
      hashtagKey: pageRow.hashtagKey,
      name: pageRow.name,
      summary: pageRow.summary,
      coverImageId: pageRow.coverImageId ?? null,
      firstReleaseYear: pageRow.firstReleaseYear,
      genres: pageRow.genres,
      platforms: pageRow.platforms,
      popularityRank: pageRow.popularityRank,
      favoriteCount: pageRow.favoriteCount,
      hypeCount: pageRow.hypeCount,
      firstReleaseDate: pageRow.firstReleaseDate,
      cover: normalizeCover(pageRow.coverMediaPath),
    }).toEqual({
      igdbId: row.igdbId,
      slug: row.slug,
      hashtagKey: row.hashtagKey,
      name: row.name,
      summary: row.summary,
      coverImageId: row.coverImageId,
      firstReleaseYear: row.firstReleaseYear,
      genres: row.genres,
      platforms: row.platforms,
      popularityRank: row.popularityRank,
      favoriteCount: row.favoriteCount,
      hypeCount: row.hypeCount,
      firstReleaseDate: row.firstReleaseDate,
      cover: normalizeCover(row.coverMediaPath as string | null),
    });
  }
});

it("uploads one cover per fixture cover and consumes every intent", async () => {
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
  const d1Result = d1Next("games-fixture.test.ts:95") as Json;
  const d1Keys = (d1Next("games-fixture.test.ts:96") ?? []) as string[];
  keys.length = 0;
  const pgResult = await pgSeed({ db: pgDatabase, storage });
  expect(pgResult.coversUploaded).toBe(
    (d1Result as { coversUploaded: number } | null)?.coversUploaded,
  );
  expect(keys.length).toBe((d1Keys as string[] | null)?.length);
  expect(await pgDatabase.select().from(pg.mediaIntent)).toHaveLength(0);
  const pgCovers = await pgDatabase.select().from(pg.game);
  expect(pgCovers.every((row) => row.coverMediaPath !== null)).toBe(true);
});
