import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createDatabase } from "@my-tuums/db";
import { createTestDatabase } from "@my-tuums/db/testing/d1";
import { game as d1Game, post, user } from "@my-tuums/db/schema";
import { createPgDatabase, type PgDatabase } from "@my-tuums/db/pg";
import * as pg from "@my-tuums/db/pg/schema";
import { createPgTestDatabase, type PgTestDatabase } from "@my-tuums/db/pg/testing";
import { createPublicHeadTransformFrom } from "../public-head-transform.js";
import { publicGameHead as d1GameHead } from "../public-game-head.js";
import { publicPostHead as d1PostHead } from "../public-post-head.js";
import { publicGameHead as pgGameHead } from "./public-game-head.js";
import { publicPostHead as pgPostHead } from "./public-post-head.js";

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

let d1Runtime: Awaited<ReturnType<typeof createTestDatabase>>;
let d1: ReturnType<typeof createDatabase>;
let pgDb: PgTestDatabase;
let pgDatabase: PgDatabase;
const POST_ID = randomUUID();
const GAME_SLUG = "head-game";

beforeAll(async () => {
  d1Runtime = await createTestDatabase();
  d1 = d1Runtime.db;
  pgDb = await createPgTestDatabase();
  pgDatabase = createPgDatabase(pgDb.pool);
  const userId = randomUUID();
  for (const side of ["d1", "pg"] as const) {
    if (side === "d1") {
      await d1.insert(user).values({
        id: userId,
        name: "Head",
        email: `${userId}@example.test`,
        emailVerified: true,
        username: `head${userId.slice(0, 8)}`,
      });
      await d1.insert(post).values({ id: POST_ID, authorId: userId, content: "A public post" });
      await d1.insert(d1Game).values({
        igdbId: 2,
        slug: GAME_SLUG,
        hashtagKey: "headgame",
        name: "Head Game",
        summary: "A summary",
        lastSyncedAt: new Date(),
      });
    } else {
      await pgDatabase.insert(pg.user).values({
        id: userId,
        name: "Head",
        email: `${userId}@example.test`,
        emailVerified: true,
        username: `head${userId.slice(0, 8)}`,
      });
      await pgDatabase.insert(pg.post).values({
        id: POST_ID,
        authorId: userId,
        content: "A public post",
      });
      await pgDatabase.insert(pg.game).values({
        igdbId: 2,
        slug: GAME_SLUG,
        hashtagKey: "headgame",
        name: "Head Game",
        summary: "A summary",
      });
    }
  }
});
afterAll(async () => {
  await pgDb.drop();
  await d1Runtime.dispose();
});

function transforms() {
  return {
    d1: createPublicHeadTransformFrom(
      { post: (id) => d1PostHead(d1, id), game: (slug) => d1GameHead(d1, slug) },
      "https://mytuums.com",
    ),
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
  const { d1: d1Transform, pg: pgTransform } = transforms();
  for (const path of [
    `/post/${POST_ID}`,
    `/games/${GAME_SLUG}`,
    "/games",
    "/login",
    "/settings/account",
    `/post/${randomUUID()}`,
    "/games/missing-game",
  ]) {
    expect(await pgTransform(path, FALLBACK), path).toBe(await d1Transform(path, FALLBACK));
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
