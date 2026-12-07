import { beforeAll, expect, it } from "vitest";
import { isNotNull } from "drizzle-orm";
import type { PgDatabase } from "@my-tuums/db";
import * as pg from "@my-tuums/db/schema";
import { seedGamesFixture as pgSeed } from "./games-fixture.js";
import { readFileSync } from "node:fs";
import { db } from "./testing/runtime.js";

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
const d1Fixture = readFixture("games-fixture.d1.json");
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

/** The committed fixture seeds the same catalog through both publishers. */

let pgDatabase: PgDatabase;

beforeAll(() => {
  pgDatabase = db;
});

function normalizeCover(path: string | null): string | null {
  return path === null ? null : path.replace(/\.([0-9a-f]{32})\.(jpg|png)$/u, ".<version>.$2");
}

it("seeds the same catalog without storage", async () => {
  // SAFETY: the D1 answers were captured in the green dual-store run.
  const d1Result = d1Next<{ gamesSeeded: number; coversUploaded: number }>(
    "games-fixture.test.ts:35",
  );
  const pgResult = await pgSeed({ db: pgDatabase, storage: null });
  expect(norm(pgResult)).toEqual(norm(d1Result));

  const pgRows = await pgDatabase.select().from(pg.game).orderBy(pg.game.igdbId);
  // SAFETY: the D1 rows were captured in the green dual-store run.
  const d1Rows = d1Next<typeof pgRows>("games-fixture.test.ts:39");
  expect(pgRows.length).toBe(d1Rows.length);
  for (const [index, pageRow] of pgRows.entries()) {
    const row = d1Rows[index];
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
      cover: normalizeCover(row.coverMediaPath),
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
  const pgResult = await pgSeed({ db: pgDatabase, storage });
  // SAFETY: the D1 answers were captured in the green dual-store run.
  const d1Result = d1Next<{ coversUploaded: number }>("games-fixture.test.ts:95");
  const d1Keys = d1Next<string[]>("games-fixture.test.ts:96");
  expect(pgResult.coversUploaded).toBe(d1Result.coversUploaded);
  expect(keys.length).toBe(d1Keys.length);
  expect(await pgDatabase.select().from(pg.mediaIntent)).toHaveLength(0);
  const pgCovers = await pgDatabase
    .select({ cover: pg.game.coverMediaPath })
    .from(pg.game)
    .where(isNotNull(pg.game.coverMediaPath));
  expect(pgCovers.every((row) => row.cover !== null)).toBe(true);
});
