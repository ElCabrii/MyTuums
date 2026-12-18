import { beforeAll, expect, it } from "vitest";
import { game, post, user } from "@my-tuums/db/schema";
import { createPublicHeadTransformFrom } from "./public-head-transform.js";
import { publicGameHead } from "./public-game-head.js";
import { publicPostHead } from "./public-post-head.js";
import { detId } from "./testing/det.js";
import { db } from "./testing/runtime.js";

const fallback =
  "<!doctype html><html><head>\n<!-- app-head-fallback-start -->\n<title data-app-fallback>MyTuums</title>\n<!-- app-head-fallback-end -->\n</head><body></body></html>";
const postId = detId("heads-post");

beforeAll(async () => {
  const userId = detId("heads-user");
  await db.insert(user).values({
    id: userId,
    name: "Head",
    email: `${userId}@example.test`,
    emailVerified: true,
    username: `head${userId.slice(0, 8)}`,
  });
  await db.insert(post).values({ id: postId, authorId: userId, content: "A public post" });
  await db.insert(game).values({
    igdbId: 2,
    slug: "head-game",
    hashtagKey: "headgame",
    name: "Head Game",
    summary: "A summary",
  });
});

it("renders post, game and static heads and leaves unknown pages alone", async () => {
  const transform = createPublicHeadTransformFrom(
    {
      post: (id) => publicPostHead(db, id),
      game: (slug) => publicGameHead(db, slug),
    },
    "https://mytuums.com",
  );
  expect(await transform(`/post/${postId}`, fallback)).toContain(
    "<title data-app-fallback>A public post - MyTuums</title>",
  );
  expect(await transform("/games/head-game", fallback)).toContain(
    "<title data-app-fallback>Head Game - MyTuums</title>",
  );
  expect(await transform("/games", fallback)).toContain(
    "<title data-app-fallback>Games - MyTuums</title>",
  );
  expect(await transform("/settings/account", fallback)).toBe(fallback);
  expect(await transform(`/post/${detId("heads-missing")}`, fallback)).toBe(fallback);
  expect(await transform("/games/missing-game", fallback)).toBe(fallback);
});

it("falls back when the head query fails", async () => {
  const transform = createPublicHeadTransformFrom(
    {
      post: () => Promise.reject(new Error("down")),
      game: () => Promise.reject(new Error("down")),
    },
    "https://mytuums.com",
  );
  expect(await transform(`/post/${postId}`, fallback)).toBe(fallback);
  expect(await transform("/games/head-game", fallback)).toBe(fallback);
});
