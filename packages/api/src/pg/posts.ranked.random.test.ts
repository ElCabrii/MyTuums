import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import {
  follow as d1Follow,
  post as d1Post,
  postRepost as d1Repost,
  user as d1User,
  userBlock as d1Block,
} from "@my-tuums/db/schema";
import { drizzle } from "drizzle-orm/node-postgres";
import type { PgDatabase } from "@my-tuums/db/pg";
import * as pgSchema from "@my-tuums/db/pg/schema";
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
 * Five seeded worlds of 20 accounts, 300 posts (with replies, quotes, private,
 * removed, deleted and blocked-author rows) and 600 reposts with many tied
 * timestamps. For five viewers and all three scopes the builds must agree on
 * items AND features, and the full chronological continuation must agree page
 * for page at sizes 1, 7 and 50 from both an empty and a 20-item snapshot,
 * with no post ever repeated.
 */

const HOUR = 3_600_000;
const ROUNDS = 5;
const USERS = 20;
const POSTS = 300;
const REPOSTS = 600;
const VIEWER_INDEXES = [0, 1, 2, 3, 18];
const SCOPES: RankScope[] = ["global", "following", "discover"];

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

let pgDb: PgTestDatabase;
let pgDatabase: PgDatabase;
let client: Awaited<ReturnType<PgTestDatabase["connect"]>>;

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

interface World {
  viewers: TestUser[];
  users: TestUser[];
  posts: { id: string; authorId: string; createdAt: Date }[];
}

beforeAll(async () => {
  await truncateAll();
  pgDb = await createPgTestDatabase();
  client = await pgDb.connect();
  pgDatabase = drizzle(client, { schema: pgSchema });
});

afterAll(async () => {
  await truncateAll();
  client.release(true);
  await pgDb.drop();
  await closeDb();
});

function makeSnapshot(scope: RankScope, now: Date, items: D1Snapshot["items"]): D1Snapshot {
  return {
    id: randomUUID(),
    createdAt: now,
    scope,
    q: null,
    gameSlug: null,
    gameHashtagKey: null,
    items,
    hasInterests: false,
    expiresAt: new Date(now.getTime() + HOUR),
  };
}

it("matches D1 on every seeded world for five viewers and three scopes", async () => {
  for (let round = 0; round < ROUNDS; round += 1) {
    await truncateAll();
    await client.query('truncate table "user" cascade');
    const rng = mulberry32(0x9e3779b9 ^ (round * 2654435761));
    const rand = (max: number) => Math.floor(rng() * max);
    const pick = <T>(items: readonly T[]): T => {
      const item = items[rand(items.length)];
      if (item === undefined) throw new Error("pick: empty");
      return item;
    };
    const now = new Date(Date.UTC(2026, 9, 1 + round, 12));

    const users: TestUser[] = [];
    for (let index = 0; index < USERS; index += 1) {
      users.push(await createTestUser({ username: `r${round}u${index}` }));
    }
    // A private account is index 18, a permanently banned one index 19.
    await db
      .update(d1User)
      .set({ isPrivate: true })
      .where(eq(d1User.id, users[18]?.id ?? ""));
    await db
      .update(d1User)
      .set({ banned: true })
      .where(eq(d1User.id, users[19]?.id ?? ""));
    for (const user of users) await copyUser(user);

    const tags = ["#doom", "#hades", "#celeste", "#doom2016", "#indie"];
    const ids: string[] = [];
    const posts: World["posts"] = [];
    for (let index = 0; index < POSTS; index += 1) {
      const id = randomUUID();
      const author = pick(users);
      // Bucketed clock: many posts and reposts share a millisecond.
      const createdAt = new Date(now.getTime() - rand(60) * 10 * 60_000);
      const isPrivate = author.id === users[18]?.id && rand(2) === 0;
      const kind = rand(20);
      const values = {
        id,
        authorId: author.id,
        content: `round ${round} post ${index} ${pick(tags)} ${pick(tags)}`,
        createdAt,
        isPrivate,
        parentId: index > 0 && kind === 0 ? pick(ids) : null,
        removedAt: kind === 1 ? new Date(now.getTime() - HOUR) : null,
        removedReason: kind === 1 ? "test" : null,
        deletedAt: kind === 2 ? new Date(now.getTime() - HOUR) : null,
      };
      await db.insert(d1Post).values(values);
      await pgDatabase.insert(pg.post).values({
        id: values.id,
        authorId: values.authorId,
        content: values.content,
        createdAt: values.createdAt,
        isPrivate: values.isPrivate,
        parentId: values.parentId,
        removedAt: values.removedAt,
        removedReason: values.removedReason,
        deletedAt: values.deletedAt,
      });
      ids.push(id);
      posts.push({ id, authorId: author.id, createdAt });
    }

    // Every viewer follows a few accounts; every viewer blocks one account that
    // has posts, and one account blocks the viewer.
    for (const viewer of users.slice(0, 5)) {
      const followed = new Set<string>();
      for (let count = 0; count < 4; count += 1) {
        const target = pick(users);
        if (target.id === viewer.id || followed.has(target.id)) continue;
        followed.add(target.id);
        await db
          .insert(d1Follow)
          .values({ followerId: viewer.id, followingId: target.id })
          .onConflictDoNothing();
        await pgDatabase
          .insert(pg.follow)
          .values({ followerId: viewer.id, followingId: target.id })
          .onConflictDoNothing();
      }
      for (let count = 0; count < 2; count += 1) {
        const other = pick(users);
        if (other.id === viewer.id) continue;
        await db
          .insert(d1Block)
          .values({ blockerId: viewer.id, blockedId: other.id })
          .onConflictDoNothing();
        await pgDatabase
          .insert(pg.userBlock)
          .values({ blockerId: viewer.id, blockedId: other.id })
          .onConflictDoNothing();
        await db
          .insert(d1Block)
          .values({ blockerId: other.id, blockedId: viewer.id })
          .onConflictDoNothing();
        await pgDatabase
          .insert(pg.userBlock)
          .values({ blockerId: other.id, blockedId: viewer.id })
          .onConflictDoNothing();
      }
    }

    // 600 reposts over unique (post, user) pairs, many at the same instant and
    // some at the original's own timestamp.
    const pairs = new Set<string>();
    const reposts: { postId: string; userId: string; createdAt: Date }[] = [];
    for (let attempt = 0; attempt < REPOSTS * 20 && reposts.length < REPOSTS; attempt += 1) {
      const post = pick(posts);
      const user = pick(users);
      const key = `${post.id}:${user.id}`;
      if (pairs.has(key)) continue;
      pairs.add(key);
      const createdAt =
        reposts.length % 5 === 0
          ? post.createdAt
          : new Date(now.getTime() - rand(60) * 10 * 60_000);
      reposts.push({ postId: post.id, userId: user.id, createdAt });
    }
    for (let offset = 0; offset < reposts.length; offset += 30) {
      const slice = reposts.slice(offset, offset + 30);
      await db.insert(d1Repost).values(slice).onConflictDoNothing();
      await pgDatabase.insert(pg.postRepost).values(slice).onConflictDoNothing();
    }

    const viewers = VIEWER_INDEXES.map((index) => {
      const viewer = users[index];
      if (!viewer) throw new Error("no viewer");
      return viewer;
    });

    for (const viewer of viewers) {
      for (const scope of SCOPES) {
        const d1Observed: ObservedRankEntry[] = [];
        const pgObserved: RankObservedEntry[] = [];
        const d1 = await d1Build(db, {
          viewerId: viewer.id,
          scope,
          q: undefined,
          gameSlug: undefined,
          now,
          observe: (entries) => d1Observed.push(...entries),
        });
        const offered = await pgBuild(pgDatabase, {
          viewerId: viewer.id,
          scope,
          q: undefined,
          gameSlug: undefined,
          now,
          observe: (entries) => pgObserved.push(...entries),
        });
        expect(offered.items, `round ${round} ${scope} items`).toEqual(d1.items);
        expect(pgObserved, `round ${round} ${scope} features`).toEqual(d1Observed);

        // The expensive full walks rotate three viewer/scope pairs per round,
        // so all fifteen pairs are covered across the five worlds.
        const comboIndex = viewers.indexOf(viewer) * SCOPES.length + SCOPES.indexOf(scope);
        if (comboIndex % ROUNDS !== round) continue;
        const variants: D1Snapshot["items"][] = [[], d1.items.slice(0, 20)];
        for (const items of variants) {
          const snapshot = makeSnapshot(scope, now, items);
          const expected = await walkD1(viewer.id, snapshot, 50);
          for (const pageSize of [1, 7, 50] as const) {
            const walked = await walkPg(viewer.id, snapshot, pageSize);
            expect(walked, `round ${round} ${scope} page ${pageSize}`).toEqual(expected);
            expect(new Set(walked).size, `round ${round} ${scope} repeats`).toBe(walked.length);
          }
        }
      }
    }
  }
}, 360_000);

async function walkD1(viewerId: string, snapshot: D1Snapshot, pageSize: number): Promise<string[]> {
  const items: string[] = [];
  let after: { eventAt: string; postId: string } | undefined;
  for (let page = 0; page < POSTS * 2; page += 1) {
    const slice = await d1Continuation(db, { viewerId, snapshot, after, limit: pageSize });
    items.push(...slice.map((item) => item.postId));
    if (slice.length < pageSize) return items;
    const last = slice.at(-1);
    if (!last) return items;
    after = { eventAt: last.eventAt, postId: last.postId };
  }
  throw new Error("D1 continuation did not terminate");
}

async function walkPg(viewerId: string, snapshot: D1Snapshot, pageSize: number): Promise<string[]> {
  const items: string[] = [];
  let after: { eventAt: string; postId: string } | undefined;
  for (let page = 0; page < POSTS * 2; page += 1) {
    const slice = await pgContinuation(pgDatabase, { viewerId, snapshot, after, limit: pageSize });
    items.push(...slice.map((item) => item.postId));
    if (slice.length < pageSize) return items;
    const last = slice.at(-1);
    if (!last) return items;
    after = { eventAt: last.eventAt, postId: last.postId };
  }
  throw new Error("Postgres continuation did not terminate");
}
