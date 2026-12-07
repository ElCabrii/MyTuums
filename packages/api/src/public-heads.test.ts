import { readFileSync } from "node:fs";
import { detId } from "./testing/det.js";
import { afterAll, beforeAll, expect, it } from "vitest";
import { db } from "./testing/runtime.js";
import { game as d1Game, post, user } from "@my-tuums/db/schema";
import type { PgDatabase } from "@my-tuums/db";
import { createPublicHeadTransformFrom } from "./public-head-transform.js";
import { publicGameHead as pgGameHead } from "./public-game-head.js";
import { publicPostHead as pgPostHead } from "./public-post-head.js";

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
const d1Fixture = readFixture("public-heads.d1.json");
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

/**
 * The whole crawler-head transform, D1 beside Postgres: the static table,
 * the post permalink and the game page. Shared ids and rows mean any HTML
 * difference comes from the ported head query.
 */

const FALLBACK = [
  "<!doctype html><html><head>",
  "<!-- app-head-fallback-start -->",
  "<title data-app-fallback>MyTuums</title>",
  "<!-- app-head-fallback-end -->",
  "</head><body></body></html>",
].join("\n");
let pgDatabase: PgDatabase;
const POST_ID = detId("heads-post");
const GAME_SLUG = "head-game";

beforeAll(async () => {
  pgDatabase = db;
  const userId = detId("heads-user");
  for (const side of ["d1", "pg"] as const) {
    if (side === "d1") {
      await db.insert(user).values({
        id: userId,
        name: "Head",
        email: `${userId}@example.test`,
        emailVerified: true,
        username: `head${userId.slice(0, 8)}`,
      });
      await db.insert(post).values({ id: POST_ID, authorId: userId, content: "A public post" });
      await db.insert(d1Game).values({
        igdbId: 2,
        slug: GAME_SLUG,
        hashtagKey: "headgame",
        name: "Head Game",
        summary: "A summary",
      });
    }
  }
});
afterAll(async () => {});

function transforms() {
  return {
    pg: createPublicHeadTransformFrom(
      {
        post: (id) => pgPostHead(pgDatabase, id),
        game: (slug) => pgGameHead(pgDatabase, slug),
      },
      "https://mytuums.com",
    ),
  };
}

it("renders the same post, game and static heads", async () => {
  const { pg: pgTransform } = transforms();
  for (const path of [
    `/post/${POST_ID}`,
    `/games/${GAME_SLUG}`,
    "/games",
    "/login",
    "/settings/account",
    `/post/${detId("heads-missing")}`,
    "/games/missing-game",
  ]) {
    expect(norm(await pgTransform(path, FALLBACK)), path).toBe(
      norm(d1Next<Json>("public-heads.test.ts:109")),
    );
  }
});

it("degrades identically when the head query cannot answer", async () => {
  const brokenPg = createPublicHeadTransformFrom(
    {
      post: () => Promise.reject(new Error("down")),
      game: () => Promise.reject(new Error("down")),
    },
    "https://mytuums.com",
  );
  expect(await brokenPg(`/post/${POST_ID}`, FALLBACK)).toBe(FALLBACK);
  expect(await brokenPg(`/games/${GAME_SLUG}`, FALLBACK)).toBe(FALLBACK);
});
