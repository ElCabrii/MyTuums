import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { post as d1Post, postRepost as d1Repost, user as d1User } from "@my-tuums/db/schema";
import { createPgDatabase, type PgDatabase } from "@my-tuums/db/pg";
import * as pg from "@my-tuums/db/pg/schema";
import { createPgTestDatabase, type PgTestDatabase } from "@my-tuums/db/pg/testing";
import { closeDb, db } from "../testing/runtime.js";
import { createTestUser, truncateAll, type TestUser } from "../testing/harness.js";
import { buildRankSnapshot as d1Build } from "../feed-rank.js";
import { buildRankSnapshot as pgBuild, loadRankSnapshot } from "./feed-rank.js";
import { listPosts } from "./posts.js";

/**
 * The ranked edges the earlier suites did not pin: cross-scope, filter and
 * expiry refusals, an anonymous request, a withdrawn amplification, a follow
 * placed after the build, one viral original counted once, and the exact
 * 500-candidate pool boundary.
 */

const NOW = new Date("2026-10-01T12:00:00.000Z");
const HOUR = 3_600_000;
const DAY = 86_400_000;

let pgDb: PgTestDatabase;
let pgDatabase: PgDatabase;
let viewer: TestUser;

async function copyUser(testUser: TestUser): Promise<void> {
  const [row] = await db.select().from(d1User).where(eq(d1User.id, testUser.id));
  if (!row) throw new Error("copyUser: no row");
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

async function makeUser(username: string): Promise<TestUser> {
  const created = await createTestUser({ username });
  await copyUser(created);
  return created;
}

async function makePost(
  authorId: string,
  content: string,
  createdAt: Date,
  id: string = randomUUID(),
): Promise<string> {
  await db.insert(d1Post).values({ id, authorId, content, createdAt });
  await pgDatabase.insert(pg.post).values({ id, authorId, content, createdAt });
  return id;
}

async function makeRepost(postId: string, userId: string, createdAt: Date): Promise<void> {
  await db.insert(d1Repost).values({ postId, userId, createdAt }).onConflictDoNothing();
  await pgDatabase
    .insert(pg.postRepost)
    .values({ postId, userId, createdAt })
    .onConflictDoNothing();
}

beforeAll(async () => {
  await truncateAll();
  pgDb = await createPgTestDatabase();
  pgDatabase = createPgDatabase(pgDb.pool);
  viewer = await makeUser("cases-viewer");
});

afterAll(async () => {
  await truncateAll();
  await pgDb.drop();
  await closeDb();
});

it("refuses a cross-scope, filter-mismatched and expired resume", async () => {
  const author = await makeUser("cases-refusal-author");
  await makePost(author.id, "cases refusal", new Date(NOW.getTime() - HOUR));
  const built = await pgBuild(pgDatabase, {
    viewerId: viewer.id,
    scope: "global",
    q: "cases refusal",
    gameSlug: undefined,
    now: NOW,
  });

  await expect(
    loadRankSnapshot(pgDatabase, {
      viewerId: viewer.id,
      snapshotId: built.id,
      scope: "discover",
      q: "cases refusal",
      gameSlug: undefined,
      now: NOW,
    }),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });

  await expect(
    loadRankSnapshot(pgDatabase, {
      viewerId: viewer.id,
      snapshotId: built.id,
      scope: "global",
      q: "different query",
      gameSlug: undefined,
      now: NOW,
    }),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });

  await pgDb.pool.query("update feed_rank_snapshot set expires_at = $1 where id = $2", [
    new Date(NOW.getTime() - 1_000),
    built.id,
  ]);
  await expect(
    loadRankSnapshot(pgDatabase, {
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
    listPosts(pgDatabase, { viewerId: null, ranked: true, feed: "global", limit: 20 }),
  ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
}, 60_000);

it("downgrades a withdrawn amplification in place", async () => {
  const author = await makeUser("cases-withdraw-auth");
  const reposter = await makeUser("cases-withdraw-rep");
  const postId = await makePost(author.id, "cases withdraw", new Date(NOW.getTime() - 40 * DAY));
  await makeRepost(postId, reposter.id, new Date(NOW.getTime() - HOUR));
  const built = await pgBuild(pgDatabase, {
    viewerId: viewer.id,
    scope: "global",
    q: "cases withdraw",
    gameSlug: undefined,
    now: NOW,
  });
  expect(built.items[0]?.reposterId).toBe(reposter.id);

  await pgDatabase.delete(pg.postRepost).where(eq(pg.postRepost.postId, postId));
  const page = await listPosts(pgDatabase, {
    feed: "global",
    ranked: true,
    limit: 20,
    q: "cases withdraw",
    snapshotId: built.id,
    viewerId: viewer.id,
    now: NOW,
  });
  const item = page.items.find((entry) => entry.id === postId);
  expect(item).toBeDefined();
  expect(item?.repostedBy).toBeNull();
}, 120_000);

it("hides a follow suggestion placed after the build", async () => {
  const author = await makeUser("cases-suggest-author");
  const postId = await makePost(author.id, "cases suggest", new Date(NOW.getTime() - HOUR));
  const built = await pgBuild(pgDatabase, {
    viewerId: viewer.id,
    scope: "global",
    q: "cases suggest",
    gameSlug: undefined,
    now: NOW,
  });
  expect(built.items.map((item) => item.postId)).toEqual([postId]);

  const before = await listPosts(pgDatabase, {
    feed: "global",
    ranked: true,
    limit: 20,
    q: "cases suggest",
    snapshotId: built.id,
    viewerId: viewer.id,
    now: NOW,
  });
  expect(before.ranking?.suggestions.map((suggestion) => suggestion.id)).toEqual([author.id]);

  await pgDatabase.insert(pg.follow).values({ followerId: viewer.id, followingId: author.id });
  const after = await listPosts(pgDatabase, {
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
  const author = await makeUser("cases-viral-author");
  const viralId = await makePost(author.id, "cases viral", new Date(NOW.getTime() - 2 * HOUR));
  const reposters: TestUser[] = [];
  for (let index = 0; index < 20; index += 1) {
    reposters.push(await makeUser(`cases-viral-${index}`));
  }
  for (const [index, reposter] of reposters.entries()) {
    await makeRepost(viralId, reposter.id, new Date(NOW.getTime() - (index + 1) * 60_000));
  }
  const built = await pgBuild(pgDatabase, {
    viewerId: viewer.id,
    scope: "global",
    q: "cases viral",
    gameSlug: undefined,
    now: NOW,
  });
  expect(built.items.filter((item) => item.postId === viralId)).toHaveLength(1);
}, 120_000);

it("keeps D1's exact 500-candidate boundary", async () => {
  const author = await makeUser("cases-boundary-auth");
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
      await db.insert(d1Post).values(slice);
      await pgDatabase.insert(pg.post).values(slice);
    }
    const d1 = await d1Build(db, {
      viewerId: viewer.id,
      scope: "global",
      q,
      gameSlug: undefined,
      now: NOW,
    });
    const offered = await pgBuild(pgDatabase, {
      viewerId: viewer.id,
      scope: "global",
      q,
      gameSlug: undefined,
      now: NOW,
    });
    expect(offered.items.map((item) => item.postId)).toEqual(d1.items.map((item) => item.postId));
    expect(offered.items).toHaveLength(Math.min(count, 500));
  }
}, 300_000);

it("reads no topics from the middle of a thread whose first post is hidden", async () => {
  const replier = await makeUser("cases-thread-view");
  const author = await makeUser("cases-thread-auth");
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
      await db.insert(d1Post).values(row);
      await pgDatabase.insert(pg.post).values(row);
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
  let fromD1: Record<string, number> = {};
  let fromPg: Record<string, number> = {};
  await d1Build(db, { ...args, observe: (entries) => (fromD1 = overlaps(entries)) });
  await pgBuild(pgDatabase, { ...args, observe: (entries) => (fromPg = overlaps(entries)) });

  expect(fromPg).toEqual(fromD1);
  expect(topicIds.map((id) => fromPg[id])).toEqual([1, 0, 1, 0, 0, 1]);
}, 120_000);
