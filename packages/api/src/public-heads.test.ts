import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
const d1Fixture: Record<string, unknown[]> = JSON.parse(
  readFileSync(new URL("./public-heads.d1.json", import.meta.url), "utf8"),
);
const d1Queues = new Map<string, unknown[]>();
function d1Answer(key: string): unknown {
  let queue = d1Queues.get(key);
  if (!queue) {
    queue = d1Fixture[key] ?? [];
    d1Queues.set(key, queue);
  }
  const value = queue.shift();
  if (value === undefined) throw new Error(`fixture ${key} exhausted`);
  return value;
}

import { afterAll, beforeAll, expect, it } from "vitest";
import { game as user } from "@my-tuums/db/schema";
import { createPgDatabase, type PgDatabase } from "@my-tuums/db";
import * as pg from "@my-tuums/db/schema";
import { createPgTestDatabase, type PgTestDatabase } from "@my-tuums/db/testing";
import { createPublicHeadTransformFrom } from "./public-head-transform.js";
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

let pgDb: PgTestDatabase;
let pgDatabase: PgDatabase;
const POST_ID = randomUUID();
const GAME_SLUG = "head-game";

beforeAll(async () => {
  pgDb = await createPgTestDatabase();
  pgDatabase = createPgDatabase(pgDb.pool);
  const userId = randomUUID();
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
});
afterAll(async () => {
  await pgDb.drop();
});

function transforms() {
  return {
    d1: createPublicHeadTransformFrom(
      {
        // SAFETY: the cast only adapts the Postgres item union to the cache's page shape; values pass through unchanged.
        post: (id) => d1Answer(`post:${id}`) as ReturnType<typeof pgPostHead>,
        // SAFETY: the cast only adapts the Postgres item union to the cache's page shape; values pass through unchanged.
        game: (slug) => d1Answer(`game:${slug}`) as ReturnType<typeof pgGameHead>,
      },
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
  const { pg: pgTransform } = transforms();
  for (const path of [
    `/post/${POST_ID}`,
    `/games/${GAME_SLUG}`,
    "/games",
    "/login",
    "/settings/account",
    `/post/${randomUUID()}`,
    "/games/missing-game",
  ]) {
    expect(await pgTransform(path, FALLBACK), path).toBe(d1Answer(`transform:${path}`));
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
