import { randomUUID } from "node:crypto";
import { beforeAll, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { feedRankSnapshot, follow, post, postRepost, user, userBlock } from "@my-tuums/db/schema";
import { FEED_RANK_SPARSE_THRESHOLD } from "./constants.js";
import { db } from "./testing/runtime.js";
import { createTestUser, truncateAll, type TestUser } from "./testing/harness.js";
import { buildRankSnapshot, loadRankSnapshot } from "./feed-rank.js";
import { listPosts } from "./posts.js";

/**
 * The ranked edges the earlier suites did not pin: cross-scope, filter and
 * expiry refusals, an anonymous request, an amplification withdrawn or hidden
 * after the build, a follow placed after the build, one viral original counted
 * once, the window a repost must fall in, and the exact 500-candidate pool
 * boundary.
 */

const NOW = new Date("2026-10-01T12:00:00.000Z");
const HOUR = 3_600_000;
const DAY = 86_400_000;

let viewer: TestUser;

async function makePost(
  authorId: string,
  content: string,
  createdAt: Date,
  id: string = randomUUID(),
): Promise<string> {
  await db.insert(post).values({ id, authorId, content, createdAt });
  return id;
}

async function makeRepost(postId: string, userId: string, createdAt: Date): Promise<void> {
  await db.insert(postRepost).values({ postId, userId, createdAt }).onConflictDoNothing();
}

beforeAll(async () => {
  await truncateAll();
  viewer = await createTestUser({ username: "cases-viewer" });
});

it("refuses a cross-scope, filter-mismatched and expired resume", async () => {
  const author = await createTestUser({ username: "cases-refusal-author" });
  await makePost(author.id, "cases refusal", new Date(NOW.getTime() - HOUR));
  const built = await buildRankSnapshot(db, {
    viewerId: viewer.id,
    scope: "global",
    q: "cases refusal",
    gameSlug: undefined,
    now: NOW,
  });

  await expect(
    loadRankSnapshot(db, {
      viewerId: viewer.id,
      snapshotId: built.id,
      scope: "discover",
      q: "cases refusal",
      gameSlug: undefined,
      now: NOW,
    }),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });

  await expect(
    loadRankSnapshot(db, {
      viewerId: viewer.id,
      snapshotId: built.id,
      scope: "global",
      q: "different query",
      gameSlug: undefined,
      now: NOW,
    }),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });

  await db
    .update(feedRankSnapshot)
    .set({ expiresAt: new Date(NOW.getTime() - 1_000) })
    .where(eq(feedRankSnapshot.id, built.id));
  await expect(
    loadRankSnapshot(db, {
      viewerId: viewer.id,
      snapshotId: built.id,
      scope: "global",
      q: "cases refusal",
      gameSlug: undefined,
      now: NOW,
    }),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
}, 120_000);

it("refuses a ranked read without a session", async () => {
  await expect(
    listPosts(db, { viewerId: null, ranked: true, feed: "global", limit: 20 }),
  ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
}, 60_000);

it.each<[string, (reposterId: string) => Promise<void>]>([
  [
    "it was withdrawn",
    async (id) => {
      await db.delete(postRepost).where(eq(postRepost.userId, id));
    },
  ],
  [
    "its reposter blocked the viewer",
    async (id) => {
      await db.insert(userBlock).values({ blockerId: id, blockedId: viewer.id });
    },
  ],
  [
    "its reposter's account turned private",
    async (id) => {
      await db.update(user).set({ isPrivate: true }).where(eq(user.id, id));
    },
  ],
])(
  "downgrades an amplification in place once %s",
  async (_, hide) => {
    const author = await createTestUser();
    const reposter = await createTestUser();
    const q = `cases downgrade ${randomUUID()}`;
    const postId = await makePost(author.id, q, new Date(NOW.getTime() - 40 * DAY));
    await makeRepost(postId, reposter.id, new Date(NOW.getTime() - HOUR));
    const built = await buildRankSnapshot(db, {
      viewerId: viewer.id,
      scope: "global",
      q,
      gameSlug: undefined,
      now: NOW,
    });
    expect(built.items[0]?.reposterId).toBe(reposter.id);

    await hide(reposter.id);
    const page = await listPosts(db, {
      feed: "global",
      ranked: true,
      limit: 20,
      q,
      snapshotId: built.id,
      viewerId: viewer.id,
      now: NOW,
    });
    const item = page.items.find((entry) => entry.id === postId);
    expect(item).toBeDefined();
    expect(item?.repostedBy).toBeNull();
  },
  120_000,
);

it("hides a follow suggestion placed after the build", async () => {
  const author = await createTestUser({ username: "cases-suggest-author" });
  const postId = await makePost(author.id, "cases suggest", new Date(NOW.getTime() - HOUR));
  const built = await buildRankSnapshot(db, {
    viewerId: viewer.id,
    scope: "global",
    q: "cases suggest",
    gameSlug: undefined,
    now: NOW,
  });
  expect(built.items.map((item) => item.postId)).toEqual([postId]);

  const before = await listPosts(db, {
    feed: "global",
    ranked: true,
    limit: 20,
    q: "cases suggest",
    snapshotId: built.id,
    viewerId: viewer.id,
    now: NOW,
  });
  expect(before.ranking?.suggestions.map((suggestion) => suggestion.id)).toEqual([author.id]);

  await db.insert(follow).values({ followerId: viewer.id, followingId: author.id });
  const after = await listPosts(db, {
    feed: "global",
    ranked: true,
    limit: 20,
    q: "cases suggest",
    snapshotId: built.id,
    viewerId: viewer.id,
    now: NOW,
  });
  expect(after.ranking?.suggestions.map((suggestion) => suggestion.id)).toEqual([]);
}, 120_000);

it("counts one viral original once", async () => {
  const author = await createTestUser({ username: "cases-viral-author" });
  const viralId = await makePost(author.id, "cases viral", new Date(NOW.getTime() - 2 * HOUR));
  const reposters: TestUser[] = [];
  for (let index = 0; index < 20; index += 1) {
    reposters.push(await createTestUser({ username: `cases-viral-${index}` }));
  }
  for (const [index, reposter] of reposters.entries()) {
    await makeRepost(viralId, reposter.id, new Date(NOW.getTime() - (index + 1) * 60_000));
  }
  const built = await buildRankSnapshot(db, {
    viewerId: viewer.id,
    scope: "global",
    q: "cases viral",
    gameSlug: undefined,
    now: NOW,
  });
  expect(built.items.filter((item) => item.postId === viralId)).toHaveLength(1);
}, 120_000);

it.each([
  [FEED_RANK_SPARSE_THRESHOLD, false],
  [FEED_RANK_SPARSE_THRESHOLD - 1, true],
])(
  "beside %i reposts from this week, one from 10 days ago ranks: %s",
  async (recent, ranks) => {
    const author = await createTestUser();
    const reposter = await createTestUser();
    const q = `cases window ${recent}`;
    const repost = async (age: number) => {
      const id = await makePost(author.id, q, new Date(NOW.getTime() - 40 * DAY));
      await makeRepost(id, reposter.id, new Date(NOW.getTime() - age));
      return id;
    };
    const old = await repost(10 * DAY);
    for (let index = 1; index <= recent; index += 1) await repost(index * 60_000);
    const built = await buildRankSnapshot(db, {
      viewerId: viewer.id,
      scope: "global",
      q,
      gameSlug: undefined,
      now: NOW,
    });
    expect(built.items.some((item) => item.postId === old)).toBe(ranks);
  },
  120_000,
);

it("keeps the exact 500-candidate boundary", async () => {
  const author = await createTestUser({ username: "cases-boundary-auth" });
  for (const count of [499, 500, 501]) {
    const q = `cases boundary ${count}`;
    const rows = Array.from({ length: count }, (_, index) => ({
      id: `cases-boundary-${count}-${index}`,
      authorId: author.id,
      content: `${q} ${index}`,
      createdAt: new Date(NOW.getTime() - (index + 1) * 60_000),
    }));
    for (let offset = 0; offset < rows.length; offset += 20) {
      const slice = rows.slice(offset, offset + 20);
      await db.insert(post).values(slice);
    }
    const built = await buildRankSnapshot(db, {
      viewerId: viewer.id,
      scope: "global",
      q,
      gameSlug: undefined,
      now: NOW,
    });
    expect(built.items).toHaveLength(Math.min(count, 500));
  }
}, 300_000);

it("reads no topics from the middle of a thread whose first post is hidden", async () => {
  const replier = await createTestUser({ username: "cases-thread-view" });
  const author = await createTestUser({ username: "cases-thread-auth" });
  const addThread = async (name: string, deletedAt?: Date) => {
    let parentId: string | null = null;
    for (const part of ["first", "middle", "parent", "reply"]) {
      const id = randomUUID();
      const row = {
        id,
        authorId: part === "reply" ? replier.id : author.id,
        content: `#${name}${part}`,
        parentId,
        deletedAt: part === "first" ? deletedAt : undefined,
        createdAt: new Date(NOW.getTime() - HOUR),
      };
      await db.insert(post).values(row);
      parentId = id;
    }
  };
  await addThread("shown");
  await addThread("hidden", NOW);
  const topics = ["shown", "hidden"].flatMap((name) =>
    ["first", "middle", "parent"].map((part) => `#${name}${part}`),
  );
  const topicIds: string[] = [];
  for (const topic of topics)
    topicIds.push(
      await makePost(author.id, `${topic} cases topics`, new Date(NOW.getTime() - HOUR)),
    );

  const args = {
    viewerId: replier.id,
    scope: "global",
    q: "cases topics",
    gameSlug: undefined,
    now: NOW,
  } as const;
  const overlaps = (entries: { postId: string; features: { replyTopicOverlap: number } }[]) =>
    Object.fromEntries(entries.map((entry) => [entry.postId, entry.features.replyTopicOverlap]));
  let observed: Record<string, number> = {};
  await buildRankSnapshot(db, { ...args, observe: (entries) => (observed = overlaps(entries)) });

  expect(topicIds.map((id) => observed[id])).toEqual([1, 0, 1, 0, 0, 1]);
}, 120_000);
