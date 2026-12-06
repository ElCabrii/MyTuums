import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createDatabase } from "@my-tuums/db";
import { createTestDatabase } from "@my-tuums/db/testing/d1";
import { game as d1Game, post, postAttachment, user } from "@my-tuums/db/schema";
import { createPgDatabase, type PgDatabase } from "@my-tuums/db/pg";
import * as pg from "@my-tuums/db/pg/schema";
import { createPgTestDatabase, type PgTestDatabase } from "@my-tuums/db/pg/testing";
import { publicGameHead as d1GameHead } from "../public-game-head.js";
import { publicPostHead as d1PostHead } from "../public-post-head.js";
import { publicGameHead as pgGameHead } from "./public-game-head.js";
import { publicPostHead as pgPostHead } from "./public-post-head.js";

/**
 * The two crawler heads D1 and Postgres must agree on: post excerpt/image and
 * game name/summary/cover, plus the not-found answer. The tests share ids and
 * rows so only the ported query can differ.
 */

let d1Runtime: Awaited<ReturnType<typeof createTestDatabase>>;
let d1: ReturnType<typeof createDatabase>;
let pgDb: PgTestDatabase;
let pgDatabase: PgDatabase;

const GAME_SLUG = "doom-2016";
const POST_ID = randomUUID();
const IMAGE_PATH = `/media/posts/head/${randomUUID()}/${randomUUID()}.png`;

beforeAll(async () => {
  d1Runtime = await createTestDatabase();
  d1 = d1Runtime.db;
  pgDb = await createPgTestDatabase();
  pgDatabase = createPgDatabase(pgDb.pool);

  const userId = randomUUID();
  await d1.insert(user).values({
    id: userId,
    name: "Head Tester",
    email: `${userId}@example.test`,
    emailVerified: true,
    username: `head${userId.slice(0, 8)}`,
  });
  await pgDatabase.insert(pg.user).values({
    id: userId,
    name: "Head Tester",
    email: `${userId}@example.test`,
    emailVerified: true,
    username: `head${userId.slice(0, 8)}`,
  });
  await d1.insert(post).values({
    id: POST_ID,
    authorId: userId,
    content: "A post headline with enough words to make an excerpt",
  });
  await pgDatabase.insert(pg.post).values({
    id: POST_ID,
    authorId: userId,
    content: "A post headline with enough words to make an excerpt",
  });
  await d1.insert(postAttachment).values({
    id: randomUUID(),
    postId: POST_ID,
    position: 0,
    mediaPath: IMAGE_PATH,
    contentType: "image/png",
    byteSize: 10,
    width: 2,
    height: 2,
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
  await d1.insert(d1Game).values({
    igdbId: 1,
    slug: GAME_SLUG,
    hashtagKey: "doom2016",
    name: "DOOM",
    summary: "  Rip and   tear\nthrough Mars. ",
    coverMediaPath: "/media/games/1-cover.jpg",
    lastSyncedAt: new Date(),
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
  await d1Runtime.dispose();
});

it("matches the public post head", async () => {
  expect(await pgPostHead(pgDatabase, POST_ID)).toEqual(await d1PostHead(d1, POST_ID));
  expect(await pgPostHead(pgDatabase, randomUUID())).toBeNull();
  expect(await pgPostHead(pgDatabase, "\u0000")).toBeNull();
});

it("matches the public game head", async () => {
  expect(await pgGameHead(pgDatabase, GAME_SLUG)).toEqual(await d1GameHead(d1, GAME_SLUG));
  expect(await pgGameHead(pgDatabase, "missing-game")).toBeNull();
  expect(await pgGameHead(pgDatabase, "\u0000")).toBeNull();
});
