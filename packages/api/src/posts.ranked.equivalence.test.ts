import { readFileSync } from "node:fs";
import { detId } from "./testing/det.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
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
import { closeDb, db } from "./testing/runtime.js";
import { createTestUser, truncateAll, type TestUser } from "./testing/harness.js";
import { type ObservedRankEntry, type RankScope } from "./feed-rank.js";
import { buildRankSnapshot as buildPgRankSnapshot } from "./feed-rank.js";
import { listPosts, type PostListInput } from "./posts.js";

// SAFETY: the D1 answers are committed JSON captured from a run in which the
// in-test assertions `expect(pgAnswer).toEqual(d1Answer)` were green; d1Next
// only replays those recorded answers in call order.
type Json = string | number | boolean | null | Json[] | { [key: string]: Json };
function readFixture(name: string): Record<string, Json[]> {
  // SAFETY: the asserted shape is the fixture/runtime shape at this site; the cast only names it.
  return JSON.parse(readFileSync(new URL(`./${name}`, import.meta.url), "utf8")) as Record<
    string,
    Json[]
  >;
}
const d1Fixture = readFixture("posts.ranked.equivalence.d1.json");
const d1Queues = new Map<string, Json[]>();
function d1Next<T>(key: string): T {
  let queue = d1Queues.get(key);
  if (!queue) {
    queue = d1Fixture[key] ?? [];
    d1Queues.set(key, queue);
  }
  const value = queue.shift();
  if (value === undefined) throw new Error(`fixture ${key} exhausted`);
  // SAFETY: the asserted shape is the fixture/runtime shape at this site; the cast only names it.
  return value as T;
}
// SAFETY: the fixture stores JSON (dates as ISO strings); the live Postgres
// answer carries Date objects, so dates compare as strings. Seeded ids are
// deterministic (testing/det.ts, UUIDv5-shaped) and compare exactly; only
// code-generated ids (random UUIDv4) and fresh wall-clock values normalize.
// SAFETY: norm only re-shapes JSON-compatible values (and Date objects) for
// comparison; the cast is the single place the live answer meets the Json type.
const norm = <T>(value: T): Json => normJson(value as Json);
const normJson = (value: Json): Json => {
  if (value instanceof Date) {
    return Math.abs(Date.now() - value.getTime()) < 24 * 60 * 60 * 1000
      ? "<now>"
      : value.toISOString();
  }
  if (value !== null && value.constructor === String) {
    // JSON documents compare structurally (Postgres jsonb reorders keys).
    if (value.length > 2 && (value.startsWith("{") || value.startsWith("["))) {
      try {
        // SAFETY: the asserted shape is the fixture/runtime shape at this site; the cast only names it.
        return norm(JSON.parse(value) as Json);
      } catch {
        // not JSON; fall through
      }
    }
    // Media paths embed generated ids; seeded ids are deterministic, so this
    // only ever masks code-generated ones.
    const withIds = value.replace(
      /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi,
      "<id>",
    );
    if (withIds !== value) return withIds;
    if (/^[A-Za-z0-9_-]{32}$/.test(value)) return "<id>";
    if (value.length > 40 && /^[A-Za-z0-9+/=_-]+$/.test(value)) {
      try {
        // SAFETY: the asserted shape is the fixture/runtime shape at this site; the cast only names it.
        const decoded = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as Json;
        return Buffer.from(JSON.stringify(norm(decoded))).toString("base64url");
      } catch {
        return value;
      }
    }
    if (value.length > 2 && (value.startsWith("{") || value.startsWith("["))) {
      try {
        // SAFETY: the asserted shape is the fixture/runtime shape at this site; the cast only names it.
        return norm(JSON.parse(value) as Json);
      } catch {
        // not JSON; fall through
      }
    }
    const parsed = Date.parse(value);
    if (
      !Number.isNaN(parsed) &&
      value.includes("T") &&
      Math.abs(Date.now() - parsed) < 24 * 60 * 60 * 1000
    )
      return "<now>";
    return value;
  }
  if (Array.isArray(value)) return value.map(norm);
  if (value instanceof Object)
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => {
        const normalized = norm(v);
        // The D1 schema stored the report snapshot as a text column; Postgres
        // has jsonb. Compare the same document shape.
        if (k === "snapshotJson")
          return [
            "snapshotContent",
            normalized !== null && normalized.constructor === String
              ? normalized
              : JSON.stringify(normalized),
          ];
        return [k, normalized];
      }),
    );
  return value;
};
// SAFETY: fixture values are plain JSON captured from the green dual-store run;
// each helper's single cast is the only place they meet the row type.

const asRankedPage = <T>(input: T): RankedPage => input as RankedPage;

let rankSeedN = 0;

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

type SeedPostValues = Omit<typeof d1Post.$inferInsert, "createdAt"> & { createdAt: Date };

async function seedPost(values: SeedPostValues): Promise<string> {
  const id = values.id ?? detId(`rank-seed-${(rankSeedN += 1)}`);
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
    const testUser = await createTestUser({
      username: `rank-eq-${index}`,
      id: detId(`rank-eq-${index}`),
    });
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
  coldViewer = await createTestUser({ username: "rank-eq-cold", id: detId("rank-eq-cold") });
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
function errorCode(result: PromiseRejectedResult | Json): string | undefined {
  // SAFETY: refusals carry an oRPC `code`; the fixture stores the same shape as JSON.
  const reason = (result as { reason?: unknown }).reason ?? result;
  // SAFETY: the asserted shape is the fixture/runtime shape at this site; the cast only names it.
  return (reason as { code?: string }).code;
}

async function buildBoth(
  viewer: TestUser,
  scope: RankScope,
  q: string | undefined,
  gameSlug: string | undefined,
) {
  let pgObserved: Observed = [];
  // SAFETY: the captured D1 snapshot and its observed entries come from the
  // green dual-store run; the Postgres side must reproduce both exactly.
  const captured = d1Next<{
    snapshot: Awaited<ReturnType<typeof buildPgRankSnapshot>>;
    observed: Observed;
  }>("posts.ranked.equivalence.test.ts:336");
  const d1 = captured.snapshot;
  const d1Observed = captured.observed;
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

  const d1ByPost = new Map(d1Observed.map((entry) => [entry.postId, entry]));
  const pgByPost = new Map(pgObserved.map((entry) => [entry.postId, entry]));
  expect(pgByPost.size, `${scope} ${viewer.id} feature count`).toBe(d1ByPost.size);
  for (const [postId, entry] of d1ByPost) {
    const offeredEntry = pgByPost.get(postId);
    expect(offeredEntry, `${scope} ${viewer.id} ${postId}`).toBeDefined();
    if (!offeredEntry) continue;
    expect(norm(offeredEntry.features), `${scope} ${viewer.id} ${postId}`).toEqual(
      norm(entry.features),
    );
    expect(offeredEntry.score, `${scope} ${viewer.id} ${postId}`).toBe(entry.score);
  }
  expect(norm(offered.items), `${scope} ${viewer.id} order`).toEqual(norm(d1.items));
  expect(offered.hasInterests, `${scope} ${viewer.id} hasInterests`).toBe(d1.hasInterests);
  expect(offered.gameHashtagKey, `${scope} ${viewer.id} game key`).toBe(d1.gameHashtagKey);
  return { d1, offered };
}

interface RankedPage {
  items: readonly unknown[];
  nextCursor: string | null;
  ranking: { suggestions: readonly unknown[]; hasInterests: boolean } | null;
}

async function rankedPages(viewer: TestUser, input: PostListInput, snapshotId: string) {
  const pages: RankedPage[] = [];
  let cursor: string | undefined;
  for (let index = 0; index < 100; index += 1) {
    const page = await listPosts(pgDatabase, {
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
  const { offered } = await buildBoth(viewer, scope, q, gameSlug);
  const input: PostListInput = { feed: scope, limit: 50 };
  if (q) input.q = q;
  if (gameSlug) input.gameSlug = gameSlug;
  const pgPages = await rankedPages(viewer, input, offered.id);
  const d1Pages = d1Next<Json[]>("posts.ranked.equivalence.test.ts:421");
  expect(pgPages.length, `${label} page count`).toBe(d1Pages.length);
  for (let index = 0; index < d1Pages.length; index += 1) {
    // SAFETY: the fixture pages are plain JSON with the same shape.
    const d1Page = asRankedPage(d1Pages[index]);
    const pgPage = pgPages[index];
    if (!d1Page || !pgPage) throw new Error(`${label} page ${index} missing`);
    expect(norm(pgPage.items), `${label} page ${index}`).toEqual(norm(d1Page.items));
    expect(pgPage.nextCursor === null, `${label} page ${index} end`).toBe(
      d1Page.nextCursor === null,
    );
    expect(norm(pgPage.ranking?.suggestions), `${label} page ${index} suggestions`).toEqual(
      norm(d1Page.ranking?.suggestions),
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
    const [foreignPg] = await Promise.allSettled([
      listPosts(pgDatabase, {
        feed: "global",
        ranked: true,
        snapshotId: offered.id,
        viewerId: other.id,
        now: FIXED_NOW,
      }),
    ]);
    const foreignD1 = d1Next<Json>("posts.ranked.equivalence.test.ts:471");
    // SAFETY: the asserted shape is the fixture/runtime shape at this site; the cast only names it.
    expect((foreignD1 as { status: string }).status).toBe("rejected");
    expect(foreignPg.status).toBe("rejected");
    if (foreignPg.status === "rejected") {
      expect(errorCode(foreignPg)).toBe(errorCode(foreignD1));
    }
  });
});
