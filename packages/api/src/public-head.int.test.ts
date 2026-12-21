import { beforeAll, expect, it } from "vitest";
import { game, post, postAttachment, user } from "@my-tuums/db/schema";
import { publicGameHead } from "./public-game-head.js";
import { publicPostHead } from "./public-post-head.js";
import { detId } from "./testing/det.js";
import { db } from "./testing/runtime.js";

const postId = detId("head-post");
const imagePath = `/media/posts/head/${detId("head-image-1")}/${detId("head-image-2")}.png`;

beforeAll(async () => {
  const userId = detId("head-user");
  await db.insert(user).values({
    id: userId,
    name: "Head Tester",
    email: `${userId}@example.test`,
    emailVerified: true,
    username: `head${userId.slice(0, 8)}`,
  });
  await db.insert(post).values({
    id: postId,
    authorId: userId,
    content: "A post headline with enough words to make an excerpt",
  });
  await db.insert(postAttachment).values({
    id: detId("head-attachment"),
    postId,
    position: 0,
    mediaPath: imagePath,
    contentType: "image/png",
    byteSize: 10,
    width: 2,
    height: 2,
  });
  await db.insert(game).values({
    igdbId: 1,
    slug: "doom-2016",
    hashtagKey: "doom2016",
    name: "DOOM",
    summary: "  Rip and   tear\nthrough Mars. ",
    coverMediaPath: "/media/games/1-cover.jpg",
  });
});

it("returns public post metadata and handles missing ids", async () => {
  expect(await publicPostHead(db, postId)).toEqual({
    title: "A post headline with enough words to make an excerpt",
    description: "A post headline with enough words to make an excerpt",
    imagePath: `${imagePath}.w1280.webp`,
  });
  expect(await publicPostHead(db, detId("head-missing"))).toBeNull();
  expect(await publicPostHead(db, "\u0000")).toBeNull();
});

it("returns public game metadata and handles missing slugs", async () => {
  expect(await publicGameHead(db, "doom-2016")).toEqual({
    title: "DOOM",
    description: "Rip and tear through Mars.",
    imagePath: "/media/games/1-cover.jpg.w640.webp",
  });
  expect(await publicGameHead(db, "missing-game")).toBeNull();
  expect(await publicGameHead(db, "\u0000")).toBeNull();
});
