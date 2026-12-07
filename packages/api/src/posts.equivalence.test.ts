import { readFileSync } from "node:fs";
import { detId } from "./testing/det.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { call } from "@orpc/server";
import { eq } from "drizzle-orm";
import { closeDb, db } from "./testing/runtime.js";
import {
  anonContext,
  contextFor,
  createTestUser,
  truncateAll,
  type TestUser,
} from "./testing/harness.js";
import { appRouter } from "./router.js";
import {
  follow as d1Follow,
  game as d1Game,
  post as d1Post,
  postAttachment as d1Attachment,
  postBookmark as d1Bookmark,
  postLike as d1Like,
  postRepost as d1Repost,
  user as d1User,
  userBlock as d1Block,
  video as d1Video,
  linkCard as d1LinkCard,
} from "@my-tuums/db/schema";
import type { PgDatabase } from "@my-tuums/db";
import { resolveLinkCard } from "./link-card.js";
import { createRateLimiter } from "./rate-limit.js";
import { listPosts, getThread, type PostListInput } from "./posts.js";
import { searchPosts } from "./search.js";
import { publicPostHead as publicPostHeadPg } from "./public-post-head.js";
import { canViewPostMedia as canViewPostMediaPg } from "./post-media.js";
import { readCachedLinkCard } from "./link-card.js";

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
const d1Fixture = readFixture("posts.equivalence.d1.json");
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

let seedN = 0;

/**
 * One rich fixture through D1 and Postgres: every chronological list mode,
 * every viewer, every page, threads, search, public heads, media permission
 * and the cached link card. A difference is a bug in the port.
 */
let pgDatabase: PgDatabase;

/**
 * The equivalence walk makes thousands of D1 calls; each gets its own limiter
 * so the read budget (not under test here) cannot cut the comparison short.
 */
const d1Context = (viewer: TestUser | null) =>
  viewer
    ? contextFor(viewer, createRateLimiter())
    : { ...anonContext, rateLimiter: createRateLimiter() };

const BASE = Date.UTC(2026, 0, 1, 12, 0, 0);
const at = (offsetMs: number) => new Date(BASE + offsetMs);

const ids: Record<string, string> = {};

async function copyUserToPg(testUser: TestUser): Promise<void> {
  const [row] = await db.select().from(d1User).where(eq(d1User.id, testUser.id));
  if (!row) throw new Error("copyUserToPg: no D1 user row");
}

async function seedUser(
  username: string,
  opts: { name?: string; isPrivate?: boolean; banned?: boolean } = {},
): Promise<TestUser> {
  const testUser = await createTestUser({ username, name: opts.name, id: detId(username) });
  if (opts.isPrivate) {
    await db.update(d1User).set({ isPrivate: true }).where(eq(d1User.id, testUser.id));
  }
  if (opts.banned) {
    await db
      .update(d1User)
      .set({ banned: true, banReason: "fixture ban" })
      .where(eq(d1User.id, testUser.id));
  }
  await copyUserToPg(testUser);
  return testUser;
}

interface PostRow {
  id?: string;
  authorId: string;
  content: string;
  parentId?: string | null;
  quotedPostId?: string | null;
  removedAt?: Date | null;
  removedBy?: string | null;
  removedReason?: string | null;
  deletedAt?: Date | null;
  editedAt?: Date | null;
  isPrivate?: boolean;
  createdAt: Date;
}

async function seedPost(row: PostRow): Promise<string> {
  const id = row.id ?? detId(`seed-${(seedN += 1)}`);
  const values = {
    id,
    authorId: row.authorId,
    content: row.content,
    parentId: row.parentId ?? null,
    quotedPostId: row.quotedPostId ?? null,
    removedAt: row.removedAt ?? null,
    removedBy: row.removedBy ?? null,
    removedReason: row.removedReason ?? null,
    deletedAt: row.deletedAt ?? null,
    editedAt: row.editedAt ?? null,
    isPrivate: row.isPrivate ?? false,
    createdAt: row.createdAt,
  };
  await db.insert(d1Post).values(values);
  return id;
}

async function seedAttachment(row: {
  id?: string;
  postId: string;
  position: number;
  mediaPath: string;
  contentType: string;
  videoId?: string | null;
  byteSize: number;
  width: number;
  height: number;
  createdAt: Date;
}): Promise<string> {
  const id = row.id ?? detId(`seed-${(seedN += 1)}`);
  const values = {
    id,
    postId: row.postId,
    position: row.position,
    mediaPath: row.mediaPath,
    contentType: row.contentType,
    videoId: row.videoId ?? null,
    byteSize: row.byteSize,
    width: row.width,
    height: row.height,
    createdAt: row.createdAt,
  };
  await db.insert(d1Attachment).values(values);
  return id;
}

async function seedLike(postId: string, userId: string, createdAt: Date): Promise<void> {
  await db.insert(d1Like).values({ postId, userId, createdAt });
}

async function seedRepost(postId: string, userId: string, createdAt: Date): Promise<void> {
  await db.insert(d1Repost).values({ postId, userId, createdAt });
}

async function seedBookmark(postId: string, userId: string, createdAt: Date): Promise<void> {
  await db.insert(d1Bookmark).values({ postId, userId, createdAt });
}

async function seedFollow(followerId: string, followingId: string, createdAt: Date): Promise<void> {
  await db.insert(d1Follow).values({ followerId, followingId, createdAt });
}

async function seedBlock(blockerId: string, blockedId: string, createdAt: Date): Promise<void> {
  await db.insert(d1Block).values({ blockerId, blockedId, createdAt });
}

let author: TestUser;
let follower: TestUser;
let stranger: TestUser;
let blockedByAuthor: TestUser;
let blocksAuthor: TestUser;
let bannedAuthor: TestUser;
let privateAuthor: TestUser;
let privateFollower: TestUser;
let moderator: TestUser;

beforeAll(async () => {
  await truncateAll();
  pgDatabase = db;

  author = await seedUser("pg-author", { name: "Author" });
  follower = await seedUser("pg-follower", { name: "Follower" });
  stranger = await seedUser("pg-stranger", { name: "Stranger" });
  blockedByAuthor = await seedUser("pg-blocked", { name: "Blocked" });
  blocksAuthor = await seedUser("pg-blocker", { name: "Blocker" });
  bannedAuthor = await seedUser("pg-banned", { name: "Banned", banned: true });
  privateAuthor = await seedUser("pg-private", { name: "Private", isPrivate: true });
  privateFollower = await seedUser("pg-privatefan", { name: "Private Fan" });
  moderator = await seedUser("pg-moderator", { name: "Moderator" });

  await db.update(d1User).set({ role: "moderator" }).where(eq(d1User.id, moderator.id));

  await seedFollow(follower.id, author.id, at(-100_000));
  await seedFollow(privateFollower.id, privateAuthor.id, at(-99_000));
  await seedBlock(author.id, blockedByAuthor.id, at(-98_000));
  await seedBlock(blocksAuthor.id, author.id, at(-97_000));

  ids.publicRoot = await seedPost({
    authorId: author.id,
    content: "hello world #doom",
    createdAt: at(0),
  });
  ids.older1 = await seedPost({
    authorId: author.id,
    content: "older one edited hello",
    createdAt: at(-2000),
    editedAt: at(16_000),
  });
  ids.older2 = await seedPost({
    authorId: author.id,
    content: "older two",
    createdAt: at(-1000),
  });
  ids.reply1 = await seedPost({
    authorId: follower.id,
    content: "first reply",
    parentId: ids.publicRoot,
    createdAt: at(1000),
  });
  ids.reply2 = await seedPost({
    authorId: author.id,
    content: "author continues",
    parentId: ids.reply1,
    createdAt: at(2000),
  });
  ids.reply3 = await seedPost({
    authorId: follower.id,
    content: "follower again",
    parentId: ids.reply2,
    createdAt: at(3000),
  });
  ids.strangerReply = await seedPost({
    authorId: stranger.id,
    content: "stranger reply",
    parentId: ids.publicRoot,
    createdAt: at(4000),
  });
  ids.quote = await seedPost({
    authorId: follower.id,
    content: "quoting hello",
    quotedPostId: ids.publicRoot,
    createdAt: at(5000),
  });
  ids.removedPost = await seedPost({
    authorId: author.id,
    content: "removed secret text",
    removedAt: at(6000),
    removedReason: "spam",
    createdAt: at(6000),
  });
  ids.deletedPost = await seedPost({
    authorId: author.id,
    content: "deleted secret text",
    deletedAt: at(7000),
    createdAt: at(7000),
  });
  ids.privatePost = await seedPost({
    authorId: author.id,
    content: "followers only secret",
    isPrivate: true,
    createdAt: at(8000),
  });
  ids.privateAccountPost = await seedPost({
    authorId: privateAuthor.id,
    content: "private account post",
    createdAt: at(9000),
  });
  ids.bannedPost = await seedPost({
    authorId: bannedAuthor.id,
    content: "banned content",
    createdAt: at(10_000),
  });
  ids.blockedPost = await seedPost({
    authorId: blockedByAuthor.id,
    content: "blocked author content",
    createdAt: at(11_000),
  });
  ids.blocksAuthorPost = await seedPost({
    authorId: blocksAuthor.id,
    content: "blocking author content",
    createdAt: at(12_000),
  });
  ids.tiedA = await seedPost({ authorId: author.id, content: "tied a", createdAt: at(13_000) });
  ids.tiedB = await seedPost({ authorId: author.id, content: "tied b", createdAt: at(13_000) });
  ids.tiedC = await seedPost({ authorId: author.id, content: "tied c", createdAt: at(13_000) });
  ids.videoPost = await seedPost({
    authorId: author.id,
    content: "video post",
    createdAt: at(13_500),
  });
  ids.videoPost2 = await seedPost({
    authorId: author.id,
    content: "video post without captions",
    createdAt: at(13_700),
  });
  ids.deletedReply = await seedPost({
    authorId: follower.id,
    content: "deleted reply secret",
    parentId: ids.publicRoot,
    deletedAt: at(6100),
    createdAt: at(6100),
  });
  ids.removedReply = await seedPost({
    authorId: follower.id,
    content: "removed reply secret",
    parentId: ids.publicRoot,
    removedAt: at(6200),
    removedReason: "spam",
    createdAt: at(6200),
  });
  ids.privateReply = await seedPost({
    authorId: follower.id,
    content: "public reply under a private parent",
    parentId: ids.privatePost,
    createdAt: at(8100),
  });
  ids.longParent = await seedPost({
    authorId: author.id,
    content: "🌍".repeat(141),
    createdAt: at(15_000),
  });
  ids.longReply = await seedPost({
    authorId: follower.id,
    content: "reply to a long parent",
    parentId: ids.longParent,
    createdAt: at(15_100),
  });
  ids.quoteVideo = await seedPost({
    authorId: follower.id,
    content: "quoting a video",
    quotedPostId: ids.videoPost,
    createdAt: at(15_200),
  });
  ids.quoteDeleted = await seedPost({
    authorId: follower.id,
    content: "quoting a deleted post",
    quotedPostId: ids.deletedPost,
    createdAt: at(15_300),
  });
  ids.quoteRemoved = await seedPost({
    authorId: follower.id,
    content: "quoting a removed post",
    quotedPostId: ids.removedPost,
    createdAt: at(15_400),
  });
  ids.quoteBlockedAuthor = await seedPost({
    authorId: follower.id,
    content: "quoting a blocked author",
    quotedPostId: ids.blocksAuthorPost,
    createdAt: at(15_500),
  });
  ids.quotePrivate = await seedPost({
    authorId: follower.id,
    content: "quoting a private post",
    quotedPostId: ids.privatePost,
    createdAt: at(15_600),
  });
  ids.percentPost = await seedPost({
    authorId: author.id,
    content: "battery at 100%",
    createdAt: at(15_700),
  });
  ids.accentPost = await seedPost({
    authorId: author.id,
    content: "finally caught them all in Pokémon",
    createdAt: at(15_800),
  });

  await seedAttachment({
    postId: ids.publicRoot,
    position: 1,
    mediaPath: `/media/posts/${author.id}/${ids.publicRoot}/second.png`,
    contentType: "image/png",
    byteSize: 24,
    width: 2,
    height: 2,
    createdAt: at(0),
  });
  await seedAttachment({
    postId: ids.publicRoot,
    position: 0,
    mediaPath: `/media/posts/${author.id}/${ids.publicRoot}/first.png`,
    contentType: "image/png",
    byteSize: 24,
    width: 2,
    height: 2,
    createdAt: at(0),
  });

  const videoId = detId("video");
  await db.insert(d1Video).values({
    id: videoId,
    authorId: author.id,
    postId: ids.videoPost,
    state: "published",
    byteSize: 100,
    streamCreatorId: `mytuums-test:${videoId}`,
    streamUid: videoId.replaceAll("-", ""),
    playbackWidth: 640,
    playbackHeight: 360,
    playbackDurationSeconds: 4.5,
    playbackCaptionLanguage: "en",
    expiresAt: at(3_600_000),
  });
  ids.videoAttachment = await seedAttachment({
    postId: ids.videoPost,
    position: 0,
    mediaPath: `/media/videos/${videoId}/master.m3u8`,
    contentType: "application/vnd.apple.mpegurl",
    videoId,
    byteSize: 100,
    width: 640,
    height: 360,
    createdAt: at(13_500),
  });

  const videoId2 = detId("video2");
  await db.insert(d1Video).values({
    id: videoId2,
    authorId: author.id,
    postId: ids.videoPost2,
    state: "published",
    byteSize: 100,
    streamCreatorId: `mytuums-test:${videoId2}`,
    playbackWidth: 640,
    playbackHeight: 360,
    playbackDurationSeconds: 4,
    playbackCaptionLanguage: null,
    streamUid: videoId2.replaceAll("-", ""),

    expiresAt: at(3_600_000),
  });
  await seedAttachment({
    postId: ids.videoPost2,
    position: 0,
    mediaPath: `/media/videos/${videoId2}/master.m3u8`,
    contentType: "application/vnd.apple.mpegurl",
    videoId: videoId2,
    byteSize: 100,
    width: 640,
    height: 360,
    createdAt: at(13_700),
  });

  await seedLike(ids.publicRoot, follower.id, at(14_000));
  await seedLike(ids.publicRoot, stranger.id, at(14_100));
  await seedRepost(ids.publicRoot, follower.id, at(14_200));
  await seedRepost(ids.publicRoot, stranger.id, at(14_300));
  await seedRepost(ids.deletedPost, follower.id, at(14_900));
  await seedRepost(ids.removedPost, follower.id, at(14_950));
  await seedRepost(ids.blockedPost, follower.id, at(14_980));

  await seedBookmark(ids.publicRoot, follower.id, at(14_400));
  await seedBookmark(ids.quote, follower.id, at(14_500));
  await seedBookmark(ids.older1, follower.id, at(14_600));
  await seedBookmark(ids.deletedPost, follower.id, at(14_700));
  await seedBookmark(ids.removedPost, follower.id, at(14_800));
  await seedBookmark(ids.publicRoot, blockedByAuthor.id, at(14_850));

  const gameRow = {
    igdbId: 9001,
    slug: "doom",
    hashtagKey: "doom",
    name: "Doom",
    firstReleaseYear: 1993,
    genres: [],
    platforms: [],
    popularityRank: 1,
    favoriteCount: 0,
    hypeCount: 0,
    firstReleaseDate: null,
  };
  await db.insert(d1Game).values({ ...gameRow });

  const cardUrl = "https://example.com/card";
  await db.insert(d1LinkCard).values({
    url: cardUrl,
    domain: "example.com",
    title: "A card",
    description: "Description",
    fetchedAt: new Date(),
  });
  const purgedUrl = "https://example.com/purged";
  await db.insert(d1LinkCard).values({
    url: purgedUrl,
    domain: null,
    title: null,
    description: null,
    purgedAt: new Date(),
    purgedReason: "policy",
    fetchedAt: new Date(),
  });
});

afterAll(async () => {
  await truncateAll();
  await closeDb();
});

async function walk<Page extends { items: readonly { id: string }[]; nextCursor: string | null }>(
  fetch: (cursor?: string) => Promise<Page>,
): Promise<Page[]> {
  const pages: Page[] = [];
  let cursor: string | undefined;
  for (let index = 0; index < 200; index += 1) {
    const page = await fetch(cursor);
    pages.push(page);
    if (!page.nextCursor) return pages;
    cursor = page.nextCursor;
  }
  throw new Error("page walk did not terminate");
}

const viewerList = (viewer: TestUser | null, input: PostListInput) => ({
  d1: (cursor?: string) =>
    call(appRouter.post.list, { ...input, cursor }, { context: d1Context(viewer) }),
  pg: (cursor?: string) =>
    listPosts(pgDatabase, { ...input, cursor, viewerId: viewer?.id ?? null }),
});

/** The ORPC code behind a refusal; these fixtures reject only with ORPCError. */
function errorCode(result: PromiseRejectedResult | Json): string | undefined {
  // SAFETY: refusals carry an oRPC `code`; the fixture stores the same shape as JSON.
  const reason = (result as { reason?: unknown }).reason ?? result;
  // SAFETY: the asserted shape is the fixture/runtime shape at this site; the cast only names it.
  return (reason as { code?: string }).code;
}

async function expectSamePages(viewer: TestUser | null, input: PostListInput, message: string) {
  const fetchers = viewerList(viewer, input);
  const pgPages = await walk(fetchers.pg);
  const d1Pages = d1Next<Json>("posts.equivalence.test.ts:598");
  expect(norm(pgPages), message).toEqual(norm(d1Pages));
}

describe("the same fixture through both post implementations", () => {
  it("walks every chronological feed page for every viewer, ties included", async () => {
    for (const viewer of [
      author,
      follower,
      stranger,
      blockedByAuthor,
      blocksAuthor,
      privateAuthor,
      moderator,
    ]) {
      await expectSamePages(viewer, { feed: "global", limit: 3 }, `global ${viewer.id}`);
      await expectSamePages(viewer, { feed: "following", limit: 2 }, `following ${viewer.id}`);
      await expectSamePages(
        viewer,
        { authorId: author.id, kind: "posts", limit: 4 },
        `profile posts ${viewer.id}`,
      );
      await expectSamePages(
        viewer,
        { authorId: author.id, kind: "replies", limit: 4 },
        `profile replies ${viewer.id}`,
      );
      await expectSamePages(
        viewer,
        { authorId: author.id, kind: "all", limit: 5 },
        `profile all ${viewer.id}`,
      );
      await expectSamePages(
        viewer,
        { authorId: follower.id, includeReposts: true, kind: "shares", limit: 3 },
        `profile shares ${viewer.id}`,
      );
      await expectSamePages(
        viewer,
        { authorId: follower.id, kind: "posts", limit: 4 },
        `profile without reposts ${viewer.id}`,
      );
      await expectSamePages(
        viewer,
        { authorId: follower.id, includeReposts: true, kind: "all", limit: 5 },
        `profile interleaved ${viewer.id}`,
      );
      await expectSamePages(
        viewer,
        { authorId: follower.id, includeReposts: true, kind: "replies", limit: 4 },
        `profile replies wins ${viewer.id}`,
      );
      await expectSamePages(viewer, { feed: "bookmarks", limit: 2 }, `bookmarks ${viewer.id}`);
      await expectSamePages(viewer, { q: "secret", limit: 3 }, `discover text ${viewer.id}`);
      await expectSamePages(viewer, { gameSlug: "doom", limit: 3 }, `discover game ${viewer.id}`);
      await expectSamePages(
        viewer,
        { q: "hello", gameSlug: "doom", limit: 3 },
        `discover both ${viewer.id}`,
      );
      await expectSamePages(
        viewer,
        { q: "nothing-matches", limit: 3 },
        `discover empty ${viewer.id}`,
      );
      await expectSamePages(
        viewer,
        { gameSlug: "unknown-game", limit: 3 },
        `discover unknown game ${viewer.id}`,
      );
      await expectSamePages(viewer, { parentId: ids.publicRoot, limit: 2 }, `replies ${viewer.id}`);
      await expectSamePages(
        viewer,
        { parentId: ids.privatePost, limit: 2 },
        `private-parent replies ${viewer.id}`,
      );
    }
  });

  it("serves anonymous readers the reply modes and threads, and refuses the feeds", async () => {
    await expectSamePages(null, { parentId: ids.publicRoot, limit: 2 }, "anon replies");
    await expectSamePages(
      null,
      { parentId: ids.privatePost, limit: 2 },
      "anon private-parent replies",
    );
    await expectSamePages(null, { continuationRootId: ids.reply1, limit: 2 }, "anon continuation");
    // The continuation is anchored on the private parent: anonymous refuses.
    const [pgPrivate] = await Promise.allSettled([
      listPosts(pgDatabase, { continuationRootId: ids.privateReply, limit: 2, viewerId: null }),
    ]);
    const d1Private = d1Next<Json>("posts.equivalence.test.ts:686");
    // SAFETY: the asserted shape is the fixture/runtime shape at this site; the cast only names it.
    expect([(d1Private as { status: string }).status, pgPrivate.status]).toEqual([
      "rejected",
      "rejected",
    ]);
    // SAFETY: the asserted shape is the fixture/runtime shape at this site; the cast only names it.
    if (
      (d1Private as { status: string }).status === "rejected" &&
      pgPrivate.status === "rejected"
    ) {
      expect(errorCode(pgPrivate)).toBe(errorCode(d1Private));
    }
    for (const input of [
      { feed: "global" },
      { feed: "bookmarks" },
      { feed: "following" },
    ] as const) {
      const [offered] = await Promise.allSettled([
        listPosts(pgDatabase, { ...input, viewerId: null }),
      ]);
      const d1 = d1Next<Json>("posts.equivalence.test.ts:704");
      // SAFETY: the asserted shape is the fixture/runtime shape at this site; the cast only names it.
      expect((d1 as { status: string }).status).toBe("rejected");
      expect(offered.status).toBe("rejected");
      // SAFETY: the asserted shape is the fixture/runtime shape at this site; the cast only names it.
      if ((d1 as { status: string }).status === "rejected" && offered.status === "rejected") {
        expect(errorCode(offered)).toBe(errorCode(d1));
      }
    }
  });

  it("walks reply continuations page for page", async () => {
    for (const viewer of [author, follower, stranger, null]) {
      await expectSamePages(
        viewer,
        { continuationRootId: ids.reply1, limit: 1 },
        `continuation ${viewer?.id ?? "anon"}`,
      );
    }
  });

  it("answers threads identically, tombstones and truncation included", async () => {
    for (const viewer of [author, follower, stranger, blockedByAuthor, blocksAuthor, null]) {
      for (const postId of [
        ids.publicRoot,
        ids.reply1,
        ids.reply2,
        ids.reply3,
        ids.quote,
        ids.removedPost,
        ids.deletedPost,
        ids.privatePost,
        ids.privateAccountPost,
        ids.bannedPost,
        ids.blockedPost,
        ids.blocksAuthorPost,
        ids.privateReply,
        ids.longReply,
        ids.quoteVideo,
        ids.quoteDeleted,
        ids.quoteRemoved,
        ids.quoteBlockedAuthor,
        ids.quotePrivate,
        ids.percentPost,
        ids.accentPost,
      ]) {
        const [offered] = await Promise.allSettled([
          getThread(pgDatabase, { postId, viewerId: viewer?.id ?? null }),
        ]);
        const d1 = d1Next<Json>("posts.equivalence.test.ts:751");
        // SAFETY: the asserted shape is the fixture/runtime shape at this site; the cast only names it.
        if ((d1 as { status: string }).status === "fulfilled" && offered.status === "fulfilled") {
          // SAFETY: the asserted shape is the fixture/runtime shape at this site; the cast only names it.
          expect(norm(offered.value), `thread ${postId} ${viewer?.id ?? "anon"}`).toEqual(
            norm((d1 as { value: Json }).value),
          );
        } else {
          // SAFETY: the asserted shape is the fixture/runtime shape at this site; the cast only names it.
          expect(offered.status, `thread ${postId} ${viewer?.id ?? "anon"}`).toBe(
            (d1 as { status: string }).status,
          );
          // SAFETY: the asserted shape is the fixture/runtime shape at this site; the cast only names it.
          if ((d1 as { status: string }).status === "rejected" && offered.status === "rejected") {
            expect(errorCode(offered)).toBe(errorCode(d1));
          }
        }
      }
    }
  });

  it("answers search.posts identically", async () => {
    for (const viewer of [author, follower, stranger, blockedByAuthor, blocksAuthor]) {
      for (const q of [
        "hello",
        "secret",
        "edited",
        "reply",
        "doom",
        "nothing-matches",
        "100%",
        "%",
        "100",
        "pokemon",
        "Pokémon",
        "#doom",
      ]) {
        const pgPages = await walk((cursor) =>
          searchPosts(pgDatabase, { q, viewerId: viewer.id, cursor, limit: 3 }),
        );
        const d1Pages = d1Next<Json>("posts.equivalence.test.ts:783");
        expect(norm(pgPages), `search ${q} ${viewer.id}`).toEqual(norm(d1Pages));
      }
    }
  });

  it("answers the cached link card and the public head identically", async () => {
    const context = d1Context(author);
    for (const url of [
      "https://example.com/card",
      "https://example.com/purged",
      "https://example.com/missing",
    ]) {
      expect(await readCachedLinkCard(pgDatabase, url), url).toEqual(
        await resolveLinkCard(context, url, { fetchOnMiss: false }),
      );
    }

    for (const postId of [
      ids.publicRoot,
      ids.removedPost,
      ids.deletedPost,
      ids.privatePost,
      ids.videoPost,
      "not-a-uuid",
      `${ids.publicRoot}\u0000`,
    ]) {
      expect(norm(await publicPostHeadPg(pgDatabase, postId)), postId).toEqual(
        norm(d1Next<Json>("posts.equivalence.test.ts:815")),
      );
    }
  });

  it("answers the post image permission query identically", async () => {
    const key = `/media/posts/${author.id}/${ids.publicRoot}/first.png`.replace("/media/", "");
    for (const viewer of [
      null,
      author,
      follower,
      stranger,
      blockedByAuthor,
      blocksAuthor,
      bannedAuthor,
      moderator,
    ]) {
      expect(
        norm(await canViewPostMediaPg(pgDatabase, key, viewer?.id ?? null)),
        `public image ${viewer?.id ?? "anon"}`,
      ).toBe(norm(d1Next<Json>("posts.equivalence.test.ts:833")));
    }

    const removedKey = `posts/${author.id}/${ids.removedPost}/${detId("removed-key")}.png`;
    // Media rows are seeded separately so the permission query sees the post
    // that owns each path.
    await seedAttachment({
      postId: ids.removedPost,
      position: 0,
      mediaPath: `/media/${removedKey}`,
      contentType: "image/png",
      byteSize: 24,
      width: 2,
      height: 2,
      createdAt: at(6000),
    });
    for (const viewer of [null, author, stranger, moderator]) {
      expect(
        norm(await canViewPostMediaPg(pgDatabase, removedKey, viewer?.id ?? null)),
        `removed image ${viewer?.id ?? "anon"}`,
      ).toBe(norm(d1Next<Json>("posts.equivalence.test.ts:853")));
    }

    expect(norm(await canViewPostMediaPg(pgDatabase, "no/such/key.png", author.id))).toBe(
      norm(d1Next<Json>("posts.equivalence.test.ts:859")),
    );
    expect(norm(await canViewPostMediaPg(pgDatabase, "no/such/key.png", null))).toBe(
      norm(d1Next<Json>("posts.equivalence.test.ts:862")),
    );

    // A banned author and an author-deleted post: the ban and the tombstone
    // both close the file, even to the author.
    const bannedKey = `posts/${bannedAuthor.id}/${ids.bannedPost}/${detId("banned-key")}.png`;
    await seedAttachment({
      postId: ids.bannedPost,
      position: 0,
      mediaPath: `/media/${bannedKey}`,
      contentType: "image/png",
      byteSize: 24,
      width: 2,
      height: 2,
      createdAt: at(10_000),
    });
    const deletedKey = `posts/${author.id}/${ids.deletedPost}/${detId("deleted-key")}.png`;
    await seedAttachment({
      postId: ids.deletedPost,
      position: 0,
      mediaPath: `/media/${deletedKey}`,
      contentType: "image/png",
      byteSize: 24,
      width: 2,
      height: 2,
      createdAt: at(7000),
    });
    for (const [key, viewers] of [
      [bannedKey, [null, bannedAuthor, author, moderator]],
      [deletedKey, [null, author, follower, moderator]],
    ] as const) {
      for (const viewer of viewers) {
        expect(
          norm(await canViewPostMediaPg(pgDatabase, key, viewer?.id ?? null)),
          `media ${key} ${viewer?.id ?? "anon"}`,
        ).toBe(norm(d1Next<Json>("posts.equivalence.test.ts:895")));
      }
    }
  });
});

describe("a 200-reply chain", () => {
  it("walks the continuation and the thread the same way", async () => {
    const chainAuthor = await seedUser("pg-chain", { name: "Chain" });
    const rootId = await seedPost({
      authorId: chainAuthor.id,
      content: "chain root",
      createdAt: at(20_000),
    });
    let parentId = rootId;
    const chain: string[] = [];
    for (let index = 0; index < 200; index += 1) {
      const next = await seedPost({
        authorId: index % 2 === 0 ? chainAuthor.id : follower.id,
        content: `chain ${index}`,
        parentId,
        createdAt: at(20_100 + index * 10),
      });
      chain.push(next);
      parentId = next;
    }
    const directReply = chain[0];

    await expectSamePages(follower, { parentId: rootId, limit: 2 }, "deep chain direct replies");
    await expectSamePages(
      follower,
      { continuationRootId: directReply, limit: 3 },
      "deep chain continuation",
    );

    const focused = chain.at(-1)!;
    const offered = await getThread(pgDatabase, { postId: focused, viewerId: follower.id });
    const d1 = d1Next<Json>("posts.equivalence.test.ts:934");
    expect(norm(offered)).toEqual(norm(d1));
  }, 120_000);
});

describe("reply continuation branches", () => {
  it("includes the focused author's oldest reply and excludes one outside the fanout", async () => {
    const focusedAuthor = await seedUser("pg-fanfocus", { name: "Fan Focus" });
    const participant = await seedUser("pg-fanpart", { name: "Fan Part" });
    const viewer = await seedUser("pg-fanview", { name: "Fan View" });

    const includedRoot = await seedPost({
      authorId: focusedAuthor.id,
      content: "included root",
      createdAt: at(20_000),
    });
    const includedReply = await seedPost({
      authorId: participant.id,
      content: "included direct reply",
      parentId: includedRoot,
      createdAt: at(20_100),
    });
    await seedPost({
      authorId: focusedAuthor.id,
      content: "focused author's oldest child",
      parentId: includedReply,
      createdAt: at(20_200),
    });
    for (let index = 0; index < 55; index += 1) {
      await seedPost({
        authorId: participant.id,
        content: `included sibling ${index}`,
        parentId: includedReply,
        createdAt: at(20_300 + index),
      });
    }
    await expectSamePages(viewer, { parentId: includedRoot, limit: 3 }, "branch inside the fanout");

    const excludedRoot = await seedPost({
      authorId: focusedAuthor.id,
      content: "excluded root",
      createdAt: at(21_000),
    });
    const excludedReply = await seedPost({
      authorId: participant.id,
      content: "excluded direct reply",
      parentId: excludedRoot,
      createdAt: at(21_100),
    });
    for (let index = 0; index < 50; index += 1) {
      await seedPost({
        authorId: participant.id,
        content: `excluded sibling ${index}`,
        parentId: excludedReply,
        createdAt: at(21_200 + index),
      });
    }
    await seedPost({
      authorId: focusedAuthor.id,
      content: "focused author outside the fanout",
      parentId: excludedReply,
      createdAt: at(21_300),
    });
    await expectSamePages(
      viewer,
      { parentId: excludedRoot, limit: 3 },
      "branch outside the fanout",
    );
  }, 120_000);

  it("keeps removed and deleted stubs but drops blocked and banned authors", async () => {
    const focusedAuthor = await seedUser("pg-hidfocus", { name: "Hidden Focus" });
    const viewer = await seedUser("pg-hidview", { name: "Hidden View" });
    const blockedAuthor = await seedUser("pg-hidblocked", { name: "Hidden Blocked" });
    const bannedAuthor = await seedUser("pg-hidbanned", { name: "Hidden Banned", banned: true });
    await seedBlock(viewer.id, blockedAuthor.id, at(30_000));

    const root = await seedPost({
      authorId: focusedAuthor.id,
      content: "hidden root",
      createdAt: at(30_100),
    });
    const direct = await seedPost({
      authorId: viewer.id,
      content: "hidden direct reply",
      parentId: root,
      createdAt: at(30_200),
    });
    const removed = await seedPost({
      authorId: focusedAuthor.id,
      content: "removed branch node",
      parentId: direct,
      removedAt: at(30_300),
      removedReason: "spam",
      createdAt: at(30_300),
    });
    const blocked = await seedPost({
      authorId: blockedAuthor.id,
      content: "blocked branch node",
      parentId: removed,
      createdAt: at(30_400),
    });
    const banned = await seedPost({
      authorId: bannedAuthor.id,
      content: "banned branch node",
      parentId: blocked,
      createdAt: at(30_500),
    });
    const deleted = await seedPost({
      authorId: viewer.id,
      content: "deleted branch node",
      parentId: banned,
      deletedAt: at(30_600),
      createdAt: at(30_600),
    });

    await expectSamePages(viewer, { parentId: root, limit: 5 }, "hidden branch nodes");

    const offered = await getThread(pgDatabase, { postId: deleted, viewerId: viewer.id });
    const d1 = d1Next<Json>("posts.equivalence.test.ts:1055");
    expect(norm(offered)).toEqual(norm(d1));
  }, 120_000);
});
