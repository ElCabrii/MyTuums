import { afterAll, beforeAll, expect, it } from "vitest";
import { closeDb, db } from "./testing/runtime.js";
import { createTestUser, truncateAll, type TestUser } from "./testing/harness.js";
import { post, postRepost } from "@my-tuums/db/schema";
import { buildRankSnapshot, type RankObservedEntry } from "./feed-rank.js";

/**
 * A repost-sourced original's reply count: the correlated count is interpolated
 * into raw SQL, so its outer post id must not be shadowed by the `post as
 * reply` alias's own `id`, which once reported 0 for every amplified post; the derived
 * table now exposes a name no inner table carries.
 */

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = new Date("2026-10-01T12:00:00.000Z");

let viewer: TestUser;
let author: TestUser;
let rootId = "";

beforeAll(async () => {
  await truncateAll();
  viewer = await createTestUser({ username: "reply-count-viewer" });
  author = await createTestUser({ username: "reply-count-author" });
  const reposter = await createTestUser({ username: "reply-count-reposter" });
  const [root] = await db
    .insert(post)
    .values({
      authorId: author.id,
      content: "reply count root",
      createdAt: new Date(NOW.getTime() - 40 * DAY),
    })
    .returning({ id: post.id });
  if (!root) throw new Error("no root");
  rootId = root.id;
  await db.insert(post).values([
    {
      authorId: viewer.id,
      content: "reply count one",
      parentId: rootId,
      createdAt: new Date(NOW.getTime() - 39 * DAY),
    },
    {
      authorId: reposter.id,
      content: "reply count two",
      parentId: rootId,
      createdAt: new Date(NOW.getTime() - 38 * DAY),
    },
  ]);
  await db
    .insert(postRepost)
    .values({ postId: rootId, userId: reposter.id, createdAt: new Date(NOW.getTime() - HOUR) });
});

afterAll(async () => {
  await truncateAll();
  await closeDb();
});

it("counts the replies on a repost-sourced original", async () => {
  const observed: RankObservedEntry[] = [];
  await buildRankSnapshot(db, {
    viewerId: viewer.id,
    scope: "global",
    q: undefined,
    gameSlug: undefined,
    now: NOW,
    observe: (entries) => observed.push(...entries),
  });
  const entry = observed.find((candidate) => candidate.postId === rootId);
  expect(entry?.features.replyCount).toBe(2);
  expect(entry?.features.repostCount).toBe(1);
}, 120_000);
