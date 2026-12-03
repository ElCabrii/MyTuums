import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { call } from "@orpc/server";
import { eq } from "drizzle-orm";
import { closeDb, db } from "../testing/runtime.js";
import {
  anonContext,
  contextFor,
  createTestUser,
  truncateAll,
  type TestUser,
} from "../testing/harness.js";
import { appRouter } from "../router.js";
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
import { createPgDatabase, type PgDatabase } from "@my-tuums/db/pg";
import * as pg from "@my-tuums/db/pg/schema";
import { createPgTestDatabase, type PgTestDatabase } from "@my-tuums/db/pg/testing";
import { publicPostHead as publicPostHeadD1 } from "../public-post-head.js";
import { canViewPostMedia as canViewPostMediaD1 } from "../post-media.js";
import { resolveLinkCard } from "../link-card.js";
import { createRateLimiter } from "../rate-limit.js";
import { listPosts, getThread, type PostListInput } from "./posts.js";
import { searchPosts } from "./search.js";
import { publicPostHead as publicPostHeadPg } from "./public-post-head.js";
import { canViewPostMedia as canViewPostMediaPg } from "./post-media.js";
import { readCachedLinkCard } from "./link-card.js";

/**
 * One rich fixture through D1 and Postgres: every chronological list mode,
 * every viewer, every page, threads, search, public heads, media permission
 * and the cached link card. A difference is a bug in the port.
 */

let pgDb: PgTestDatabase;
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

async function seedUser(
  username: string,
  opts: { name?: string; isPrivate?: boolean; banned?: boolean } = {},
): Promise<TestUser> {
  const testUser = await createTestUser({ username, name: opts.name });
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
  const id = row.id ?? randomUUID();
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
  await pgDatabase.insert(pg.post).values(values);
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
  const id = row.id ?? randomUUID();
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
  await pgDatabase.insert(pg.postAttachment).values(values);
  return id;
}

async function seedLike(postId: string, userId: string, createdAt: Date): Promise<void> {
  await db.insert(d1Like).values({ postId, userId, createdAt });
  await pgDatabase.insert(pg.postLike).values({ postId, userId, createdAt });
}

async function seedRepost(postId: string, userId: string, createdAt: Date): Promise<void> {
  await db.insert(d1Repost).values({ postId, userId, createdAt });
  await pgDatabase.insert(pg.postRepost).values({ postId, userId, createdAt });
}

async function seedBookmark(postId: string, userId: string, createdAt: Date): Promise<void> {
  await db.insert(d1Bookmark).values({ postId, userId, createdAt });
  await pgDatabase.insert(pg.postBookmark).values({ postId, userId, createdAt });
}

async function seedFollow(followerId: string, followingId: string, createdAt: Date): Promise<void> {
  await db.insert(d1Follow).values({ followerId, followingId, createdAt });
  await pgDatabase.insert(pg.follow).values({ followerId, followingId, createdAt });
}

async function seedBlock(blockerId: string, blockedId: string, createdAt: Date): Promise<void> {
  await db.insert(d1Block).values({ blockerId, blockedId, createdAt });
  await pgDatabase.insert(pg.userBlock).values({ blockerId, blockedId, createdAt });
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
  pgDb = await createPgTestDatabase();
  pgDatabase = createPgDatabase(pgDb.pool);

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
  await pgDatabase.update(pg.user).set({ role: "moderator" }).where(eq(pg.user.id, moderator.id));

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

  const videoId = randomUUID();
  await db.insert(d1Video).values({
    id: videoId,
    authorId: author.id,
    postId: ids.videoPost,
    state: "published",
    byteSize: 100,
    streamCreatorId: `mytuums-test:${videoId}`,
    streamUid: videoId.replaceAll("-", ""),
    playback: { width: 640, height: 360, duration: 4.5, captionLanguage: "en" },
    expiresAt: at(3_600_000),
  });
  await pgDatabase.insert(pg.video).values({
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

  await seedLike(ids.publicRoot, follower.id, at(14_000));
  await seedLike(ids.publicRoot, stranger.id, at(14_100));
  await seedRepost(ids.publicRoot, follower.id, at(14_200));
  await seedRepost(ids.publicRoot, stranger.id, at(14_300));

  await seedBookmark(ids.publicRoot, follower.id, at(14_400));
  await seedBookmark(ids.quote, follower.id, at(14_500));
  await seedBookmark(ids.older1, follower.id, at(14_600));
  await seedBookmark(ids.deletedPost, follower.id, at(14_700));
  await seedBookmark(ids.removedPost, follower.id, at(14_800));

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
  await db.insert(d1Game).values({ ...gameRow, lastSyncedAt: at(0) });
  await pgDatabase.insert(pg.game).values(gameRow);

  const cardUrl = "https://example.com/card";
  await db.insert(d1LinkCard).values({
    url: cardUrl,
    domain: "example.com",
    title: "A card",
    description: "Description",
    fetchedAt: new Date(),
  });
  await pgDatabase.insert(pg.linkCard).values({
    id: randomUUID(),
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
  await pgDatabase.insert(pg.linkCard).values({
    id: randomUUID(),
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
  await pgDb.drop();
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
function errorCode(result: PromiseRejectedResult): string | undefined {
  // SAFETY: the fixture's refusals are ORPCError values, whose `code` is a string.
  return (result.reason as { code?: string }).code;
}

async function expectSamePages(viewer: TestUser | null, input: PostListInput, message: string) {
  const fetchers = viewerList(viewer, input);
  const [d1Pages, pgPages] = await Promise.all([walk(fetchers.d1), walk(fetchers.pg)]);
  expect(pgPages, message).toEqual(d1Pages);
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
    }
  });

  it("serves anonymous readers the reply modes and threads, and refuses the feeds", async () => {
    await expectSamePages(null, { parentId: ids.publicRoot, limit: 2 }, "anon replies");
    await expectSamePages(null, { continuationRootId: ids.reply1, limit: 2 }, "anon continuation");
    for (const input of [
      { feed: "global" },
      { feed: "bookmarks" },
      { feed: "following" },
    ] as const) {
      const [d1, offered] = await Promise.allSettled([
        call(appRouter.post.list, input, { context: d1Context(null) }),
        listPosts(pgDatabase, { ...input, viewerId: null }),
      ]);
      expect(d1.status).toBe("rejected");
      expect(offered.status).toBe("rejected");
      if (d1.status === "rejected" && offered.status === "rejected") {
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
      ]) {
        const [d1, offered] = await Promise.allSettled([
          call(appRouter.post.thread, { postId }, { context: d1Context(viewer) }),
          getThread(pgDatabase, { postId, viewerId: viewer?.id ?? null }),
        ]);
        if (d1.status === "fulfilled" && offered.status === "fulfilled") {
          expect(offered.value, `thread ${postId} ${viewer?.id ?? "anon"}`).toEqual(d1.value);
        } else {
          expect(offered.status, `thread ${postId} ${viewer?.id ?? "anon"}`).toBe(d1.status);
          if (d1.status === "rejected" && offered.status === "rejected") {
            expect(errorCode(offered)).toBe(errorCode(d1));
          }
        }
      }
    }
  });

  it("answers search.posts identically", async () => {
    for (const viewer of [author, follower, stranger, blockedByAuthor, blocksAuthor]) {
      for (const q of ["hello", "secret", "edited", "reply", "doom", "nothing-matches"]) {
        const [d1Pages, pgPages] = await Promise.all([
          walk((cursor) =>
            call(appRouter.search.posts, { q, cursor, limit: 3 }, { context: d1Context(viewer) }),
          ),
          walk((cursor) => searchPosts(pgDatabase, { q, viewerId: viewer.id, cursor, limit: 3 })),
        ]);
        expect(pgPages, `search ${q} ${viewer.id}`).toEqual(d1Pages);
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
      expect(await publicPostHeadPg(pgDatabase, postId), postId).toEqual(
        await publicPostHeadD1(db, postId),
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
        await canViewPostMediaPg(pgDatabase, key, viewer?.id ?? null),
        `public image ${viewer?.id ?? "anon"}`,
      ).toBe(await canViewPostMediaD1(db, key, viewer?.id ?? null));
    }

    const removedKey = `posts/${author.id}/${ids.removedPost}/${randomUUID()}.png`;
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
        await canViewPostMediaPg(pgDatabase, removedKey, viewer?.id ?? null),
        `removed image ${viewer?.id ?? "anon"}`,
      ).toBe(await canViewPostMediaD1(db, removedKey, viewer?.id ?? null));
    }

    expect(await canViewPostMediaPg(pgDatabase, "no/such/key.png", author.id)).toBe(
      await canViewPostMediaD1(db, "no/such/key.png", author.id),
    );
    expect(await canViewPostMediaPg(pgDatabase, "no/such/key.png", null)).toBe(
      await canViewPostMediaD1(db, "no/such/key.png", null),
    );

    // A banned author and an author-deleted post: the ban and the tombstone
    // both close the file, even to the author.
    const bannedKey = `posts/${bannedAuthor.id}/${ids.bannedPost}/${randomUUID()}.png`;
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
    const deletedKey = `posts/${author.id}/${ids.deletedPost}/${randomUUID()}.png`;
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
          await canViewPostMediaPg(pgDatabase, key, viewer?.id ?? null),
          `media ${key} ${viewer?.id ?? "anon"}`,
        ).toBe(await canViewPostMediaD1(db, key, viewer?.id ?? null));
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
    const [d1, offered] = await Promise.all([
      call(appRouter.post.thread, { postId: focused }, { context: d1Context(follower) }),
      getThread(pgDatabase, { postId: focused, viewerId: follower.id }),
    ]);
    expect(offered).toEqual(d1);
  }, 120_000);
});
