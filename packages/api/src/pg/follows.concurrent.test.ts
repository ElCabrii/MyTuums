import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { drizzle } from "drizzle-orm/node-postgres";
import { eq } from "drizzle-orm";
import { createPgDatabase, type PgDatabase } from "@my-tuums/db/pg";
import * as pgSchema from "@my-tuums/db/pg/schema";
import { createPgTestDatabase, type PgTestDatabase } from "@my-tuums/db/pg/testing";
import { acceptFollowRequest, followUser, unfollowUser } from "./follow-lifecycle.js";
import { blockUser, unblockUser } from "./moderation.js";
import { isRetryableTransactionError } from "./transactions.js";

/**
 * Eight two-writer races, each replayed 100 times on two real connections
 * with the two operations started together (not in a fixed order). After
 * every round: no follow survives a block, a private account never gains an
 * unapproved follower, retries mint one notice, one family holds one badge,
 * and a deadlock never reaches the caller.
 */

const ROUNDS = 100;
const S = {
  followBlock: "race-fb",
  acceptUnfollow: "race-au",
  acceptBlock: "race-ab",
  followPrivate: "race-fp",
  doubleFollow: "race-df",
  doubleAccept: "race-da",
  badge: "race-badge",
  crossBlock: "race-cb",
} as const;

let pgDb: PgTestDatabase;
let db: PgDatabase;

type Conn = { db: PgDatabase; release: () => void };

async function connect(): Promise<Conn> {
  const client = await pgDb.connect();
  return { db: drizzle(client, { schema: pgSchema }), release: () => client.release(true) };
}

async function insertRaceUser(id: string, isPrivate = false): Promise<void> {
  await pgDb.pool.query(
    `insert into "user" (id, name, email, email_verified, username, role, is_private)
     values ($1, $1, $1 || '@example.test', true, $1, 'user', $2)
     on conflict (id) do nothing`,
    [id, isPrivate],
  );
}

async function reset(ids: string[]): Promise<void> {
  await pgDb.pool.query(
    "delete from follow where follower_id = any($1) or following_id = any($1)",
    [ids],
  );
  await pgDb.pool.query(
    "delete from follow_request where requester_id = any($1) or target_id = any($1)",
    [ids],
  );
  await pgDb.pool.query(
    "delete from user_block where blocker_id = any($1) or blocked_id = any($1)",
    [ids],
  );
  await pgDb.pool.query("delete from notification where recipient_id = any($1)", [ids]);
  await pgDb.pool.query("delete from user_badge where user_id = any($1)", [ids]);
  await pgDb.pool.query(`update "user" set is_private = false where id = any($1)`, [ids]);
}

/** Run both operations at once and return their outcomes. */
async function race<T, U>(first: () => Promise<T>, second: () => Promise<U>) {
  const settled = await Promise.allSettled([first(), second()]);
  for (const result of settled) {
    if (result.status === "rejected" && result.reason instanceof Error) {
      expect(
        isRetryableTransactionError(result.reason),
        "a retryable error reached the caller",
      ).toBe(false);
    }
  }
  return settled;
}

function fulfilled<T>(result: PromiseSettledResult<T>): result is PromiseFulfilledResult<T> {
  return result.status === "fulfilled";
}

async function followState(followerId: string, followingId: string) {
  const follow = await pgDb.pool.query(
    "select 1 from follow where follower_id = $1 and following_id = $2",
    [followerId, followingId],
  );
  const request = await pgDb.pool.query(
    "select 1 from follow_request where requester_id = $1 and target_id = $2",
    [followerId, followingId],
  );
  return { edge: follow.rowCount === 1, request: request.rowCount === 1 };
}

async function notifications(recipientId: string, type?: string): Promise<number> {
  const result = await pgDb.pool.query<{ count: number }>(
    `select count(*)::int as count from notification where recipient_id = $1
      ${type === undefined ? "" : "and type = $2"}`,
    type === undefined ? [recipientId] : [recipientId, type],
  );
  return result.rows[0].count;
}

async function badgeRows(userId: string): Promise<string[]> {
  const result = await pgDb.pool.query<{ badge: string }>(
    "select badge from user_badge where user_id = $1",
    [userId],
  );
  return result.rows.map((row) => row.badge);
}

beforeAll(async () => {
  pgDb = await createPgTestDatabase();
  db = createPgDatabase(pgDb.pool);

  for (const prefix of Object.values(S)) {
    await insertRaceUser(`${prefix}-a`);
    await insertRaceUser(`${prefix}-b`);
    await insertRaceUser(`${prefix}-c`);
  }
  await insertRaceUser(`${S.badge}-d`);

  // 9,999 followers, under the 10,000 threshold that "rising_star" needs
  // *passing*. Two follows landing at once take the count to 10,001; without
  // the author lock neither sees the other's edge.
  await pgDb.pool.query(`
    insert into "user" (id, name, email, email_verified)
    select '${S.badge}-bulk-' || g, 'bulk', 'bulk' || g || '@example.test', true
    from generate_series(1, 9999) as g`);
  await pgDb.pool.query(`
    insert into follow (follower_id, following_id)
    select '${S.badge}-bulk-' || g, '${S.badge}-a' from generate_series(1, 9999) as g`);
});
afterAll(async () => {
  await pgDb.drop();
});

describe("two writers on one pair", () => {
  it("follow vs block: no follow survives the block", async () => {
    const [one, two] = await Promise.all([connect(), connect()]);
    try {
      for (let round = 0; round < ROUNDS; round += 1) {
        await reset([`${S.followBlock}-a`, `${S.followBlock}-c`]);
        await race(
          () => followUser(one.db, `${S.followBlock}-c`, `${S.followBlock}-a`),
          () => blockUser(two.db, `${S.followBlock}-a`, `${S.followBlock}-c`),
        );
        expect(await followState(`${S.followBlock}-c`, `${S.followBlock}-a`)).toEqual({
          edge: false,
          request: false,
        });
        expect(await followState(`${S.followBlock}-a`, `${S.followBlock}-c`)).toEqual({
          edge: false,
          request: false,
        });
        expect(await notifications(`${S.followBlock}-a`)).toBeLessThanOrEqual(1);
      }
    } finally {
      one.release();
      two.release();
    }
  });

  it("accept vs unfollow: neither the edge nor the request survives", async () => {
    const [one, two] = await Promise.all([connect(), connect()]);
    try {
      for (let round = 0; round < ROUNDS; round += 1) {
        await reset([`${S.acceptUnfollow}-b`, `${S.acceptUnfollow}-c`]);
        await pgDb.pool.query(`update "user" set is_private = true where id = $1`, [
          `${S.acceptUnfollow}-b`,
        ]);
        await followUser(db, `${S.acceptUnfollow}-c`, `${S.acceptUnfollow}-b`);

        const results = await race(
          () => acceptFollowRequest(one.db, `${S.acceptUnfollow}-c`, `${S.acceptUnfollow}-b`),
          () => unfollowUser(two.db, `${S.acceptUnfollow}-c`, `${S.acceptUnfollow}-b`),
        );
        expect(fulfilled(results[1]), "unfollow always succeeds").toBe(true);
        expect(await followState(`${S.acceptUnfollow}-c`, `${S.acceptUnfollow}-b`)).toEqual({
          edge: false,
          request: false,
        });
      }
    } finally {
      one.release();
      two.release();
    }
  });

  it("accept vs block: no follow survives the block", async () => {
    const [one, two] = await Promise.all([connect(), connect()]);
    try {
      for (let round = 0; round < ROUNDS; round += 1) {
        await reset([`${S.acceptBlock}-b`, `${S.acceptBlock}-c`]);
        await pgDb.pool.query(`update "user" set is_private = true where id = $1`, [
          `${S.acceptBlock}-b`,
        ]);
        await followUser(db, `${S.acceptBlock}-c`, `${S.acceptBlock}-b`);

        await race(
          () => acceptFollowRequest(one.db, `${S.acceptBlock}-c`, `${S.acceptBlock}-b`),
          () => blockUser(two.db, `${S.acceptBlock}-b`, `${S.acceptBlock}-c`),
        );
        expect(await followState(`${S.acceptBlock}-c`, `${S.acceptBlock}-b`)).toEqual({
          edge: false,
          request: false,
        });
        expect(await followState(`${S.acceptBlock}-b`, `${S.acceptBlock}-c`)).toEqual({
          edge: false,
          request: false,
        });
      }
    } finally {
      one.release();
      two.release();
    }
  });

  it("follow vs switch to private: exactly one of edge or pending request", async () => {
    const [one, two] = await Promise.all([connect(), connect()]);
    try {
      for (let round = 0; round < ROUNDS; round += 1) {
        await reset([`${S.followPrivate}-a`, `${S.followPrivate}-c`]);
        await race(
          () => followUser(one.db, `${S.followPrivate}-c`, `${S.followPrivate}-a`),
          // The same statement Better Auth's updateUser issues; the real path
          // is pinned in privacy.test.ts.
          () =>
            two.db
              .update(pgSchema.user)
              .set({ isPrivate: true })
              .where(eq(pgSchema.user.id, `${S.followPrivate}-a`)),
        );
        const state = await followState(`${S.followPrivate}-c`, `${S.followPrivate}-a`);
        // Every round starts with no edge and no request: the two serial
        // orders leave an edge (follow first) or a request (switch first).
        expect(state.edge !== state.request, JSON.stringify(state)).toBe(true);
      }
    } finally {
      one.release();
      two.release();
    }
  });

  it("double follow: one edge, one notice", async () => {
    const [one, two] = await Promise.all([connect(), connect()]);
    try {
      for (let round = 0; round < ROUNDS; round += 1) {
        await reset([`${S.doubleFollow}-a`, `${S.doubleFollow}-b`]);
        const results = await race(
          () => followUser(one.db, `${S.doubleFollow}-a`, `${S.doubleFollow}-b`),
          () => followUser(two.db, `${S.doubleFollow}-a`, `${S.doubleFollow}-b`),
        );
        expect(results.filter(fulfilled)).toHaveLength(2);
        expect(await followState(`${S.doubleFollow}-a`, `${S.doubleFollow}-b`)).toEqual({
          edge: true,
          request: false,
        });
        expect(await notifications(`${S.doubleFollow}-b`, "follow")).toBe(1);
      }
    } finally {
      one.release();
      two.release();
    }
  });

  it("double accept: one edge, one follow notice", async () => {
    const [one, two] = await Promise.all([connect(), connect()]);
    try {
      for (let round = 0; round < ROUNDS; round += 1) {
        await reset([`${S.doubleAccept}-a`, `${S.doubleAccept}-b`]);
        await pgDb.pool.query(`update "user" set is_private = true where id = $1`, [
          `${S.doubleAccept}-b`,
        ]);
        await followUser(db, `${S.doubleAccept}-a`, `${S.doubleAccept}-b`);
        expect(await notifications(`${S.doubleAccept}-b`, "follow_request")).toBe(1);

        await race(
          () => acceptFollowRequest(one.db, `${S.doubleAccept}-a`, `${S.doubleAccept}-b`),
          () => acceptFollowRequest(two.db, `${S.doubleAccept}-a`, `${S.doubleAccept}-b`),
        );
        expect(await followState(`${S.doubleAccept}-a`, `${S.doubleAccept}-b`)).toEqual({
          edge: true,
          request: false,
        });
        expect(await notifications(`${S.doubleAccept}-b`, "follow")).toBe(1);
      }
    } finally {
      one.release();
      two.release();
    }
  });

  it("two followers crossing a badge limit: one row, the higher tier", async () => {
    const [one, two] = await Promise.all([connect(), connect()]);
    const target = `${S.badge}-a`;
    try {
      for (let round = 0; round < ROUNDS; round += 1) {
        await reset([`${S.badge}-c`, `${S.badge}-d`]);
        await pgDb.pool.query("delete from user_badge where user_id = $1", [target]);
        await pgDb.pool.query("delete from notification where recipient_id = $1", [target]);
        expect(await badgeRows(target)).toEqual([]);

        const results = await race(
          () => followUser(one.db, `${S.badge}-c`, target),
          () => followUser(two.db, `${S.badge}-d`, target),
        );
        expect(results.filter(fulfilled)).toHaveLength(2);
        expect(await followState(`${S.badge}-c`, target)).toEqual({ edge: true, request: false });
        expect(await followState(`${S.badge}-d`, target)).toEqual({ edge: true, request: false });
        expect(await badgeRows(target)).toEqual(["rising_star"]);
      }
    } finally {
      one.release();
      two.release();
    }
  });

  it("A blocks B while B blocks A: both succeed, no deadlock", async () => {
    const [one, two] = await Promise.all([connect(), connect()]);
    try {
      for (let round = 0; round < ROUNDS; round += 1) {
        await reset([`${S.crossBlock}-a`, `${S.crossBlock}-b`]);
        const results = await race(
          () => blockUser(one.db, `${S.crossBlock}-a`, `${S.crossBlock}-b`),
          () => blockUser(two.db, `${S.crossBlock}-b`, `${S.crossBlock}-a`),
        );
        expect(results.filter(fulfilled)).toHaveLength(2);
        const blocks = await pgDb.pool.query(
          "select blocker_id from user_block where blocker_id = any($1)",
          [[`${S.crossBlock}-a`, `${S.crossBlock}-b`]],
        );
        expect(blocks.rowCount).toBe(2);
        // Both block writers still serialize: an unblock is the only write
        // that can remove one, and a follow is refused from either side.
        await expect(
          followUser(db, `${S.crossBlock}-a`, `${S.crossBlock}-b`),
        ).rejects.toMatchObject({ code: "BAD_REQUEST" });
        await unblockUser(db, `${S.crossBlock}-a`, `${S.crossBlock}-b`);
        await unblockUser(db, `${S.crossBlock}-b`, `${S.crossBlock}-a`);
      }
    } finally {
      one.release();
      two.release();
    }
  });
});
