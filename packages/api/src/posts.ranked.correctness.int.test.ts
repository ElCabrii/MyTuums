import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { beforeAll, expect, it } from "vitest";
import { follow, post, postRepost, user, userBlock, game } from "@my-tuums/db/schema";
import { db } from "./testing/runtime.js";
import { createTestUser, truncateAll, type TestUser } from "./testing/harness.js";
import {
  buildRankSnapshot,
  rankContinuation,
  type LoadedRankSnapshot,
  type RankObservedEntry,
  type RankScope,
} from "./feed-rank.js";
import { FEED_RANK_POOL_LIMIT } from "./constants.js";

/**
 * The correctness cases a fenced candidate or continuation query gets wrong:
 * a followed feed behind 1,200 newer stranger posts, a continuation with
 * repeated repost events, one viral post with 2,300 reposts, a game filter
 * whose matches sit behind a fence page of noise, and 1,100 newer posts by
 * authors who blocked the viewer.
 */

const NOW = new Date("2026-10-01T12:00:00.000Z");
const HOUR = 3_600_000;
const DAY = 86_400_000;

let viewer: TestUser;
let author: TestUser;
let stranger: TestUser;
let otherAuthor: TestUser;

/** Rows per seed statement, well under Postgres's 65,535-parameter ceiling. */
const BATCH = 1_000;

async function insertBulkUsers(ids: readonly string[]): Promise<void> {
  for (let offset = 0; offset < ids.length; offset += BATCH) {
    const slice = ids.slice(offset, offset + BATCH);
    await db.insert(user).values(
      slice.map((id) => ({
        id,
        name: id,
        email: `${id}@example.test`,
        emailVerified: true,
      })),
    );
  }
}

interface SeedPost {
  id: string;
  authorId: string;
  content: string;
  createdAt: Date;
}

async function insertPosts(rows: readonly SeedPost[]): Promise<void> {
  for (let offset = 0; offset < rows.length; offset += BATCH) {
    const slice = rows.slice(offset, offset + BATCH);
    await db.insert(post).values(slice);
  }
}

interface SeedRepost {
  postId: string;
  userId: string;
  createdAt: Date;
}

async function insertReposts(rows: readonly SeedRepost[]): Promise<void> {
  for (let offset = 0; offset < rows.length; offset += BATCH) {
    const slice = rows.slice(offset, offset + BATCH);
    await db.insert(postRepost).values(slice).onConflictDoNothing();
  }
}

async function followUser(fromId: string, toId: string): Promise<void> {
  await db.insert(follow).values({ followerId: fromId, followingId: toId }).onConflictDoNothing();
}

beforeAll(async () => {
  await truncateAll();
  viewer = await createTestUser({ username: "correct-viewer" });
  author = await createTestUser({ username: "correct-author" });
  stranger = await createTestUser({ username: "correct-stranger" });
  otherAuthor = await createTestUser({ username: "correct-other" });
});

/**
 * Bulk seeds outrun autovacuum, and on never-analyzed tables the planner
 * expects one row and nests loops over every other. A live database has
 * statistics, so give these cases theirs.
 */
async function analyzeSeeds(): Promise<void> {
  await db.execute(sql`analyze`);
}

async function buildCount(
  viewerId: string,
  scope: RankScope,
  q: string | undefined,
  gameSlug: string | undefined,
): Promise<number> {
  const built = await buildRankSnapshot(db, { viewerId, scope, q, gameSlug, now: NOW });
  return built.items.length;
}

it("keeps the posts of the current hour, which all score the same, newest first", async () => {
  const q = "case-tie";
  const authors = await Promise.all([createTestUser(), createTestUser(), createTestUser()]);
  // The ids go up with the time, so an order by id would put the oldest first.
  await insertPosts(
    authors.map(({ id }, index) => ({
      id: `${q}-${index}`,
      authorId: id,
      content: q,
      createdAt: new Date(NOW.getTime() + (index + 1) * 60_000),
    })),
  );
  const built = await buildRankSnapshot(db, {
    viewerId: viewer.id,
    scope: "global",
    q,
    gameSlug: undefined,
    now: new Date(NOW.getTime() + HOUR / 2),
  });
  expect(built.items.map((item) => item.postId)).toEqual([`${q}-2`, `${q}-1`, `${q}-0`]);
});

it("Following reaches the followed posts behind 1,200 newer stranger posts", async () => {
  const q = "case-a";
  await followUser(viewer.id, author.id);
  const strangerPosts: SeedPost[] = Array.from({ length: 1_200 }, (_, index) => ({
    id: `case-a-stranger-${index}`,
    authorId: stranger.id,
    content: `${q} stranger ${index}`,
    createdAt: new Date(NOW.getTime() - (1_200 - index) * 60_000),
  }));
  const followedPosts: SeedPost[] = Array.from({ length: 30 }, (_, index) => ({
    id: `case-a-followed-${index}`,
    authorId: author.id,
    content: `${q} followed ${index}`,
    createdAt: new Date(NOW.getTime() - (index + 21) * HOUR),
  }));
  await insertPosts([...strangerPosts, ...followedPosts]);
  await analyzeSeeds();
  expect(await buildCount(viewer.id, "following", q, undefined)).toBe(30);
}, 180_000);

// More posts than the candidate pool holds: a walk fenced on the pool could not
// return them all.
const WALKED_POSTS = FEED_RANK_POOL_LIMIT + 30;

it(`the continuation walks ${WALKED_POSTS} posts with no repeats at page sizes 5 and 20`, async () => {
  const q = "case-b";
  const reposters = Array.from({ length: 3 }, (_, index) => `case-b-reposter-${index}`);
  await insertBulkUsers(reposters);
  await followUser(viewer.id, author.id);
  const posts: SeedPost[] = Array.from({ length: WALKED_POSTS }, (_, index) => ({
    id: `case-b-post-${index}`,
    authorId: author.id,
    content: `${q} old ${index}`,
    createdAt: new Date(NOW.getTime() - 40 * DAY - index * 1000),
  }));
  const reposts: SeedRepost[] = [];
  posts.forEach((seeded, index) => {
    for (const [offset, reposter] of reposters.entries()) {
      reposts.push({
        postId: seeded.id,
        userId: reposter,
        // Two posts share each newest repost time, so the post id decides between
        // them. Older reposts run in the opposite order: ranking by one shows.
        createdAt: new Date(
          NOW.getTime() -
            (Math.floor(index / 2) * 20 + offset * (WALKED_POSTS - index) * 100) * 1000,
        ),
      });
    }
  });
  await insertPosts(posts);
  await insertReposts(reposts);
  await analyzeSeeds();

  const snapshot = (scope: RankScope): LoadedRankSnapshot => ({
    id: randomUUID(),
    createdAt: NOW,
    scope,
    q,
    gameSlug: null,
    gameHashtagKey: null,
    items: [],
    hasInterests: false,
    expiresAt: new Date(NOW.getTime() + HOUR),
    followedIds: null,
    taggedIds: null,
  });

  async function walk(scope: RankScope, pageSize: number): Promise<string[]> {
    const loaded = snapshot(scope);
    const items: string[] = [];
    let after: { eventAt: string; postId: string } | undefined;
    for (let page = 0; page < 2_000; page += 1) {
      const slice = await rankContinuation(db, {
        viewerId: viewer.id,
        snapshot: loaded,
        after,
        limit: pageSize,
      });
      items.push(...slice.map((item) => item.postId));
      if (slice.length < pageSize) return items;
      const last = slice.at(-1);
      if (!last) return items;
      after = { eventAt: last.eventAt, postId: last.postId };
    }
    throw new Error("continuation walk did not terminate");
  }

  // The promised order: latest event descending, post id descending. A post's
  // event is its newest repost, or its own creation when no repost counts:
  // `following` only counts reposts by people the viewer follows, and the
  // seeded reposters are strangers, so there the event is the post's own time.
  const expectedOrder = (scope: RankScope): string[] => {
    const eventOf = new Map(posts.map((seeded) => [seeded.id, seeded.createdAt.getTime()]));
    if (scope !== "following") {
      for (const repost of reposts) {
        eventOf.set(
          repost.postId,
          Math.max(eventOf.get(repost.postId) ?? 0, repost.createdAt.getTime()),
        );
      }
    }
    return [...eventOf]
      .sort(([idA, atA], [idB, atB]) => atB - atA || (idA < idB ? 1 : idA > idB ? -1 : 0))
      .map(([id]) => id);
  };

  for (const scope of ["global", "following", "discover"] as const) {
    const expected = expectedOrder(scope);
    for (const pageSize of [5, 20]) {
      const items = await walk(scope, pageSize);
      expect(items, `${scope} ${pageSize} order`).toEqual(expected);
      expect(new Set(items).size, `${scope} ${pageSize} repeats`).toBe(items.length);
      // Three reposts per post still surface each post once.
      expect(items, `${scope} ${pageSize} length`).toHaveLength(posts.length);
    }
  }
}, 300_000);

it("one viral original with 2,300 reposts does not push out 25 older reposted posts", async () => {
  const q = "case-c";
  const reposters = Array.from({ length: 2_300 }, (_, index) => `case-c-reposter-${index}`);
  await insertBulkUsers(reposters);
  const viralId = "case-c-viral";
  const older: SeedPost[] = Array.from({ length: 25 }, (_, index) => ({
    id: `case-c-older-${index}`,
    authorId: otherAuthor.id,
    content: `${q} older ${index}`,
    createdAt: new Date(NOW.getTime() - 40 * DAY - index * 1000),
  }));
  await insertPosts([
    {
      id: viralId,
      authorId: author.id,
      content: `${q} viral`,
      createdAt: new Date(NOW.getTime() - 41 * DAY),
    },
    ...older,
  ]);
  const reposts: SeedRepost[] = reposters.map((userId, index) => ({
    postId: viralId,
    userId,
    createdAt: new Date(NOW.getTime() - index * 1000),
  }));
  older.forEach((seeded, index) => {
    const reposter = reposters[index];
    if (!reposter) throw new Error("no reposter for older post");
    reposts.push({
      postId: seeded.id,
      userId: reposter,
      createdAt: new Date(NOW.getTime() - 20 * DAY - index * 1000),
    });
  });
  await insertReposts(reposts);
  await analyzeSeeds();
  expect(await buildCount(viewer.id, "global", q, undefined)).toBe(26);
}, 300_000);

it("a game filter finds 1,200 reposted posts behind a fence page of noise", async () => {
  const q = "case-c2";
  const reposters = Array.from({ length: 10 }, (_, index) => `case-c2-reposter-${index}`);
  await insertBulkUsers(reposters);
  await db.insert(game).values({
    igdbId: 9501,
    slug: "correct-doom",
    hashtagKey: "correctdoom",
    name: "Correct DOOM",
  });

  const matching: SeedPost[] = Array.from({ length: 1_200 }, (_, index) => ({
    id: `case-c2-match-${index}`,
    authorId: author.id,
    content: `${q} #correctdoom ${index}`,
    createdAt: new Date(NOW.getTime() - 40 * DAY - index * 1000),
  }));
  // 2,400 newer repost events whose originals do not carry the game tag: more
  // than a fence page, so a fence that tags after the event page sees none.
  const noise: SeedPost[] = Array.from({ length: 2_400 }, (_, index) => ({
    id: `case-c2-noise-${index}`,
    authorId: stranger.id,
    content: `${q} noise ${index}`,
    createdAt: new Date(NOW.getTime() - 45 * DAY - index * 1000),
  }));
  await insertPosts([...matching, ...noise]);
  const reposts: SeedRepost[] = [];
  matching.forEach((seeded, index) => {
    const reposter = reposters[index % reposters.length];
    if (!reposter) throw new Error("no match reposter");
    reposts.push({
      postId: seeded.id,
      userId: reposter,
      createdAt: new Date(NOW.getTime() - 20 * DAY - index * 1000),
    });
  });
  noise.forEach((seeded, index) => {
    const reposter = reposters[index % reposters.length];
    if (!reposter) throw new Error("no noise reposter");
    reposts.push({
      postId: seeded.id,
      userId: reposter,
      createdAt: new Date(NOW.getTime() - index * 1000),
    });
  });
  await insertReposts(reposts);
  await analyzeSeeds();
  expect(await buildCount(viewer.id, "global", q, "correct-doom")).toBe(500);
}, 300_000);

it("1,100 newer posts by authors who blocked the viewer do not hide the visible ones", async () => {
  const q = "case-hidden";
  const hiders = Array.from({ length: 1_100 }, (_, index) => `case-hidden-user-${index}`);
  await insertBulkUsers(hiders);
  await db
    .insert(userBlock)
    .values(hiders.map((blockerId) => ({ blockerId, blockedId: viewer.id })));
  const hidden: SeedPost[] = hiders.map((hider, index) => ({
    id: `case-hidden-post-${index}`,
    authorId: hider,
    content: `${q} hidden ${index}`,
    createdAt: new Date(NOW.getTime() - (1_100 - index) * 60_000),
  }));
  const visible: SeedPost[] = Array.from({ length: 30 }, (_, index) => ({
    id: `case-hidden-visible-${index}`,
    authorId: otherAuthor.id,
    content: `${q} visible ${index}`,
    createdAt: new Date(NOW.getTime() - (index + 20) * HOUR),
  }));
  await insertPosts([...hidden, ...visible]);
  await analyzeSeeds();
  expect(await buildCount(viewer.id, "global", q, undefined)).toBe(30);
}, 300_000);

it("counts replies on a repost-sourced original", async () => {
  const q = "case-reply-count";
  const rootId = "case-reply-count-root";
  const rootAt = new Date(NOW.getTime() - 40 * DAY);
  const replies = [
    {
      id: "case-reply-count-1",
      authorId: viewer.id,
      content: `${q} reply 1`,
      parentId: rootId,
      createdAt: new Date(rootAt.getTime() + HOUR),
    },
    {
      id: "case-reply-count-2",
      authorId: otherAuthor.id,
      content: `${q} reply 2`,
      parentId: rootId,
      createdAt: new Date(rootAt.getTime() + 2 * HOUR),
    },
  ];
  await db.insert(post).values({ id: rootId, authorId: author.id, content: q, createdAt: rootAt });
  await db.insert(post).values(replies);
  await insertReposts([
    { postId: rootId, userId: stranger.id, createdAt: new Date(NOW.getTime() - HOUR) },
  ]);

  const observed: RankObservedEntry[] = [];
  await buildRankSnapshot(db, {
    viewerId: viewer.id,
    scope: "global",
    q,
    gameSlug: undefined,
    now: NOW,
    observe: (entries) => observed.push(...entries),
  });
  expect(observed.find((entry) => entry.postId === rootId)?.features.replyCount).toBe(2);
}, 120_000);
