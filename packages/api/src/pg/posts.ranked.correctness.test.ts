import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import {
  follow as d1Follow,
  game as d1Game,
  post as d1Post,
  postRepost as d1Repost,
  user as d1User,
  userBlock as d1Block,
} from "@my-tuums/db/schema";
import { createPgDatabase, type PgDatabase } from "@my-tuums/db/pg";
import * as pg from "@my-tuums/db/pg/schema";
import { createPgTestDatabase, type PgTestDatabase } from "@my-tuums/db/pg/testing";
import { closeDb, db } from "../testing/runtime.js";
import { createTestUser, truncateAll, type TestUser } from "../testing/harness.js";
import {
  buildRankSnapshot as d1Build,
  rankContinuation as d1Continuation,
  type LoadedRankSnapshot as D1Snapshot,
  type ObservedRankEntry,
  type RankScope,
} from "../feed-rank.js";
import {
  buildRankSnapshot as pgBuild,
  rankContinuation as pgContinuation,
  type RankObservedEntry,
} from "./feed-rank.js";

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

let pgDb: PgTestDatabase;
let pgDatabase: PgDatabase;
let viewer: TestUser;
let author: TestUser;
let stranger: TestUser;
let otherAuthor: TestUser;

async function copyUser(testUser: TestUser): Promise<void> {
  const [row] = await db.select().from(d1User).where(eq(d1User.id, testUser.id));
  if (!row) throw new Error("copyUser: no D1 row");
  await pgDatabase.insert(pg.user).values({
    id: row.id,
    name: row.name,
    email: row.email,
    emailVerified: row.emailVerified,
    image: row.image,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    username: row.username,
    displayUsername: row.displayUsername,
    role: row.role,
    banned: row.banned,
    banReason: row.banReason,
    banExpires: row.banExpires,
    isPrivate: row.isPrivate,
  });
}

async function insertBulkUsers(ids: readonly string[]): Promise<void> {
  for (let offset = 0; offset < ids.length; offset += 10) {
    const slice = ids.slice(offset, offset + 10);
    const rows = slice.map((id) => ({
      id,
      name: id,
      email: `${id}@example.test`,
      emailVerified: true,
    }));
    await db.insert(d1User).values(rows);
    await pgDatabase.insert(pg.user).values(rows);
  }
}

interface SeedPost {
  id: string;
  authorId: string;
  content: string;
  createdAt: Date;
}

async function insertPosts(rows: readonly SeedPost[]): Promise<void> {
  for (let offset = 0; offset < rows.length; offset += 20) {
    const slice = rows.slice(offset, offset + 20);
    await db.insert(d1Post).values(slice);
    await pgDatabase.insert(pg.post).values(slice);
  }
}

interface SeedRepost {
  postId: string;
  userId: string;
  createdAt: Date;
}

async function insertReposts(rows: readonly SeedRepost[]): Promise<void> {
  for (let offset = 0; offset < rows.length; offset += 30) {
    const slice = rows.slice(offset, offset + 30);
    await db.insert(d1Repost).values(slice).onConflictDoNothing();
    await pgDatabase.insert(pg.postRepost).values(slice).onConflictDoNothing();
  }
}

async function follow(fromId: string, toId: string): Promise<void> {
  await db.insert(d1Follow).values({ followerId: fromId, followingId: toId }).onConflictDoNothing();
  await pgDatabase
    .insert(pg.follow)
    .values({ followerId: fromId, followingId: toId })
    .onConflictDoNothing();
}

beforeAll(async () => {
  await truncateAll();
  pgDb = await createPgTestDatabase();
  pgDatabase = createPgDatabase(pgDb.pool);
  viewer = await createTestUser({ username: "correct-viewer" });
  author = await createTestUser({ username: "correct-author" });
  stranger = await createTestUser({ username: "correct-stranger" });
  otherAuthor = await createTestUser({ username: "correct-other" });
  await copyUser(viewer);
  await copyUser(author);
  await copyUser(stranger);
  await copyUser(otherAuthor);
});

afterAll(async () => {
  await truncateAll();
  await pgDb.drop();
  await closeDb();
});

async function compareBuild(
  viewerId: string,
  scope: RankScope,
  q: string | undefined,
  gameSlug: string | undefined,
  label: string,
): Promise<number> {
  const d1 = await d1Build(db, { viewerId, scope, q, gameSlug, now: NOW });
  const offered = await pgBuild(pgDatabase, { viewerId, scope, q, gameSlug, now: NOW });
  expect(
    offered.items.map((item) => item.postId),
    label,
  ).toEqual(d1.items.map((item) => item.postId));
  return d1.items.length;
}

it("Following reaches the followed posts behind 1,200 newer stranger posts", async () => {
  const q = "case-a";
  await follow(viewer.id, author.id);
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
  expect(await compareBuild(viewer.id, "following", q, undefined, "case a")).toBe(30);
}, 180_000);

it("the continuation walks 1,270 posts with no repeats at page sizes 5 and 20", async () => {
  const q = "case-b";
  const reposters = Array.from({ length: 3 }, (_, index) => `case-b-reposter-${index}`);
  await insertBulkUsers(reposters);
  await follow(viewer.id, author.id);
  const posts: SeedPost[] = Array.from({ length: 1_270 }, (_, index) => ({
    id: `case-b-post-${index}`,
    authorId: author.id,
    content: `${q} old ${index}`,
    createdAt: new Date(NOW.getTime() - 40 * DAY - index * 1000),
  }));
  const reposts: SeedRepost[] = [];
  posts.forEach((post, index) => {
    for (const [offset, reposter] of reposters.entries()) {
      reposts.push({
        postId: post.id,
        userId: reposter,
        createdAt: new Date(NOW.getTime() - (index * 10 + offset) * 1000),
      });
    }
  });
  await insertPosts(posts);
  await insertReposts(reposts);

  const snapshot = (scope: RankScope): D1Snapshot => ({
    id: randomUUID(),
    createdAt: NOW,
    scope,
    q,
    gameSlug: null,
    gameHashtagKey: null,
    items: [],
    hasInterests: false,
    expiresAt: new Date(NOW.getTime() + HOUR),
  });

  async function walk(side: "d1" | "pg", scope: RankScope, pageSize: number): Promise<string[]> {
    const loaded = snapshot(scope);
    const items: string[] = [];
    let after: { eventAt: string; postId: string } | undefined;
    for (let page = 0; page < 2_000; page += 1) {
      const slice =
        side === "d1"
          ? await d1Continuation(db, {
              viewerId: viewer.id,
              snapshot: loaded,
              after,
              limit: pageSize,
            })
          : await pgContinuation(pgDatabase, {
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

  for (const scope of ["global", "following", "discover"] as const) {
    for (const pageSize of [5, 20]) {
      const d1Items = await walk("d1", scope, pageSize);
      const pgItems = await walk("pg", scope, pageSize);
      expect(new Set(pgItems).size, `${scope} ${pageSize} repeats`).toBe(pgItems.length);
      expect(pgItems, `${scope} ${pageSize} list`).toEqual(d1Items);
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
  older.forEach((post, index) => {
    const reposter = reposters[index];
    if (!reposter) throw new Error("no reposter for older post");
    reposts.push({
      postId: post.id,
      userId: reposter,
      createdAt: new Date(NOW.getTime() - 20 * DAY - index * 1000),
    });
  });
  await insertReposts(reposts);
  expect(await compareBuild(viewer.id, "global", q, undefined, "case c")).toBe(26);
}, 300_000);

it("a game filter finds 1,200 reposted posts behind a fence page of noise", async () => {
  const q = "case-c2";
  const reposters = Array.from({ length: 10 }, (_, index) => `case-c2-reposter-${index}`);
  await insertBulkUsers(reposters);
  await db.insert(d1Game).values({
    igdbId: 9501,
    slug: "correct-doom",
    hashtagKey: "correctdoom",
    name: "Correct DOOM",
    lastSyncedAt: NOW,
  });
  await pgDatabase.insert(pg.game).values({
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
  matching.forEach((post, index) => {
    const reposter = reposters[index % reposters.length];
    if (!reposter) throw new Error("no match reposter");
    reposts.push({
      postId: post.id,
      userId: reposter,
      createdAt: new Date(NOW.getTime() - 20 * DAY - index * 1000),
    });
  });
  noise.forEach((post, index) => {
    const reposter = reposters[index % reposters.length];
    if (!reposter) throw new Error("no noise reposter");
    reposts.push({
      postId: post.id,
      userId: reposter,
      createdAt: new Date(NOW.getTime() - index * 1000),
    });
  });
  await insertReposts(reposts);
  expect(await compareBuild(viewer.id, "global", q, "correct-doom", "case c2")).toBe(500);
}, 300_000);

it("1,100 newer posts by authors who blocked the viewer do not hide the visible ones", async () => {
  const q = "case-hidden";
  const hiders = Array.from({ length: 1_100 }, (_, index) => `case-hidden-user-${index}`);
  await insertBulkUsers(hiders);
  for (let offset = 0; offset < hiders.length; offset += 40) {
    const slice = hiders.slice(offset, offset + 40);
    await db
      .insert(d1Block)
      .values(slice.map((blockerId) => ({ blockerId, blockedId: viewer.id })))
      .onConflictDoNothing();
    await pgDatabase
      .insert(pg.userBlock)
      .values(slice.map((blockerId) => ({ blockerId, blockedId: viewer.id })))
      .onConflictDoNothing();
  }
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
  expect(await compareBuild(viewer.id, "global", q, undefined, "case hidden")).toBe(30);
}, 300_000);

it("counts replies on a repost-sourced original in both implementations", async () => {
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
  await db
    .insert(d1Post)
    .values({ id: rootId, authorId: author.id, content: q, createdAt: rootAt });
  await db.insert(d1Post).values(replies);
  await pgDatabase
    .insert(pg.post)
    .values({ id: rootId, authorId: author.id, content: q, createdAt: rootAt });
  await pgDatabase.insert(pg.post).values(replies);
  await insertReposts([
    { postId: rootId, userId: stranger.id, createdAt: new Date(NOW.getTime() - HOUR) },
  ]);

  const d1Observed: ObservedRankEntry[] = [];
  const pgObserved: RankObservedEntry[] = [];
  await d1Build(db, {
    viewerId: viewer.id,
    scope: "global",
    q,
    gameSlug: undefined,
    now: NOW,
    observe: (entries) => d1Observed.push(...entries),
  });
  await pgBuild(pgDatabase, {
    viewerId: viewer.id,
    scope: "global",
    q,
    gameSlug: undefined,
    now: NOW,
    observe: (entries) => pgObserved.push(...entries),
  });
  const d1Entry = d1Observed.find((entry) => entry.postId === rootId);
  const pgEntry = pgObserved.find((entry) => entry.postId === rootId);
  expect(d1Entry?.features.replyCount).toBe(2);
  expect(pgEntry?.features).toEqual(d1Entry?.features);
}, 120_000);
