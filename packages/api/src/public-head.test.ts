import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
const d1Fixture: Record<string, unknown[]> = JSON.parse(
  readFileSync(new URL("./public-head.d1.json", import.meta.url), "utf8"),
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

import { createPgDatabase, type PgDatabase } from "@my-tuums/db";
import * as pg from "@my-tuums/db/schema";
import { createPgTestDatabase, type PgTestDatabase } from "@my-tuums/db/testing";
import { publicGameHead as pgGameHead } from "./public-game-head.js";
import { publicPostHead as pgPostHead } from "./public-post-head.js";

/**
 * The two crawler heads D1 and Postgres must agree on: post excerpt/image and
 * game name/summary/cover, plus the not-found answer. The tests share ids and
 * rows so only the ported query can differ.
 */

let pgDb: PgTestDatabase;
let pgDatabase: PgDatabase;

const GAME_SLUG = "doom-2016";
const POST_ID = randomUUID();
const IMAGE_PATH = `/media/posts/head/${randomUUID()}/${randomUUID()}.png`;

beforeAll(async () => {
  pgDb = await createPgTestDatabase();
  pgDatabase = createPgDatabase(pgDb.pool);

  const userId = randomUUID();
  await pgDatabase.insert(pg.user).values({
    id: userId,
    name: "Head Tester",
    email: `${userId}@example.test`,
    emailVerified: true,
    username: `head${userId.slice(0, 8)}`,
  });
  await pgDatabase.insert(pg.post).values({
    id: POST_ID,
    authorId: userId,
    content: "A post headline with enough words to make an excerpt",
  });
  await pgDatabase.insert(pg.postAttachment).values({
    id: randomUUID(),
    postId: POST_ID,
    position: 0,
    mediaPath: IMAGE_PATH,
    contentType: "image/png",
    byteSize: 10,
    width: 2,
    height: 2,
  });
  await pgDatabase.insert(pg.game).values({
    igdbId: 1,
    slug: GAME_SLUG,
    hashtagKey: "doom2016",
    name: "DOOM",
    summary: "  Rip and   tear\nthrough Mars. ",
    coverMediaPath: "/media/games/1-cover.jpg",
  });
});
afterAll(async () => {
  await pgDb.drop();
});

it("matches the public post head", async () => {
  expect(await pgPostHead(pgDatabase, POST_ID)).toEqual(d1Answer("post"));
  expect(await pgPostHead(pgDatabase, randomUUID())).toBeNull();
  expect(await pgPostHead(pgDatabase, "\u0000")).toBeNull();
});

it("matches the public game head", async () => {
  expect(await pgGameHead(pgDatabase, GAME_SLUG)).toEqual(d1Answer("game"));
  expect(await pgGameHead(pgDatabase, "missing-game")).toBeNull();
  expect(await pgGameHead(pgDatabase, "\u0000")).toBeNull();
});
