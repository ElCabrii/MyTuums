import { beforeEach, expect, it } from "vitest";
import { game, post, postRepost, user } from "@my-tuums/db/schema";
import { POST_PAGE_SIZE_MAX } from "./constants.js";
import { findGameTag, RARE_MATCH_LIMIT } from "./feed-rank.js";
import { listPosts, type PostListInput } from "./posts.js";
import { detId } from "./testing/det.js";
import { truncateAll } from "./testing/harness.js";
import { db } from "./testing/runtime.js";

/**
 * A feed names the posts it keeps to while they are few, and tests every row once they are many.
 * Both sides of the limit must answer the same feed.
 */

const NOW = new Date("2026-10-01T12:00:00.000Z");
const hoursAgo = (hours: number) => new Date(NOW.getTime() - hours * 3_600_000);
/** Past the 30 days a ranking looks back, so only its continuation serves it. */
const OLD = 24 * 40;

beforeEach(truncateAll);

const addUsers = (ids: string[]) =>
  db.insert(user).values(ids.map((id) => ({ id, name: id, email: `${id}@example.test` })));

/** Every item of the viewer's feed, over all its pages: the post, and who reposted it. */
async function readAll(input: PostListInput) {
  const items: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await listPosts(db, {
      ...input,
      viewerId: "viewer",
      cursor,
      limit: POST_PAGE_SIZE_MAX,
      now: NOW,
    });
    items.push(...page.items.map((item) => `${item.id} by ${item.repostedBy?.id ?? "author"}`));
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  return items;
}

it.each([{ feed: "discover", ranked: true } as const, { feed: "global" } as const])(
  `the $feed feed of a game is alike for ${RARE_MATCH_LIMIT} posts that may carry its tag and one more`,
  async (input) => {
    await addUsers(["viewer", "author"]);
    await db.insert(game).values({ igdbId: 1, slug: "doom", hashtagKey: "doom", name: "DOOM" });
    await db.insert(post).values([
      ...Array.from({ length: RARE_MATCH_LIMIT }, (_, index) => ({
        id: detId(`tagged-${index}`),
        authorId: "author",
        // One in ten is only in the index: the filter refuses it.
        content: index % 10 === 9 ? "x#doom" : index % 2 ? "again #DOOM!" : "#doom",
        createdAt: hoursAgo(index % 3 === 0 ? OLD + index : index),
      })),
      { id: detId("untagged"), authorId: "author", content: "doom", createdAt: hoursAgo(1) },
    ]);
    await db.insert(postRepost).values(
      ["tagged-3", "tagged-4", "tagged-9", "untagged"].map((name) => ({
        postId: detId(name),
        userId: "author",
        createdAt: hoursAgo(2),
      })),
    );
    const read = () => readAll({ ...input, gameSlug: "doom" });

    expect((await findGameTag(db, "doom"))?.taggedIds).toHaveLength(RARE_MATCH_LIMIT);
    const atLimit = await read();
    expect(new Set(atLimit.map((item) => item.split(" ")[0])).size).toBe(RARE_MATCH_LIMIT * 0.9);

    await db.insert(post).values({
      id: detId("deleted"),
      authorId: "author",
      content: "#doom",
      createdAt: hoursAgo(1),
      deletedAt: NOW,
    });
    expect((await findGameTag(db, "doom"))?.taggedIds).toBeNull();
    expect(await read()).toEqual(atLimit);
  },
);
