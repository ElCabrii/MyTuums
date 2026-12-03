import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { ORPCError } from "@orpc/server";
import { drizzle } from "drizzle-orm/node-postgres";
import type { PgDatabase } from "@my-tuums/db/pg";
import * as pgSchema from "@my-tuums/db/pg/schema";
import { createPgTestDatabase, type PgTestDatabase } from "@my-tuums/db/pg/testing";
import { buildRankSnapshot, type BuiltRankSnapshot } from "./feed-rank.js";
import { listPosts } from "./posts.js";
import { blockUser, unblockUser } from "./moderation.js";

/**
 * Four two-writer ranked races, 100 rounds each: two builds for one viewer,
 * a build against the viewer's account deletion, a page read against an
 * author block, and a page read against the snapshot's expiry cleanup.
 */

const ROUNDS = 100;
const HOUR = 3_600_000;
const NOW = new Date();

let pgDb: PgTestDatabase;
const viewer = "rank-race-viewer";
const author = "rank-race-author";
const other = "rank-race-other";
const sweeper = "rank-race-sweeper";

type Conn = { db: PgDatabase; release: () => void };

async function connect(): Promise<Conn> {
  const client = await pgDb.connect();
  return { db: drizzle(client, { schema: pgSchema }), release: () => client.release(true) };
}

async function insertUser(id: string): Promise<void> {
  await pgDb.pool.query(
    `insert into "user" (id, name, email, email_verified, username)
     values ($1, $1, $1 || '@example.test', true, $1) on conflict (id) do nothing`,
    [id],
  );
}

async function insertPost(id: string, authorId: string, content: string): Promise<void> {
  await pgDb.pool.query(
    `insert into post (id, author_id, content, created_at)
     values ($1, $2, $3, $4) on conflict (id) do nothing`,
    [id, authorId, content, new Date(NOW.getTime() - HOUR)],
  );
}

async function build(db: PgDatabase, viewerId: string, q: string | undefined = undefined) {
  return buildRankSnapshot(db, {
    viewerId,
    scope: "global",
    q,
    gameSlug: undefined,
    now: NOW,
  });
}

/** The ORPC code behind a refusal; these fixtures reject only with ORPCError. */
function errorCode(result: PromiseRejectedResult): string | undefined {
  // SAFETY: the fixture's refusals are ORPCError values, whose `code` is a string.
  return (result.reason as { code?: string }).code;
}

async function snapshotCount(viewerId: string): Promise<number> {
  const result = await pgDb.pool.query<{ n: number }>(
    "select count(*)::int as n from feed_rank_snapshot where viewer_id = $1",
    [viewerId],
  );
  return result.rows[0]?.n ?? 0;
}

beforeAll(async () => {
  pgDb = await createPgTestDatabase();
  for (const id of [viewer, author, other, sweeper]) await insertUser(id);
  for (let index = 0; index < 60; index += 1) {
    await insertPost(randomUUID(), index % 2 === 0 ? author : other, `rank race ${index}`);
  }
});

afterAll(async () => {
  await pgDb.drop();
});

describe("ranked writers", () => {
  it("two builds for one viewer keep the snapshot cap", async () => {
    const [one, two] = await Promise.all([connect(), connect()]);
    try {
      for (let round = 0; round < ROUNDS; round += 1) {
        const settled = await Promise.allSettled([build(one.db, viewer), build(two.db, viewer)]);
        for (const result of settled) {
          if (result.status === "rejected") throw result.reason;
        }
        expect(await snapshotCount(viewer), `round ${round}`).toBeLessThanOrEqual(10);
      }
      const rows = await pgDb.pool.query<{ viewer_id: string }>(
        "select viewer_id from feed_rank_snapshot",
      );
      expect(rows.rows.every((row) => row.viewer_id === viewer)).toBe(true);
      const ttl = await pgDb.pool.query<{ ok: boolean }>(
        `select bool_and(expires_at - created_at = interval '30 minutes') as ok
         from feed_rank_snapshot where viewer_id = $1`,
        [viewer],
      );
      expect(ttl.rows[0]?.ok).toBe(true);
    } finally {
      one.release();
      two.release();
    }
  }, 180_000);

  it("a build racing the viewer's account deletion leaves no snapshot and no raw error", async () => {
    const [one, two] = await Promise.all([connect(), connect()]);
    try {
      for (let round = 0; round < ROUNDS; round += 1) {
        const id = `rank-race-deleted-${round}`;
        await insertUser(id);
        const settled = await Promise.allSettled([
          build(one.db, id),
          two.db.execute(sql`delete from "user" where id = ${id}`),
        ]);
        for (const result of settled) {
          if (result.status === "rejected") {
            expect(result.reason, `round ${round}`).toBeInstanceOf(ORPCError);
          }
        }
        expect(await snapshotCount(id), `round ${round}`).toBe(0);
      }
    } finally {
      one.release();
      two.release();
    }
  }, 180_000);

  it("a page read racing an author block never keeps serving the author afterwards", async () => {
    const [one, two] = await Promise.all([connect(), connect()]);
    const marker = `rank-race-block-${randomUUID()}`;
    const target = randomUUID();
    await insertPost(target, author, marker);
    const snapshot = await build(pgDb.database, viewer, marker);
    try {
      for (let round = 0; round < ROUNDS; round += 1) {
        const settled = await Promise.allSettled([
          listPosts(one.db, {
            feed: "global",
            ranked: true,
            limit: 20,
            snapshotId: snapshot.id,
            q: marker,
            viewerId: viewer,
            now: NOW,
          }),
          blockUser(two.db, viewer, author),
        ]);
        expect(settled[0]?.status, `round ${round} read`).toBe("fulfilled");
        expect(settled[1]?.status, `round ${round} block`).toBe("fulfilled");
        const after = await listPosts(pgDb.database, {
          feed: "global",
          ranked: true,
          limit: 20,
          snapshotId: snapshot.id,
          q: marker,
          viewerId: viewer,
          now: NOW,
        });
        expect(
          after.items.map((item) => item.id),
          `round ${round}`,
        ).not.toContain(target);
        await unblockUser(pgDb.database, viewer, author);
      }
    } finally {
      one.release();
      two.release();
    }
  }, 180_000);

  it("a page read racing the snapshot cleanup answers a page or BAD_REQUEST", async () => {
    const [one, two] = await Promise.all([connect(), connect()]);
    try {
      for (let round = 0; round < ROUNDS; round += 1) {
        const marker = `rank-race-cleanup-${round}-${randomUUID()}`;
        const postId = randomUUID();
        await insertPost(postId, other, marker);
        const snapshot: BuiltRankSnapshot = await build(pgDb.database, viewer, marker);
        await pgDb.pool.query("update feed_rank_snapshot set expires_at = $1 where id = $2", [
          new Date(NOW.getTime() - HOUR),
          snapshot.id,
        ]);
        const settled = await Promise.allSettled([
          listPosts(one.db, {
            feed: "global",
            ranked: true,
            limit: 20,
            snapshotId: snapshot.id,
            q: marker,
            viewerId: viewer,
            now: NOW,
          }),
          two.db.execute(sql`delete from feed_rank_snapshot where id = ${snapshot.id}`),
        ]);
        if (settled[0]?.status === "rejected") {
          expect(settled[0].reason).toBeInstanceOf(ORPCError);
          expect(errorCode(settled[0])).toBe("BAD_REQUEST");
        }
        const rows = await pgDb.pool.query("select 1 from feed_rank_snapshot where id = $1", [
          snapshot.id,
        ]);
        expect(rows.rowCount, `round ${round}`).toBe(0);
      }
    } finally {
      one.release();
      two.release();
    }
  }, 180_000);

  it("a build sweeps another viewer's expired snapshots", async () => {
    const expiredId = randomUUID();
    await pgDb.pool.query(
      `insert into feed_rank_snapshot (id, viewer_id, scope, items, has_interests, created_at, expires_at)
       values ($1, $2, 'global', '[]'::jsonb, false, $3, $4)`,
      [expiredId, sweeper, new Date(NOW.getTime() - 2 * HOUR), new Date(NOW.getTime() - HOUR)],
    );
    await build(pgDb.database, viewer);
    const rows = await pgDb.pool.query("select 1 from feed_rank_snapshot where id = $1", [
      expiredId,
    ]);
    expect(rows.rowCount).toBe(0);
  });
});
