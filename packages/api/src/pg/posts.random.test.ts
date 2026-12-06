import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { call } from "@orpc/server";
import { eq, getTableName, sql } from "drizzle-orm";
import { ORPCError } from "@orpc/server";
import {
  follow as d1Follow,
  game as d1Game,
  notification as d1Notification,
  post as d1Post,
  postAttachment as d1Attachment,
  postBookmark as d1Bookmark,
  postEdit as d1Edit,
  postLike as d1Like,
  postRepost as d1Repost,
  user as d1User,
  userBlock as d1Block,
} from "@my-tuums/db/schema";
import { createPgDatabase, type PgDatabase } from "@my-tuums/db/pg";
import * as pg from "@my-tuums/db/pg/schema";
import { createPgTestDatabase, type PgTestDatabase } from "@my-tuums/db/pg/testing";
import { closeDb, db } from "../testing/runtime.js";
import {
  anonContext,
  contextFor,
  createTestUser,
  truncateAll,
  type TestUser,
} from "../testing/harness.js";
import { appRouter } from "../router.js";
import { createRateLimiter } from "../rate-limit.js";
import { getThread, listPosts, type PostListInput } from "./posts.js";
import { searchPosts } from "./search.js";
import { deletePost, editPost } from "./post-mutations.js";
import { publishPost } from "./post-publication.js";
import {
  addPostBookmark,
  addPostReaction,
  removePostBookmark,
  removePostReaction,
} from "./post-reactions.js";

/**
 * A fixed-seed random walk of the whole post surface through BOTH stores:
 * one world, 200 interleaved writes, then D1's clocks copied into Postgres and
 * every list, thread and search compared for every viewer. A difference is a
 * bug in the port; the seed makes every failure reproducible.
 */

const SEED = 0x5eed_2026;
const MARKER = "rand-post-marker";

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

const rng = mulberry32(SEED);
const randInt = (max: number) => Math.floor(rng() * max);
const pick = <T>(items: readonly T[]): T => {
  const item = items[randInt(items.length)];
  if (item === undefined) throw new Error("pick: empty list");
  return item;
};
const chance = (probability: number) => rng() < probability;

let pgDb: PgTestDatabase;
let pgDatabase: PgDatabase;
const users: TestUser[] = [];
const postIds: string[] = [];
const BASE = Date.UTC(2026, 9, 1, 12, 0, 0);
const TIED = [0, 0, 0, 1, 1, 2, 3, 5, 8].map((offset) => new Date(BASE + offset * 1000));
const OLD = [new Date(BASE - 40 * 86_400_000), new Date(BASE - 70 * 86_400_000)];

const d1Context = (viewer: TestUser | null) =>
  viewer
    ? contextFor(viewer, createRateLimiter())
    : { ...anonContext, rateLimiter: createRateLimiter() };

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

const CONTENTS = [
  `${MARKER} plain words`,
  `${MARKER} #doom run`,
  "#doom and #hades",
  "battery at 100%",
  "finally caught them all in Pokémon",
  "secret words here",
  "another random thought",
  "tied bucket text",
  "old but gold",
];

async function seedPost(row: {
  id: string;
  authorId: string;
  content: string;
  parentId?: string | null;
  quotedPostId?: string | null;
  removedAt?: Date | null;
  removedReason?: string | null;
  deletedAt?: Date | null;
  editedAt?: Date | null;
  isPrivate?: boolean;
  createdAt: Date;
}): Promise<void> {
  const values = {
    id: row.id,
    authorId: row.authorId,
    content: row.content,
    parentId: row.parentId ?? null,
    quotedPostId: row.quotedPostId ?? null,
    removedAt: row.removedAt ?? null,
    removedReason: row.removedReason ?? null,
    deletedAt: row.deletedAt ?? null,
    editedAt: row.editedAt ?? null,
    isPrivate: row.isPrivate ?? false,
    createdAt: row.createdAt,
  };
  await db.insert(d1Post).values(values);
  await pgDatabase.insert(pg.post).values(values);
}

async function seedAttachment(
  postId: string,
  authorId: string,
  position: number,
  createdAt: Date,
): Promise<void> {
  const values = {
    id: randomUUID(),
    postId,
    position,
    mediaPath: `/media/posts/${authorId}/${postId}/${randomUUID()}.png`,
    contentType: "image/png",
    byteSize: 24,
    width: 2,
    height: 2,
    createdAt,
  };
  await db.insert(d1Attachment).values(values);
  await pgDatabase.insert(pg.postAttachment).values(values);
}

async function seedLike(postId: string, userId: string, createdAt: Date): Promise<void> {
  await db.insert(d1Like).values({ postId, userId, createdAt }).onConflictDoNothing();
  await pgDatabase.insert(pg.postLike).values({ postId, userId, createdAt }).onConflictDoNothing();
}

async function seedRepost(postId: string, userId: string, createdAt: Date): Promise<void> {
  await db.insert(d1Repost).values({ postId, userId, createdAt }).onConflictDoNothing();
  await pgDatabase
    .insert(pg.postRepost)
    .values({ postId, userId, createdAt })
    .onConflictDoNothing();
}

async function seedBookmark(postId: string, userId: string, createdAt: Date): Promise<void> {
  await db.insert(d1Bookmark).values({ postId, userId, createdAt }).onConflictDoNothing();
  await pgDatabase
    .insert(pg.postBookmark)
    .values({ postId, userId, createdAt })
    .onConflictDoNothing();
}

beforeAll(async () => {
  await truncateAll();
  pgDb = await createPgTestDatabase();
  pgDatabase = createPgDatabase(pgDb.pool);

  const accounts = [
    { username: "rand-normal" },
    { username: "rand-private", isPrivate: true },
    { username: "rand-moderator", role: "moderator" },
    { username: "rand-ban-perm", banned: true, banExpires: null },
    { username: "rand-ban-future", banned: true, banExpires: new Date(Date.now() + 3_600_000) },
    { username: "rand-ban-past", banned: true, banExpires: new Date(Date.now() - 3_600_000) },
    { username: "rand-ban-null", banned: null, banExpires: null },
    { username: "rand-normal-2" },
  ] as const;

  for (const account of accounts) {
    const testUser = await createTestUser({ username: account.username });
    const update: Partial<typeof d1User.$inferInsert> = {};
    if ("isPrivate" in account) update.isPrivate = account.isPrivate;
    if ("role" in account) update.role = account.role;
    if ("banned" in account) update.banned = account.banned;
    if ("banExpires" in account) update.banExpires = account.banExpires;
    if (Object.keys(update).length > 0) {
      await db.update(d1User).set(update).where(eq(d1User.id, testUser.id));
    }
    await copyUser(testUser);
    users.push(testUser);
  }

  // Follows and blocks, one direction per pair.
  for (let a = 0; a < users.length; a += 1) {
    for (let b = 0; b < users.length; b += 1) {
      if (a === b) continue;
      const from = users[a];
      const to = users[b];
      if (!from || !to) continue;
      const at = TIED[randInt(TIED.length)];
      if (at === undefined) throw new Error("no tie");
      if (chance(0.08)) {
        await db
          .insert(d1Block)
          .values({ blockerId: from.id, blockedId: to.id, createdAt: at })
          .onConflictDoNothing();
        await pgDatabase
          .insert(pg.userBlock)
          .values({ blockerId: from.id, blockedId: to.id, createdAt: at })
          .onConflictDoNothing();
      } else if (chance(0.2)) {
        await db
          .insert(d1Follow)
          .values({ followerId: from.id, followingId: to.id, createdAt: at });
        await pgDatabase
          .insert(pg.follow)
          .values({ followerId: from.id, followingId: to.id, createdAt: at });
      }
    }
  }

  const gameRow = {
    igdbId: 9101,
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
  await db.insert(d1Game).values({ ...gameRow, lastSyncedAt: new Date() });
  await pgDatabase.insert(pg.game).values(gameRow);

  // 100 posts: ties, replies, quotes, tombstones, private, old.
  for (let index = 0; index < 100; index += 1) {
    const author = pick(users);
    const id = randomUUID();
    const parent = index > 10 && chance(0.2) ? pick(postIds) : null;
    const quoted = index > 10 && chance(0.12) ? pick(postIds) : null;
    const content = pick(CONTENTS);
    const createdAt = index % 17 === 0 ? pick(OLD) : (TIED[randInt(TIED.length)] ?? new Date(BASE));
    const removed = chance(0.05);
    const deleted = !removed && chance(0.05);
    await seedPost({
      id,
      authorId: author.id,
      content,
      parentId: parent,
      quotedPostId: quoted,
      removedAt: removed ? createdAt : null,
      removedReason: removed ? "random removal" : null,
      deletedAt: deleted ? createdAt : null,
      isPrivate: chance(0.08),
      createdAt,
    });
    postIds.push(id);
    if (index < 15) {
      const count = 1 + randInt(2);
      for (let position = 0; position < count; position += 1) {
        await seedAttachment(id, author.id, position, createdAt);
      }
    }
  }

  // Likes, reposts and bookmarks over random pairs, with tied times.
  for (let index = 0; index < 180; index += 1) {
    const postId = pick(postIds);
    const actor = pick(users);
    const at = pick(TIED);
    const kind = rng();
    if (kind < 0.4) await seedLike(postId, actor.id, at);
    else if (kind < 0.8) await seedRepost(postId, actor.id, at);
    else await seedBookmark(postId, actor.id, at);
  }
});

afterAll(async () => {
  await truncateAll();
  await pgDb.drop();
  await closeDb();
});

/**
 * One call's settled result. The value keeps the call's own type, so each
 * action compares its domain fields without a cast.
 */
type Outcome<T> = { ok: true; value: T } | { ok: false; code: string | undefined };

interface CreateInput {
  content: string;
  parentId?: string;
  quotedPostId?: string;
  isPrivate: boolean;
}

async function settle<T>(run: () => Promise<T>): Promise<Outcome<T>> {
  try {
    return { ok: true, value: await run() };
  } catch (error) {
    return { ok: false, code: error instanceof ORPCError ? String(error.code) : undefined };
  }
}

function expectSameOutcome<T, U>(d1: Outcome<T>, offered: Outcome<U>, label: string) {
  expect(offered.ok, label).toBe(d1.ok);
  if (!d1.ok && !offered.ok) expect(offered.code, label).toBe(d1.code);
}

async function randomWrite(round: number): Promise<void> {
  const action = pick([
    "like",
    "unlike",
    "repost",
    "unrepost",
    "bookmark",
    "unbookmark",
    "edit",
    "delete",
    "publish",
  ] as const);
  const actor = pick(users);
  const target = pick(postIds);
  const label = `round ${round} ${action}`;
  const d1ContextForActor = d1Context(actor);

  if (action === "like" || action === "unlike") {
    const d1 = await settle(() =>
      call(
        action === "like" ? appRouter.post.like : appRouter.post.unlike,
        { postId: target },
        { context: d1ContextForActor },
      ),
    );
    const count = await settle(() =>
      action === "like"
        ? addPostReaction(pgDatabase, { postId: target, actorId: actor.id, kind: "like" })
        : removePostReaction(pgDatabase, { postId: target, actorId: actor.id, kind: "like" }),
    );
    expectSameOutcome(d1, count, label);
    if (d1.ok && count.ok) expect(count.value, label).toBe(d1.value.likeCount);
    return;
  }

  if (action === "repost" || action === "unrepost") {
    const d1 = await settle(() =>
      call(
        action === "repost" ? appRouter.post.repost : appRouter.post.unrepost,
        { postId: target },
        { context: d1ContextForActor },
      ),
    );
    const count = await settle(() =>
      action === "repost"
        ? addPostReaction(pgDatabase, { postId: target, actorId: actor.id, kind: "repost" })
        : removePostReaction(pgDatabase, { postId: target, actorId: actor.id, kind: "repost" }),
    );
    expectSameOutcome(d1, count, label);
    if (d1.ok && count.ok) expect(count.value, label).toBe(d1.value.repostCount);
    return;
  }

  if (action === "bookmark" || action === "unbookmark") {
    const d1 = await settle(() =>
      call(
        action === "bookmark" ? appRouter.post.bookmark : appRouter.post.unbookmark,
        { postId: target },
        { context: d1ContextForActor },
      ),
    );
    const offered = await settle(() =>
      action === "bookmark"
        ? addPostBookmark(pgDatabase, target, actor.id)
        : removePostBookmark(pgDatabase, target, actor.id),
    );
    expectSameOutcome(d1, offered, label);
    if (d1.ok && offered.ok) {
      expect(offered.value, label).toEqual(d1.value);
    }
    return;
  }

  if (action === "edit") {
    const content = `${MARKER} edited ${randomUUID()}`;
    const d1 = await settle(() =>
      call(appRouter.post.edit, { postId: target, content }, { context: d1ContextForActor }),
    );
    const offered = await settle(() => editPost(pgDatabase, actor.id, target, content));
    expectSameOutcome(d1, offered, label);
    if (d1.ok && offered.ok) {
      expect(offered.value.content, label).toBe(d1.value.content);
      expect(offered.value.editedAt === null, label).toBe(d1.value.editedAt === null);
    }
    return;
  }

  if (action === "delete") {
    const d1 = await settle(() =>
      call(appRouter.post.delete, { postId: target }, { context: d1ContextForActor }),
    );
    const offered = await settle(() => deletePost(pgDatabase, actor.id, target));
    expectSameOutcome(d1, offered, label);
    if (d1.ok && offered.ok) expect(offered.value.postId, label).toBe(d1.value.postId);
    return;
  }

  const content = `${MARKER} published ${round}`;
  const parent = chance(0.3) ? pick(postIds) : null;
  const quoted = !parent && chance(0.2) ? pick(postIds) : null;
  const planned = randomUUID();
  const createInput: CreateInput = { content, isPrivate: false };
  if (parent) createInput.parentId = parent;
  if (quoted) createInput.quotedPostId = quoted;
  const d1 = await settle(() =>
    call(appRouter.post.create, createInput, { context: d1ContextForActor }),
  );
  const postId = d1.ok ? d1.value.id : planned;
  const offered = await settle(() =>
    publishPost(pgDatabase, {
      postId,
      authorId: actor.id,
      content,
      parentId: parent,
      quotedPostId: quoted,
      isPrivate: false,
      attachments: [],
    }),
  );
  expectSameOutcome(d1, offered, label);
  if (d1.ok && offered.ok) {
    expect(
      {
        id: offered.value.id,
        content: offered.value.content,
        parentId: offered.value.parentId,
        quotedPostId: offered.value.quotedPostId,
      },
      label,
    ).toEqual({
      id: d1.value.id,
      content: d1.value.content,
      parentId: d1.value.parentId,
      quotedPostId: d1.value.quotedPostId,
    });
    postIds.push(postId);
  }
}

function tableRows<T>(rows: T[], key: (row: T) => string): T[] {
  return [...rows].sort((a, b) => key(a).localeCompare(key(b)));
}

describe("random post comparison", () => {
  it("applies 200 random writes to both stores with the same outcomes", async () => {
    for (let round = 0; round < 200; round += 1) {
      await randomWrite(round);
    }
  }, 120_000);

  it("copies D1's clocks into Postgres and compares every read", async () => {
    const d1Posts = await db
      .select({
        id: d1Post.id,
        createdAt: d1Post.createdAt,
        editedAt: d1Post.editedAt,
        removedAt: d1Post.removedAt,
        deletedAt: d1Post.deletedAt,
      })
      .from(d1Post);
    await pgDb.pool.query(
      `update post p set created_at = c.created_at, edited_at = c.edited_at,
         removed_at = c.removed_at, deleted_at = c.deleted_at
       from jsonb_to_recordset($1::jsonb)
         as c(id text, created_at timestamptz, edited_at timestamptz,
              removed_at timestamptz, deleted_at timestamptz)
       where p.id = c.id`,
      [
        JSON.stringify(
          d1Posts.map((row) => ({
            id: row.id,
            created_at: row.createdAt,
            edited_at: row.editedAt,
            removed_at: row.removedAt,
            deleted_at: row.deletedAt,
          })),
        ),
      ],
    );
    for (const table of [
      { d1: d1Like, pg: pg.postLike },
      { d1: d1Repost, pg: pg.postRepost },
      { d1: d1Bookmark, pg: pg.postBookmark },
    ]) {
      const rows = await db
        .select({ postId: table.d1.postId, userId: table.d1.userId, createdAt: table.d1.createdAt })
        .from(table.d1);
      await pgDb.pool.query(
        `update ${getTableName(table.pg)} t set created_at = c.created_at
         from jsonb_to_recordset($1::jsonb) as c(post_id text, user_id text, created_at timestamptz)
         where t.post_id = c.post_id and t.user_id = c.user_id`,
        [
          JSON.stringify(
            rows.map((row) => ({
              post_id: row.postId,
              user_id: row.userId,
              created_at: row.createdAt,
            })),
          ),
        ],
      );
    }

    // Final rows, without times or generated IDs.
    const d1PostRows = await db
      .select({
        id: d1Post.id,
        authorId: d1Post.authorId,
        content: d1Post.content,
        parentId: d1Post.parentId,
        quotedPostId: d1Post.quotedPostId,
        isPrivate: d1Post.isPrivate,
        removed: sql<boolean>`${d1Post.removedAt} is not null`,
        deleted: sql<boolean>`${d1Post.deletedAt} is not null`,
        edited: sql<boolean>`${d1Post.editedAt} is not null`,
        removedReason: d1Post.removedReason,
      })
      .from(d1Post);
    const pgPostRows = await pgDatabase
      .select({
        id: pg.post.id,
        authorId: pg.post.authorId,
        content: pg.post.content,
        parentId: pg.post.parentId,
        quotedPostId: pg.post.quotedPostId,
        isPrivate: pg.post.isPrivate,
        removed: sql<boolean>`${pg.post.removedAt} is not null`,
        deleted: sql<boolean>`${pg.post.deletedAt} is not null`,
        edited: sql<boolean>`${pg.post.editedAt} is not null`,
        removedReason: pg.post.removedReason,
      })
      .from(pg.post);
    const booleans = (row: (typeof d1PostRows)[number]) => ({
      ...row,
      isPrivate: Boolean(row.isPrivate),
      removed: Boolean(row.removed),
      deleted: Boolean(row.deleted),
      edited: Boolean(row.edited),
    });
    expect(tableRows(pgPostRows.map(booleans), (row) => row.id)).toEqual(
      tableRows(d1PostRows.map(booleans), (row) => row.id),
    );

    const d1EditRows = await db
      .select({ postId: d1Edit.postId, content: d1Edit.content })
      .from(d1Edit);
    const pgEditRows = await pgDatabase
      .select({ postId: pg.postEdit.postId, content: pg.postEdit.content })
      .from(pg.postEdit);
    expect(tableRows(pgEditRows, (row) => `${row.postId}:${row.content}`)).toEqual(
      tableRows(d1EditRows, (row) => `${row.postId}:${row.content}`),
    );

    for (const table of [
      { d1: d1Like, pg: pg.postLike },
      { d1: d1Repost, pg: pg.postRepost },
      { d1: d1Bookmark, pg: pg.postBookmark },
    ]) {
      const d1Rows = await db
        .select({ postId: table.d1.postId, userId: table.d1.userId })
        .from(table.d1);
      const pgRows = await pgDatabase
        .select({ postId: table.pg.postId, userId: table.pg.userId })
        .from(table.pg);
      expect(tableRows(pgRows, (row) => `${row.postId}:${row.userId}`)).toEqual(
        tableRows(d1Rows, (row) => `${row.postId}:${row.userId}`),
      );
    }

    const d1Notices = await db
      .select({
        recipientId: d1Notification.recipientId,
        actorId: d1Notification.actorId,
        type: d1Notification.type,
        postId: d1Notification.postId,
      })
      .from(d1Notification);
    const pgNotices = await pgDatabase
      .select({
        recipientId: pg.notification.recipientId,
        actorId: pg.notification.actorId,
        type: pg.notification.type,
        postId: pg.notification.postId,
      })
      .from(pg.notification);
    const noticeKey = (row: {
      recipientId: string;
      actorId: string | null;
      type: string;
      postId: string | null;
    }) => `${row.recipientId}:${row.actorId ?? ""}:${row.type}:${row.postId ?? ""}`;
    expect(tableRows(pgNotices, noticeKey)).toEqual(tableRows(d1Notices, noticeKey));

    const d1Attachments = await db
      .select({
        postId: d1Attachment.postId,
        position: d1Attachment.position,
        mediaPath: d1Attachment.mediaPath,
        contentType: d1Attachment.contentType,
        videoId: d1Attachment.videoId,
        byteSize: d1Attachment.byteSize,
        width: d1Attachment.width,
        height: d1Attachment.height,
      })
      .from(d1Attachment);
    const pgAttachments = await pgDatabase
      .select({
        postId: pg.postAttachment.postId,
        position: pg.postAttachment.position,
        mediaPath: pg.postAttachment.mediaPath,
        contentType: pg.postAttachment.contentType,
        videoId: pg.postAttachment.videoId,
        byteSize: pg.postAttachment.byteSize,
        width: pg.postAttachment.width,
        height: pg.postAttachment.height,
      })
      .from(pg.postAttachment);
    const attachmentKey = (row: { postId: string; position: number; mediaPath: string }) =>
      `${row.postId}:${row.position}:${row.mediaPath}`;
    expect(tableRows(pgAttachments, attachmentKey)).toEqual(
      tableRows(d1Attachments, attachmentKey),
    );

    // Every list mode, thread and search for every viewer.
    const topLevel = postIds[0];
    if (!topLevel) throw new Error("no top-level post");
    for (const viewer of [...users, null]) {
      const modes: PostListInput[] = [
        { feed: "global", limit: 7 },
        { feed: "following", limit: 5 },
        { authorId: viewer?.id ?? users[0]?.id, kind: "all", limit: 6 },
        { authorId: viewer?.id ?? users[0]?.id, includeReposts: true, kind: "all", limit: 6 },
        { feed: "bookmarks", limit: 6 },
        { parentId: topLevel, limit: 5 },
        { q: MARKER, limit: 6 },
        { gameSlug: "doom", limit: 6 },
      ];
      for (const input of modes) {
        if (!viewer && !input.parentId) continue;
        const d1Pages = await walk((cursor) =>
          call(appRouter.post.list, { ...input, cursor }, { context: d1Context(viewer) }),
        );
        const pgPages = await walk((cursor) =>
          listPosts(pgDatabase, { ...input, cursor, viewerId: viewer?.id ?? null }),
        );
        expect(pgPages, `${JSON.stringify(input)} ${viewer?.id ?? "anon"}`).toEqual(d1Pages);
      }
    }

    for (const postId of postIds) {
      for (const viewer of [...users, null]) {
        const [d1, offered] = await Promise.allSettled([
          call(appRouter.post.thread, { postId }, { context: d1Context(viewer) }),
          getThread(pgDatabase, { postId, viewerId: viewer?.id ?? null }),
        ]);
        if (d1.status === "fulfilled" && offered.status === "fulfilled") {
          expect(offered.value, `thread ${postId} ${viewer?.id ?? "anon"}`).toEqual(d1.value);
        } else {
          expect(offered.status, `thread ${postId} ${viewer?.id ?? "anon"}`).toBe(d1.status);
        }
      }
    }

    for (const viewer of users) {
      for (const q of [MARKER, "secret", "#doom", "percent", "Pokémon"]) {
        const d1Pages = await walk((cursor) =>
          call(appRouter.search.posts, { q, cursor, limit: 5 }, { context: d1Context(viewer) }),
        );
        const pgPages = await walk((cursor) =>
          searchPosts(pgDatabase, { q, viewerId: viewer.id, cursor, limit: 5 }),
        );
        expect(pgPages, `search ${q} ${viewer.id}`).toEqual(d1Pages);
      }
    }
  }, 120_000);
});

async function walk<T extends { nextCursor: string | null }>(
  fetch: (cursor?: string) => Promise<T>,
): Promise<T[]> {
  const pages: T[] = [];
  let cursor: string | undefined;
  for (let index = 0; index < 100; index += 1) {
    const page = await fetch(cursor);
    pages.push(page);
    if (!page.nextCursor) return pages;
    cursor = page.nextCursor;
  }
  throw new Error("page walk did not terminate");
}
