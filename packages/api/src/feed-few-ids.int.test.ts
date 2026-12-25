import { beforeEach, expect, it } from "vitest";
import { follow, game, post, postRepost, user } from "@my-tuums/db/schema";
import { POST_PAGE_SIZE_MAX } from "./constants.js";
import {
  buildRankSnapshot,
  FEW_FOLLOWED_CHRONOLOGICAL,
  FEW_FOLLOWED_RANKED,
  findGameTag,
  RARE_MATCH_LIMIT,
  readFollowedIds,
} from "./feed-rank.js";
import { listPosts, type PostListInput } from "./posts.js";
import { detId } from "./testing/det.js";
import { truncateAll } from "./testing/harness.js";
import { db } from "./testing/runtime.js";

/**
 * A feed names the accounts or posts it keeps to while they are few, and tests every row once they
 * are many. Both sides of each limit must answer the same feed.
 */

const NOW = new Date("2026-10-01T12:00:00.000Z");
const hoursAgo = (hours: number) => new Date(NOW.getTime() - hours * 3_600_000);
/** Past the 30 days a ranking looks back, so only its continuation serves it. */
const OLD = 24 * 40;

beforeEach(truncateAll);

const addUsers = (ids: string[]) =>
  db.insert(user).values(ids.map((id) => ({ id, name: id, email: `${id}@example.test` })));

const followAll = (ids: string[]) =>
  db.insert(follow).values(ids.map((id) => ({ followerId: "viewer", followingId: id })));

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

it.each([
  { ranked: true, few: FEW_FOLLOWED_RANKED },
  { ranked: false, few: FEW_FOLLOWED_CHRONOLOGICAL },
])(
  "Following (ranked: $ranked) is right for nobody followed, and alike for $few accounts and one more",
  async ({ ranked, few }) => {
    const silent = Array.from({ length: few }, (_, index) => `silent-${index}`);
    await addUsers(["viewer", "friend", "stranger", ...silent]);
    await db.insert(post).values(
      ["viewer", "friend", "stranger"].flatMap((authorId) =>
        [1, OLD].map((hours) => ({
          id: `${authorId}-${hours}`,
          authorId,
          content: "a post",
          createdAt: hoursAgo(hours),
        })),
      ),
    );
    await db.insert(postRepost).values([
      { postId: "stranger-1", userId: "friend", createdAt: hoursAgo(0.5) },
      { postId: `stranger-${OLD}`, userId: "viewer", createdAt: hoursAgo(OLD - 1) },
      { postId: "friend-1", userId: "stranger", createdAt: hoursAgo(0.5) },
    ]);
    const read = () => readAll({ feed: "following", ranked });
    const followedIds = async () => {
      if (!ranked) return readFollowedIds(db, "viewer");
      const filters = { q: undefined, gameSlug: undefined, now: NOW };
      return (await buildRankSnapshot(db, { viewerId: "viewer", scope: "following", ...filters }))
        .followedIds;
    };

    const own = ["viewer-1 by author", `viewer-${OLD} by author`, `stranger-${OLD} by viewer`];
    expect(await followedIds()).toEqual(["viewer"]);
    expect((await read()).sort()).toEqual([...own].sort());

    await followAll(["friend", ...silent.slice(1)]);
    expect(await followedIds()).toHaveLength(few + 1);
    const atLimit = await read();
    expect([...atLimit].sort()).toEqual(
      [...own, "friend-1 by author", `friend-${OLD} by author`, "stranger-1 by friend"].sort(),
    );

    await followAll([silent[0]]);
    expect(await followedIds()).toBeNull();
    expect(await read()).toEqual(atLimit);
  },
);

it.each([{ feed: "discover", ranked: true } as const, { feed: "global" } as const])(
  `the $feed feed of a game is alike for ${RARE_MATCH_LIMIT} posts that may carry its tag and one more`,
  async (input) => {
    await addUsers(["viewer", "author", "reposter"]);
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
        userId: "reposter",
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
