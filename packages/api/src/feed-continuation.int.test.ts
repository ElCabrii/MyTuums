import { api } from "./testing/api.js";
import { follow, game, post, postRepost, user, userBlock } from "@my-tuums/db/schema";
import { sql } from "drizzle-orm";
import { beforeEach, expect, it } from "vitest";
import { FEED_RANK_POOL_LIMIT } from "./constants.js";
import { rankContinuation, type LoadedRankSnapshot, type RankScope } from "./feed-rank.js";
import { detSeq } from "./testing/det.js";
import { db } from "./testing/runtime.js";
import {
  contextFor,
  createTestUser,
  truncateAll,
  type TestUser,
  seedBatch,
} from "./testing/harness.js";

beforeEach(truncateAll);

async function readAll(viewer: TestUser, feed: "global" | "following" | "discover", limit = 17) {
  const items: string[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 50; page++) {
    const result = await api.post.list(contextFor(viewer), { feed, ranked: true, limit, cursor });
    items.push(...result.items.map((item) => item.id));
    if (!result.nextCursor) return items;
    cursor = result.nextCursor;
  }
  throw new Error("Feed pagination did not finish");
}

it.each(["global", "following", "discover"] as const)(
  "%s continues beyond the ranked age window without losing or repeating posts",
  async (feed) => {
    const viewer = await createTestUser();
    const author = await createTestUser();
    await db.insert(follow).values({ followerId: viewer.id, followingId: author.id });
    const rows = await db
      .insert(post)
      .values(
        [1, 15, 45].map((daysOld) => ({
          authorId: author.id,
          content: `Post from ${daysOld} days ago`,
          createdAt: new Date(Date.now() - daysOld * 86_400_000),
        })),
      )
      .returning({ id: post.id });
    expect((await readAll(viewer, feed, 1)).sort()).toEqual(rows.map((row) => row.id).sort());
  },
);

it.each([
  { recentCount: 50, daysOld: 15 },
  { recentCount: FEED_RANK_POOL_LIMIT, daysOld: 1 },
])("continues after $recentCount recent candidates", async ({ recentCount, daysOld }) => {
  const viewer = await createTestUser();
  const author = await createTestUser();
  const now = Date.now();
  const rows = Array.from({ length: recentCount + 2 }, (_, index) => ({
    id: crypto.randomUUID(),
    authorId: author.id,
    content: `Pagination post ${index}`,
    createdAt: new Date(now - (index < recentCount ? 1 : daysOld) * 86_400_000),
  }));
  for (let offset = 0; offset < rows.length; offset += 50) {
    await seedBatch(rows.slice(offset, offset + 50).map((row) => db.insert(post).values(row)));
  }
  expect((await readAll(viewer, "global")).sort()).toEqual(rows.map((row) => row.id).sort());
});

it("continues an empty ranking through followed reposts without repeating their originals", async () => {
  const viewer = await createTestUser();
  const followed = await createTestUser();
  const stranger = await createTestUser();
  await db.insert(follow).values({ followerId: viewer.id, followingId: followed.id });
  const [shared, authored] = await db
    .insert(post)
    .values([
      { authorId: stranger.id, content: "Old shared post", createdAt: new Date("2020-01-01") },
      { authorId: followed.id, content: "Old followed post", createdAt: new Date("2020-01-02") },
    ])
    .returning({ id: post.id });
  await db.insert(postRepost).values([
    { postId: shared.id, userId: followed.id, createdAt: new Date("2020-02-03") },
    { postId: shared.id, userId: viewer.id, createdAt: new Date("2020-02-02") },
    { postId: authored.id, userId: followed.id, createdAt: new Date("2020-02-01") },
  ]);
  expect(await readAll(viewer, "following", 1)).toEqual([shared.id, authored.id]);
});

it("keeps new posts out while paging the continuation of a frozen snapshot", async () => {
  const viewer = await createTestUser();
  const author = await createTestUser();
  const [recent, older, oldest] = await db
    .insert(post)
    .values([
      { authorId: author.id, content: "Ranked first" },
      { authorId: author.id, content: "Older", createdAt: new Date("2020-02-01") },
      { authorId: author.id, content: "Oldest", createdAt: new Date("2020-01-01") },
    ])
    .returning({ id: post.id });
  const context = contextFor(viewer);
  const input = { feed: "global", ranked: true, limit: 1 } as const;
  const first = await api.post.list(context, input);
  expect(first.items.map((item) => item.id)).toEqual([recent.id]);
  const second = await api.post.list(context, { ...input, cursor: first.nextCursor ?? undefined });
  expect(second.items.map((item) => item.id)).toEqual([older.id]);
  await db.insert(post).values({ authorId: author.id, content: "Arrived after snapshot" });
  const last = await api.post.list(context, { ...input, cursor: second.nextCursor ?? undefined });
  expect(last.items.map((item) => item.id)).toEqual([oldest.id]);
  expect(last.nextCursor).toBeNull();
});

it("keeps Discover's exact filters and live visibility through the continuation", async () => {
  const viewer = await createTestUser();
  const author = await createTestUser();
  const blocked = await createTestUser();
  await db.insert(game).values({
    igdbId: 1,
    slug: "doom",
    hashtagKey: "doom",
    name: "Seed",
  });
  const [recent, older, oldest] = await db
    .insert(post)
    .values([
      { authorId: author.id, content: "needle #doom" },
      { authorId: author.id, content: "needle #doom older", createdAt: new Date("2020-02-01") },
      { authorId: author.id, content: "needle #DOOM oldest", createdAt: new Date("2020-01-01") },
    ])
    .returning({ id: post.id });
  const base = {
    authorId: author.id,
    createdAt: new Date("2020-03-01"),
    content: "needle #doom hidden",
  };
  await db.insert(post).values([
    { ...base, authorId: viewer.id },
    { ...base, authorId: blocked.id },
    { ...base, isPrivate: true },
    { ...base, removedAt: new Date() },
    { ...base, deletedAt: new Date() },
    { ...base, content: "needle #doom2016" },
    { ...base, content: "other topic #doom" },
  ]);
  const context = contextFor(viewer);
  const input = {
    feed: "discover",
    ranked: true,
    limit: 1,
    q: "needle",
    gameSlug: "doom",
  } as const;
  const first = await api.post.list(context, input);
  expect(first.items.map((item) => item.id)).toEqual([recent.id]);
  await db.insert(userBlock).values({ blockerId: viewer.id, blockedId: blocked.id });
  const second = await api.post.list(context, { ...input, cursor: first.nextCursor ?? undefined });
  expect(second.items.map((item) => item.id)).toEqual([older.id]);
  const last = await api.post.list(context, { ...input, cursor: second.nextCursor ?? undefined });
  expect(last.items.map((item) => item.id)).toEqual([oldest.id]);
  expect(last.nextCursor).toBeNull();
  const unknown = await api.post.list(context, { ...input, gameSlug: "unknown" });
  expect(unknown.items).toEqual([]);
  expect(unknown.nextCursor).toBeNull();
});

it("pages through tied repost and post times without repeating or reordering, at any page size", async () => {
  const viewer = await createTestUser();
  const followedAuthor = await createTestUser();
  const stranger = await createTestUser();
  const blockedAuthor = await createTestUser();
  const reposters = [await createTestUser(), await createTestUser(), await createTestUser()];
  await db.insert(follow).values(
    [followedAuthor, ...reposters].map((followed) => ({
      followerId: viewer.id,
      followingId: followed.id,
    })),
  );
  await db.insert(userBlock).values({ blockerId: viewer.id, blockedId: blockedAuthor.id });

  // 5 post instants and 4 repost instants; repost instants are shared by many
  // posts, and one equals a post instant. All are old, so the ranking is empty
  // and every item comes from the continuation.
  const postTimes = [1, 2, 3, 4, 5].map((day) => new Date(`2020-03-0${day}`));
  const repostTimes = ["2020-03-03", "2020-03-06", "2020-03-07", "2020-03-08"].map(
    (day) => new Date(day),
  );
  const rows = await db
    .insert(post)
    .values([
      ...Array.from({ length: 32 }, (_, index) => ({
        authorId: index < 20 ? followedAuthor.id : stranger.id,
        content: `Tied post ${index}`,
        createdAt: postTimes[index % postTimes.length],
      })),
      // Rows the continuation must skip even though they are reposted below.
      { authorId: followedAuthor.id, content: "Removed", removedAt: new Date() },
      { authorId: followedAuthor.id, content: "Deleted", deletedAt: new Date() },
      { authorId: blockedAuthor.id, content: "Blocked author" },
    ])
    .returning({ id: post.id });
  const skipped = rows.slice(32).map((row) => row.id);
  await db.insert(postRepost).values([
    ...rows.slice(0, 28).map((row, index) => ({
      postId: row.id,
      userId: reposters[index % reposters.length].id,
      createdAt: repostTimes[index % repostTimes.length],
    })),
    // A second, older repost of the same post must not surface it twice.
    ...rows.slice(0, 3).map((row, index) => ({
      postId: row.id,
      userId: reposters[(index + 1) % reposters.length].id,
      createdAt: new Date("2020-03-02"),
    })),
    ...rows.slice(32).map((row) => ({
      postId: row.id,
      userId: reposters[0].id,
      createdAt: repostTimes[1],
    })),
  ]);

  const walks = [];
  for (const limit of [1, 7, 50]) walks.push(await readAll(viewer, "following", limit));
  const [single, seven, fifty] = walks;
  for (const walk of walks) expect(new Set(walk).size).toBe(walk.length);
  // 20 followed-author posts + 8 reposted stranger posts; the rest stays hidden.
  expect(fifty).toHaveLength(28);
  for (const id of skipped) expect(fifty).not.toContain(id);
  expect(single).toEqual(fifty);
  expect(seven).toEqual(fifty);
});

it("serves every event a plain in-memory reading of the rules serves, in order, at any page size", async () => {
  // A fixed pseudo-random world, so a failure repeats.
  let seed = 7;
  const random = () => (seed = (seed * 48_271) % 2_147_483_647) / 2_147_483_647;
  const pick = <T>(values: readonly T[]): T => values[Math.floor(random() * values.length)];
  const nextId = detSeq("continuation");
  const base = Date.parse("2020-03-01");
  // 40 shared instants: ties everywhere. The snapshot sits before the last four.
  const instant = () => new Date(base + Math.floor(random() * 40) * 60_000);
  const cutoff = new Date(base + 35 * 60_000);

  const viewer = "reader";
  const people = [
    { id: viewer, followed: false, hidden: false },
    { id: "followed", followed: true, hidden: false },
    { id: "followed-too", followed: true, hidden: false },
    { id: "stranger", followed: false, hidden: false },
    { id: "ban-expired", followed: false, hidden: false, banned: true, banExpires: new Date(0) },
    { id: "private-followed", followed: true, hidden: false, isPrivate: true },
    { id: "private-stranger", followed: false, hidden: true, isPrivate: true },
    { id: "banned", followed: true, hidden: true, banned: true },
    { id: "deactivated", followed: true, hidden: true, deletionRequestedAt: new Date() },
    { id: "blocked", followed: true, hidden: true },
    { id: "blocker", followed: false, hidden: true },
  ];
  await db.insert(user).values(
    people.map((person) => ({
      ...person,
      name: person.id,
      email: `${person.id}@example.test`,
    })),
  );
  await db
    .insert(follow)
    .values(
      people
        .filter((person) => person.followed)
        .map((person) => ({ followerId: viewer, followingId: person.id })),
    );
  await db.insert(userBlock).values([
    { blockerId: viewer, blockedId: "blocked" },
    { blockerId: "blocker", blockedId: viewer },
  ]);

  const now = new Date();
  const posts = Array.from({ length: 1_800 }, () => {
    const fate = random();
    return {
      id: nextId(),
      authorId: pick(people).id,
      content: `${random() < 0.7 ? "common" : "other"} ${random() < 0.05 ? "scarce" : ""} ${random() < 0.05 ? "#doom" : ""}`,
      createdAt: instant(),
      isPrivate: random() < 0.1,
      deletedAt: fate < 0.05 ? now : null,
      removedAt: fate > 0.95 ? now : null,
    };
  });
  await db.insert(post).values(posts);
  await db.insert(post).values({
    id: nextId(),
    authorId: "followed",
    content: "common reply",
    parentId: posts[0].id,
    createdAt: new Date(base),
  });
  const reposts = [
    ...new Map(
      Array.from({ length: 2_500 }, () => {
        // The first posts collect several reposts each, some older than the post.
        const target = posts[Math.floor(random() ** 2 * posts.length)];
        const row = { postId: target.id, userId: pick(people).id, createdAt: instant() };
        return [`${row.postId}:${row.userId}`, row] as const;
      }),
    ).values(),
  ];
  await db.insert(postRepost).values(reposts);
  // Without statistics the planner guesses, and this takes most of a minute.
  await db.execute(sql`analyze`);

  const personOf = new Map(people.map((person) => [person.id, person]));
  const inFollowing = (id: string) => id === viewer || personOf.get(id)?.followed === true;
  const visible = (id: string) => personOf.get(id)?.hidden === false;
  const ranked = posts.slice(0, 40).map((row) => row.id);
  const followedIds = people.map((person) => person.id).filter(inFollowing);
  const taggedIds = posts.filter((row) => row.content.includes("#doom")).map((row) => row.id);

  function expectedEvents(scope: RankScope, word: string) {
    const events = [];
    for (const row of posts) {
      if (row.deletedAt || row.removedAt || ranked.includes(row.id)) continue;
      if (!row.content.includes(word) || !visible(row.authorId)) continue;
      if (row.isPrivate && !inFollowing(row.authorId)) continue;
      if (scope === "discover" && row.authorId === viewer) continue;
      const candidates = reposts
        .filter((repost) => repost.postId === row.id && visible(repost.userId))
        .filter((repost) => repost.userId !== row.authorId)
        .filter((repost) => scope !== "following" || inFollowing(repost.userId))
        .map((repost) => ({ at: repost.createdAt, reposterId: repost.userId }));
      const own = { at: row.createdAt, reposterId: "" };
      if (scope !== "following" || inFollowing(row.authorId)) candidates.push(own);
      const [latest] = candidates
        .filter((event) => event.at <= cutoff)
        // The latest event wins; at one instant a repost wins, then the higher id.
        .sort((a, b) => b.at.getTime() - a.at.getTime() || (a.reposterId < b.reposterId ? 1 : -1));
      if (!latest) continue;
      events.push({
        postId: row.id,
        reposterId: latest.reposterId || null,
        eventAt: latest.at.toISOString(),
      });
    }
    return events.sort((a, b) =>
      a.eventAt === b.eventAt ? (a.postId < b.postId ? 1 : -1) : a.eventAt < b.eventAt ? 1 : -1,
    );
  }

  const searches = [
    { q: null, gameHashtagKey: null, word: "" },
    { q: "common", gameHashtagKey: null, word: "common" },
    { q: "scarce", gameHashtagKey: null, word: "scarce" },
    { q: "absent", gameHashtagKey: null, word: "absent" },
    { q: null, gameHashtagKey: "doom", word: "#doom" },
  ];
  for (const scope of ["global", "following", "discover"] as const) {
    for (const { q, gameHashtagKey, word } of searches) {
      const expected = expectedEvents(scope, word);
      const label = `${scope} ${word}`;
      // A word past the rare-match limit and one far under it take different paths.
      if (scope === "global" && word === "common") expect(expected.length).toBeGreaterThan(500);
      if (word === "scarce" || word === "#doom") {
        expect(expected.length, label).toBeGreaterThan(5);
        expect(expected.length, label).toBeLessThan(100);
      }
      const many = { followedIds: null, taggedIds: null };
      const few = {
        followedIds: scope === "following" ? followedIds : null,
        taggedIds: gameHashtagKey ? taggedIds : null,
      };
      for (const ids of few.followedIds || few.taggedIds ? [few, many] : [many]) {
        const snapshot: LoadedRankSnapshot = {
          id: "snapshot",
          createdAt: cutoff,
          scope,
          q,
          gameSlug: gameHashtagKey,
          gameHashtagKey,
          items: ranked.map((postId) => ({ postId, reposterId: null, eventAt: "" })),
          hasInterests: false,
          expiresAt: now,
          ...ids,
        };
        for (const limit of [7, 50]) {
          const served: Awaited<ReturnType<typeof rankContinuation>> = [];
          for (;;) {
            const page = await rankContinuation(db, {
              viewerId: viewer,
              snapshot,
              after: served.at(-1),
              limit,
            });
            served.push(...page);
            if (page.length < limit) break;
          }
          expect(served, `${label} by ${limit}, ${ids === few ? "few" : "many"}`).toEqual(expected);
        }
      }
    }
  }
});
