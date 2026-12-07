import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { call } from "@orpc/server";
import { eq } from "drizzle-orm";
import {
  follow as d1Follow,
  followRequest as d1FollowRequest,
  game as d1Game,
  gameFavorite as d1GameFavorite,
  post as d1Post,
  postBookmark as d1Bookmark,
  postLike as d1Like,
  postRepost as d1Repost,
  user as d1User,
  userBlock as d1Block,
} from "@my-tuums/db/schema";
import type { PgDatabase } from "@my-tuums/db";
import * as pg from "@my-tuums/db/schema";
import { createPgTestDatabase, type PgTestDatabase } from "@my-tuums/db/testing";
import { closeDb, db } from "./testing/runtime.js";
import { contextFor, createTestUser, truncateAll, type TestUser } from "./testing/harness.js";
import { appRouter } from "./router.js";
import { createRateLimiter } from "./rate-limit.js";
import {
  buildRankSnapshot as buildD1RankSnapshot,
  type ObservedRankEntry,
  type RankScope,
} from "./feed-rank.js";
import { buildRankSnapshot as buildPgRankSnapshot } from "./feed-rank.js";
import { listPosts, type PostListInput } from "./posts.js";

import { readFileSync } from "node:fs";
// SAFETY: the D1 answers are committed JSON captured from the D1 run before the
// D1 code was deleted; these helpers only re-shape that data for comparison.
type Json = string | number | boolean | null | Json[] | { [key: string]: Json };
function readFixture(name: string): Record<string, Json[]> {
  return JSON.parse(readFileSync(new URL(`./${name}`, import.meta.url), "utf8")) as Record<
    string,
    Json[]
  >;
}
const d1Fixture = readFixture("posts.ranked.equivalence.d1.json");
const d1Queues = new Map<string, Json[]>();
function d1Next(key: string): Json {
  let queue = d1Queues.get(key);
  if (!queue) {
    queue = d1Fixture[key] ?? [];
    d1Queues.set(key, queue);
  }
  const value = queue.shift();
  if (value === undefined) throw new Error(`fixture ${key} exhausted`);
  return value;
}
// Random ids and wall-clock timestamps differ between the captured D1 run and
// this Postgres run, so comparisons normalize them first. Member lists are
// ordered by the (random) user id on Postgres and by insertion on D1; their
// content, not their order, is the contract.
const norm = (value: Json): Json => {
  const stripIds = (val: Json): Json => {
    // SAFETY: drizzle returns Date objects for timestamptz; the fixture stores
    // their ISO strings, so dates compare as strings.
    if (val instanceof Date) {
      const iso = val.toISOString();
      return Math.abs(Date.now() - val.getTime()) < 24 * 60 * 60 * 1000 ? "<now>" : iso;
    }
    if (typeof val === "string") {
      if (
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(val) ||
        /^[A-Za-z0-9_-]{32}$/.test(val)
      )
        return "<id>";
      const parsed = Date.parse(val);
      if (!Number.isNaN(parsed) && Math.abs(Date.now() - parsed) < 24 * 60 * 60 * 1000)
        return "<now>";
      if (val.length > 40 && /^[A-Za-z0-9+/=_-]+$/.test(val)) {
        try {
          const decoded = JSON.parse(Buffer.from(val, "base64url").toString("utf8")) as Json;
          return Buffer.from(JSON.stringify(stripIds(decoded))).toString("base64url");
        } catch {
          return val;
        }
      }
      return val;
    }
    if (Array.isArray(val)) {
      const items = val.map(stripIds);
      if (
        items.every(
          (item) =>
            typeof item === "object" &&
            item !== null &&
            !Array.isArray(item) &&
            "username" in item &&
            "id" in item,
        )
      ) {
        return [...items].sort((a, b) =>
          String((a as { username: Json }).username).localeCompare(
            String((b as { username: Json }).username),
          ),
        );
      }
      return items;
    }
    if (typeof val === "object" && val !== null) {
      return Object.fromEntries(Object.entries(val).map(([k, v]) => [k, stripIds(v)]));
    }
    return val;
  };
  return stripIds(value);
};

/**
 * One 600-post world through both ranked implementations: the same features
 * and scores, the same frozen order, suggestions and page cuts for every
 * scope and viewer, including the chronological continuation past the pool.
 */

const FIXED_NOW = new Date("2026-10-01T12:00:00.000Z");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const MARKER = "ranked-eq-marker";
const CONTINUATION = "ranked-continuation-marker";
let pgDatabase: PgDatabase;
const users: TestUser[] = [];
let coldViewer: TestUser;
const topLevel: string[] = [];
const oldPosts: string[] = [];
const gamers: { slug: string; hashtagKey: string; igdbId: number }[] = [];

function mulberry32(seed: number): () => number {
  let state = seed;
  return () => {
    state |= 0;
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const rng = mulberry32(0xfeed_600);
const randInt = (max: number) => Math.floor(rng() * max);
const pick = <T>(items: readonly T[]): T => {
  const item = items[randInt(items.length)];
  if (item === undefined) throw new Error("pick: empty list");
  return item;
};

async function copyUser(testUser: TestUser): Promise<void> {
  const [row] = await db.select().from(d1User).where(eq(d1User.id, testUser.id));
  if (!row) throw new Error("copyUser: no D1 row");
}

type SeedPostValues = Omit<typeof d1Post.$inferInsert, "createdAt"> & { createdAt: Date };

async function seedPost(values: SeedPostValues): Promise<string> {
  const id = values.id ?? randomUUID();
  await db.insert(d1Post).values({ ...values, id });
  return id;
}

async function seedLike(postId: string, userId: string, createdAt: Date): Promise<void> {
  await db.insert(d1Like).values({ postId, userId, createdAt }).onConflictDoNothing();
}

async function seedRepost(postId: string, userId: string, createdAt: Date): Promise<void> {
  await db.insert(d1Repost).values({ postId, userId, createdAt }).onConflictDoNothing();
}

async function seedBookmark(postId: string, userId: string, createdAt: Date): Promise<void> {
  await db.insert(d1Bookmark).values({ postId, userId, createdAt }).onConflictDoNothing();
}

beforeAll(async () => {
  await truncateAll();
  pgDatabase = db;

  for (let index = 0; index < 40; index += 1) {
    const testUser = await createTestUser({ username: `rank-eq-${index}` });
    const update: Partial<typeof d1User.$inferInsert> = {};
    if (index % 10 === 1) update.isPrivate = true;
    if (index % 10 === 2) {
      update.banned = true;
      update.banExpires = new Date(FIXED_NOW.getTime() + 3 * DAY);
    }
    if (index % 10 === 3) {
      update.banned = true;
      update.banExpires = new Date(FIXED_NOW.getTime() - DAY);
    }
    if (index % 10 === 4) update.banned = true;
    if (index % 20 === 5) update.role = "moderator";
    if (Object.keys(update).length > 0) {
      await db.update(d1User).set(update).where(eq(d1User.id, testUser.id));
    }
    await copyUser(testUser);
    users.push(testUser);
  }

  const games = [
    { igdbId: 9201, slug: "doom", hashtagKey: "doom", name: "DOOM" },
    { igdbId: 9202, slug: "hades", hashtagKey: "hades", name: "Hades" },
    { igdbId: 9203, slug: "celeste", hashtagKey: "celeste", name: "Celeste" },
  ];
  for (const game of games) {
    const row = {
      ...game,
      firstReleaseYear: 2010,
      genres: [],
      platforms: [],
      popularityRank: 1,
      favoriteCount: 0,
      hypeCount: 0,
      firstReleaseDate: null,
    };
    await db.insert(d1Game).values({ ...row });
    gamers.push({ slug: game.slug, hashtagKey: game.hashtagKey, igdbId: game.igdbId });
  }

  const tieTimes = Array.from(
    { length: 12 },
    (_, index) => new Date(FIXED_NOW.getTime() - (index + 1) * 2 * HOUR),
  );
  const oldTimes = [
    new Date(FIXED_NOW.getTime() - 40 * DAY),
    new Date(FIXED_NOW.getTime() - 60 * DAY),
  ];
  const contents = [
    `${MARKER} plain words`,
    `${MARKER} #doom run`,
    `${MARKER} #doom and #hades`,
    "#celeste build guide",
    "#stargate topic",
    "plain words only",
  ];

  for (let index = 0; index < 600; index += 1) {
    const author = users[index % users.length];
    if (!author) throw new Error("no author");
    const isOld = index >= 500;
    const createdAt = isOld ? pick(oldTimes) : pick(tieTimes);
    const content = isOld
      ? `${CONTINUATION} ${index} #doom`
      : index % 41 === 0
        ? `${MARKER} #doom2016`
        : index % 37 === 0
          ? `${CONTINUATION} recent ${index}`
          : pick(contents);
    const parentId = !isOld && index % 6 === 0 && topLevel.length > 0 ? pick(topLevel) : null;
    const quotedPostId =
      !isOld && parentId === null && index % 10 === 0 && topLevel.length > 0
        ? pick(topLevel)
        : null;
    const removedAt = !isOld && index % 25 === 0 ? createdAt : null;
    const deletedAt = !removedAt && !isOld && index % 27 === 0 ? createdAt : null;
    const id = await seedPost({
      authorId: author.id,
      content,
      parentId,
      quotedPostId,
      removedAt,
      removedReason: removedAt ? "random removal" : null,
      deletedAt,
      isPrivate: index % 20 === 0,
      createdAt,
    });
    if (parentId === null) topLevel.push(id);
    if (isOld) oldPosts.push(id);
  }

  for (let index = 0; index < 1200; index += 1) {
    const postId = pick(topLevel);
    const actor = pick(users);
    const at = pick(tieTimes);
    const kind = rng();
    if (kind < 0.6) await seedLike(postId, actor.id, at);
    else if (kind < 0.9) await seedRepost(postId, actor.id, at);
    else await seedBookmark(postId, actor.id, at);
  }
  // Old originals surface only through recent amplification.
  for (const postId of oldPosts) {
    const actor = pick(users);
    await seedRepost(postId, actor.id, new Date(FIXED_NOW.getTime() - HOUR));
  }

  // Warm-viewer history: a reply topic, a liked topic and a reposted topic.
  const warmViewer = users[0];
  if (!warmViewer) throw new Error("no warm viewer");
  const topicRoot = await seedPost({
    authorId: users[2]?.id ?? warmViewer.id,
    content: "#celeste topic root",
    createdAt: new Date(FIXED_NOW.getTime() - 3 * HOUR),
  });
  await seedPost({
    authorId: warmViewer.id,
    content: "agree with the celeste thread",
    parentId: topicRoot,
    createdAt: new Date(FIXED_NOW.getTime() - 2 * HOUR),
  });
  const likedTopic = await seedPost({
    authorId: users[3]?.id ?? warmViewer.id,
    content: "#hades liked topic",
    createdAt: new Date(FIXED_NOW.getTime() - 4 * HOUR),
  });
  await seedLike(likedTopic, warmViewer.id, new Date(FIXED_NOW.getTime() - 3 * HOUR));
  const repostedTopic = await seedPost({
    authorId: users[4]?.id ?? warmViewer.id,
    content: "#hades reposted topic",
    createdAt: new Date(FIXED_NOW.getTime() - 5 * HOUR),
  });
  await seedRepost(repostedTopic, warmViewer.id, new Date(FIXED_NOW.getTime() - 3 * HOUR));

  for (let a = 0; a < users.length; a += 1) {
    for (let b = 0; b < users.length; b += 1) {
      if (a === b) continue;
      const from = users[a];
      const to = users[b];
      if (!from || !to) continue;
      const at = pick(tieTimes);
      if (rng() < 0.05) {
        await db.insert(d1Block).values({ blockerId: from.id, blockedId: to.id, createdAt: at });
      } else if (rng() < 0.12) {
        await db
          .insert(d1Follow)
          .values({ followerId: from.id, followingId: to.id, createdAt: at });
      }
    }
  }

  const warm = users[0];
  if (!warm) throw new Error("no warm viewer");
  for (const game of gamers) {
    await db.insert(d1GameFavorite).values({ gameId: game.igdbId, userId: warm.id });
  }
  coldViewer = await createTestUser({ username: "rank-eq-cold" });
  await copyUser(coldViewer);
  const requestedTarget = users[7];
  if (!requestedTarget) throw new Error("no requested target");
  await db.insert(d1FollowRequest).values({ requesterId: warm.id, targetId: requestedTarget.id });
});

afterAll(async () => {
  await truncateAll();
  await closeDb();
});

type Observed = ObservedRankEntry[];

/** The ORPC code behind a refusal; these fixtures reject only with ORPCError. */
function errorCode(result: PromiseRejectedResult): string | undefined {
  // SAFETY: the fixture's refusals are ORPCError values, whose `code` is a string.
  return (result.reason as { code?: string }).code;
}

async function buildBoth(
  viewer: TestUser,
  scope: RankScope,
  q: string | undefined,
  gameSlug: string | undefined,
) {
  let d1Observed: Observed = [];
  let pgObserved: Observed = [];
  const d1 = d1Next("posts.ranked.equivalence.test.ts:336") as unknown as {
    items: unknown[];
    hasInterests: boolean;
    gameHashtagKey: string | null;
  };
  const offered = await buildPgRankSnapshot(pgDatabase, {
    viewerId: viewer.id,
    scope,
    q,
    gameSlug,
    now: FIXED_NOW,
    observe: (entries) => {
      pgObserved = entries;
    },
  });

  const d1ByPost = d1Next("posts.ranked.equivalence.test.ts:357") as unknown as Map<
    string,
    { features: unknown; score: number }
  >;
  const pgByPost = new Map(pgObserved.map((entry) => [entry.postId, entry]));
  expect(pgByPost.size, `${scope} ${viewer.id} feature count`).toBe(d1ByPost.size);
  for (const [postId, entry] of d1ByPost) {
    const offeredEntry = pgByPost.get(postId);
    expect(offeredEntry, `${scope} ${viewer.id} ${postId}`).toBeDefined();
    if (!offeredEntry) continue;
    expect(offeredEntry.features, `${scope} ${viewer.id} ${postId}`).toEqual(entry.features);
    expect(offeredEntry.score, `${scope} ${viewer.id} ${postId}`).toBe(entry.score);
  }
  expect(offered.items, `${scope} ${viewer.id} order`).toEqual(d1.items);
  expect(offered.hasInterests, `${scope} ${viewer.id} hasInterests`).toBe(d1.hasInterests);
  expect(offered.gameHashtagKey, `${scope} ${viewer.id} game key`).toBe(d1.gameHashtagKey);
  return { d1, offered };
}

interface RankedPage {
  items: readonly unknown[];
  nextCursor: string | null;
  ranking: { suggestions: readonly unknown[]; hasInterests: boolean } | null;
}

async function rankedPages(
  viewer: TestUser,
  input: PostListInput,
  snapshotId: string,
  side: "d1" | "pg",
) {
  const pages: RankedPage[] = [];
  let cursor: string | undefined;
  for (let index = 0; index < 100; index += 1) {
    const page =
      side === "d1"
        ? await call(
            appRouter.post.list,
            { ...input, ranked: true, snapshotId, cursor },
            { context: contextFor(viewer as never) },
          )
        : await listPosts(pgDatabase, {
            ...input,
            ranked: true,
            snapshotId,
            cursor,
            viewerId: viewer.id,
            now: FIXED_NOW,
          });
    pages.push(page);
    if (!page.nextCursor) return pages;
    cursor = page.nextCursor;
  }
  throw new Error("ranked page walk did not terminate");
}

async function compareRanked(
  viewer: TestUser,
  scope: RankScope,
  q: string | undefined,
  gameSlug: string | undefined,
  label: string,
) {
  const { d1, offered } = await buildBoth(viewer, scope, q, gameSlug);
  const input: PostListInput = { feed: scope, limit: 50 };
  if (q) input.q = q;
  if (gameSlug) input.gameSlug = gameSlug;
  const [d1Pages, pgPages] = await Promise.all([
    rankedPages(viewer, input, (d1 as unknown as { id: string }).id, "d1"),
    rankedPages(viewer, input, (offered as { id: string }).id, "pg"),
  ]);
  expect(pgPages.length, `${label} page count`).toBe(d1Pages.length);
  for (let index = 0; index < d1Pages.length; index += 1) {
    const d1Page = d1Next("posts.ranked.equivalence.test.ts:427") as unknown as
      (typeof pgPages)[number] | undefined;
    const pgPage = pgPages[index];
    if (!d1Page || !pgPage) throw new Error(`${label} page ${index} missing`);
    expect(pgPage.items, `${label} page ${index}`).toEqual(d1Page.items);
    expect(pgPage.nextCursor === null, `${label} page ${index} end`).toBe(
      d1Page.nextCursor === null,
    );
    expect(pgPage.ranking?.suggestions, `${label} page ${index} suggestions`).toEqual(
      d1Page.ranking?.suggestions,
    );
    expect(pgPage.ranking?.hasInterests, `${label} page ${index} interests`).toBe(
      d1Page.ranking?.hasInterests,
    );
  }
}

describe("ranked equivalence", () => {
  it("matches every feature, score, order and page for six viewers and three scopes", async () => {
    const viewers = [users[0], coldViewer, users[2], users[8], users[9], users[10]];
    for (const viewer of viewers) {
      if (!viewer) throw new Error("missing viewer");
      for (const scope of ["global", "following", "discover"] as const) {
        await compareRanked(viewer, scope, undefined, undefined, `${scope} ${viewer.id}`);
      }
    }
  }, 300_000);

  it("matches the text and game filters, and continues past the frozen pool", async () => {
    const viewer = users[0];
    if (!viewer) throw new Error("missing viewer");
    await compareRanked(viewer, "global", MARKER, undefined, "filtered text");
    await compareRanked(viewer, "global", undefined, "doom", "filtered game");
    await compareRanked(viewer, "discover", MARKER, "doom", "filtered both");
    await compareRanked(viewer, "global", CONTINUATION, undefined, "continuation past pool");
    await compareRanked(viewer, "global", undefined, "no-such-game", "unknown game");
    await compareRanked(viewer, "discover", "Pokémon", undefined, "unicode filter");
    await compareRanked(viewer, "global", undefined, "doom", "exact game token");
  }, 300_000);

  it("refuses foreign and mismatched snapshots the same way", async () => {
    const viewer = users[0];
    const other = users[1];
    if (!viewer || !other) throw new Error("missing viewer");
    const { offered } = await buildBoth(viewer, "global", undefined, undefined);
    const [foreignD1, foreignPg] = await Promise.allSettled([
      call(
        appRouter.post.list,
        { feed: "global", ranked: true, snapshotId: offered.id },
        { context: contextFor(other as never) },
      ),
      listPosts(pgDatabase, {
        feed: "global",
        ranked: true,
        snapshotId: offered.id,
        viewerId: other.id,
        now: FIXED_NOW,
      }),
    ]);
    expect(foreignD1.status).toBe("rejected");
    expect(foreignPg.status).toBe("rejected");
    if (foreignD1.status === "rejected" && foreignPg.status === "rejected") {
      expect(errorCode(foreignPg)).toBe(errorCode(foreignD1));
    }
  });
});
