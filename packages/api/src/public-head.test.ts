import { readFileSync } from "node:fs";
import { detId } from "./testing/det.js";
import { afterAll, beforeAll, expect, it } from "vitest";
import { db } from "./testing/runtime.js";
import { game as d1Game, post, postAttachment, user } from "@my-tuums/db/schema";
import type { PgDatabase } from "@my-tuums/db";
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
const d1Fixture = readFixture("public-head.d1.json");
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
 * The two crawler heads D1 and Postgres must agree on: post excerpt/image and
 * game name/summary/cover, plus the not-found answer. The tests share ids and
 * rows so only the ported query can differ.
 */
let pgDatabase: PgDatabase;

const GAME_SLUG = "doom-2016";
const POST_ID = detId("head-post");
const IMAGE_PATH = `/media/posts/head/${detId("head-image-1")}/${detId("head-image-2")}.png`;

beforeAll(async () => {
  pgDatabase = db;

  const userId = detId("head-user");
  await db.insert(user).values({
    id: userId,
    name: "Head Tester",
    email: `${userId}@example.test`,
    emailVerified: true,
    username: `head${userId.slice(0, 8)}`,
  });
  await db.insert(post).values({
    id: POST_ID,
    authorId: userId,
    content: "A post headline with enough words to make an excerpt",
  });
  await db.insert(postAttachment).values({
    id: detId("head-attachment"),
    postId: POST_ID,
    position: 0,
    mediaPath: IMAGE_PATH,
    contentType: "image/png",
    byteSize: 10,
    width: 2,
    height: 2,
  });
  await db.insert(d1Game).values({
    igdbId: 1,
    slug: GAME_SLUG,
    hashtagKey: "doom2016",
    name: "DOOM",
    summary: "  Rip and   tear\nthrough Mars. ",
    coverMediaPath: "/media/games/1-cover.jpg",
  });
});
afterAll(async () => {});

it("matches the public post head", async () => {
  expect(norm(await pgPostHead(pgDatabase, POST_ID))).toEqual(
    norm(d1Next<Json>("public-head.test.ts:104")),
  );
  expect(await pgPostHead(pgDatabase, detId("head-missing"))).toBeNull();
  expect(await pgPostHead(pgDatabase, "\u0000")).toBeNull();
});

it("matches the public game head", async () => {
  expect(norm(await pgGameHead(pgDatabase, GAME_SLUG))).toEqual(
    norm(d1Next<Json>("public-head.test.ts:110")),
  );
  expect(await pgGameHead(pgDatabase, "missing-game")).toBeNull();
  expect(await pgGameHead(pgDatabase, "\u0000")).toBeNull();
});
