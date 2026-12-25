import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { follow, game, gameFavorite, post, postLike, postRepost } from "@my-tuums/db/schema";
import { buildRankSnapshot, type RankObservedEntry, type RankScope } from "./feed-rank.js";
import { createTestUser, truncateAll, type TestUser } from "./testing/harness.js";
import { closeDb, db } from "./testing/runtime.js";

/**
 * What an author can do alone to climb a ranked feed: stuff a post with game tags, or like, repost
 * and answer their own posts. None of it adds score; the same acts by anyone else still do.
 */

const NOW = new Date("2026-10-01T12:00:00.000Z");
const hoursAgo = (hours: number) => new Date(NOW.getTime() - hours * 3_600_000);
/** Past the 30 days a ranking looks back. */
const OLD = 24 * 40;

let reader: TestUser;
let friend: TestUser;
let author: TestUser;
let stranger: TestUser;

beforeAll(async () => {
  await truncateAll();
  reader = await createTestUser();
  friend = await createTestUser();
  author = await createTestUser();
  stranger = await createTestUser();
  await db.insert(follow).values({ followerId: reader.id, followingId: friend.id });
  await db.insert(game).values({ igdbId: 1, slug: "doom", hashtagKey: "doom", name: "DOOM" });
  await db.insert(gameFavorite).values({ gameId: 1, userId: reader.id });
});

afterAll(async () => {
  await truncateAll();
  await closeDb();
});

async function addPost(authorId: string, content: string, hours: number, parentId?: string) {
  const id = randomUUID();
  await db.insert(post).values({ id, authorId, content, parentId, createdAt: hoursAgo(hours) });
  return id;
}

const react = {
  like: (postId: string, userId: string) =>
    db.insert(postLike).values({ postId, userId, createdAt: hoursAgo(1) }),
  repost: (postId: string, userId: string) =>
    db.insert(postRepost).values({ postId, userId, createdAt: hoursAgo(1) }),
  reply: (postId: string, userId: string) => addPost(userId, "an answer", 1, postId),
};

/** The order `viewer` gets for the posts holding `q`, and what each one was scored on. */
async function rank(viewer: TestUser, q: string, scope: RankScope = "global") {
  let observed: RankObservedEntry[] = [];
  const { items } = await buildRankSnapshot(db, {
    viewerId: viewer.id,
    scope,
    q,
    gameSlug: undefined,
    now: NOW,
    observe: (entries) => (observed = entries),
  });
  return { items, entries: new Map(observed.map((entry) => [entry.postId, entry])) };
}

describe("tag stuffing", () => {
  it("keeps a stranger's post stuffed with the reader's game under a followed one", async () => {
    const stuffed = await addPost(stranger.id, "stuffing #one #two #three #four #five #doom", 1);
    const plain = await addPost(stranger.id, "stuffing", 1);
    const followed = await addPost(friend.id, "stuffing", 1);
    const { items, entries } = await rank(reader, "stuffing");
    expect(entries.get(stuffed)?.score).toBe(entries.get(plain)?.score);
    expect(items[0]?.postId).toBe(followed);
  });

  it("takes at most five topics from a post the reader reacted to", async () => {
    const stuffed = await addPost(stranger.id, "#one #two #three #four #five #six", 48);
    for (const kind of ["like", "repost", "reply"] as const) await react[kind](stuffed, reader.id);
    const fifth = await addPost(friend.id, "topics #five", 1);
    const sixth = await addPost(friend.id, "topics #six", 1);
    const { entries } = await rank(reader, "topics");
    const overlaps = (count: number) => ({
      likedTopicOverlap: count,
      repostedTopicOverlap: count,
      replyTopicOverlap: count,
    });
    expect(entries.get(fifth)?.features).toMatchObject(overlaps(1));
    expect(entries.get(sixth)?.features).toMatchObject(overlaps(0));
  });
});

describe.each(["like", "repost", "reply"] as const)("a %s", (kind) => {
  it("on one's own post changes no score, for readers or for oneself", async () => {
    const q = `own-${kind}`;
    const own = await addPost(author.id, `${q} #${kind}`, 48);
    await addPost(stranger.id, `${q} #${kind}`, 48);
    const scores = async (viewer: TestUser) =>
      new Map([...(await rank(viewer, q)).entries].map(([id, { score }]) => [id, score]));
    const before = { reader: await scores(reader), author: await scores(author) };
    await react[kind](own, author.id);
    expect({ reader: await scores(reader), author: await scores(author) }).toEqual(before);
  });

  it("from somebody else raises the post", async () => {
    const q = `other-${kind}`;
    const id = await addPost(author.id, q, 48);
    const score = async () => (await rank(reader, q)).entries.get(id)?.score ?? 0;
    const before = await score();
    await react[kind](id, stranger.id);
    expect(await score()).toBeGreaterThan(before);
  });
});

describe("reposting one's own post", () => {
  it.each(["global", "following", "discover"] as const)(
    "never makes an old post fresh again in %s",
    async (scope) => {
      const q = `aged-${scope}`;
      const recent = await addPost(friend.id, q, 48);
      const old = await addPost(friend.id, q, OLD);
      for (const id of [recent, old]) await react.repost(id, friend.id);
      const { items, entries } = await rank(reader, q, scope);
      expect(items).toEqual([
        { postId: recent, reposterId: null, eventAt: hoursAgo(48).toISOString() },
      ]);
      expect(entries.get(recent)?.features.eventAgeHours).toBe(48);
    },
  );

  it("leaves an earlier repost by somebody else in place", async () => {
    const id = await addPost(author.id, "amplified", OLD);
    await db.insert(postRepost).values({ postId: id, userId: friend.id, createdAt: hoursAgo(5) });
    await react.repost(id, author.id);
    expect((await rank(reader, "amplified")).items).toEqual([
      { postId: id, reposterId: friend.id, eventAt: hoursAgo(5).toISOString() },
    ]);
  });
});
