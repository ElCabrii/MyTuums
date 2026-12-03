import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { createPgDatabase, type PgDatabase } from "@my-tuums/db/pg";
import * as pg from "@my-tuums/db/pg/schema";
import { createPgTestDatabase, type PgTestDatabase } from "@my-tuums/db/pg/testing";
import {
  acceptFollowRequest,
  cancelFollowRequest,
  followUser,
  rejectFollowRequest,
  unfollowUser,
} from "./follow-lifecycle.js";
import { blockUser, unblockUser } from "./moderation.js";

/**
 * The two `../follow-lifecycle.int.test.ts` cases that are about one
 * transaction's own integrity: a failed approval leaves nothing behind, and
 * concurrent retries mint exactly one notice. The cross-implementation pair
 * races are in `follows.concurrent.test.ts`.
 */

let pgDb: PgTestDatabase;
let db: PgDatabase;

async function insertUser(privateAccount = false): Promise<string> {
  const id = randomUUID();
  await db.insert(pg.user).values({
    id,
    name: "Follow Fixture",
    email: `follow+${id}@example.test`,
    emailVerified: true,
    username: `f${id.replaceAll("-", "").slice(0, 10)}`,
    role: "user",
    isPrivate: privateAccount,
  });
  return id;
}

async function notifications(recipientId: string, type?: "follow" | "follow_request") {
  return db
    .select()
    .from(pg.notification)
    .where(
      and(
        eq(pg.notification.recipientId, recipientId),
        type === undefined ? undefined : eq(pg.notification.type, type),
      ),
    );
}

/** The Error a promise refused with; a test helper, not a branch on a raw value. */
async function rejectionOf(run: Promise<unknown>): Promise<Error> {
  try {
    await run;
  } catch (error) {
    if (error instanceof Error) return error;
    throw error;
  }
  throw new Error("expected a rejection");
}

beforeAll(async () => {
  pgDb = await createPgTestDatabase();
  db = createPgDatabase(pgDb.pool);
});
afterAll(async () => {
  await pgDb.drop();
});

it("retains the request and rolls back its notice when approval cannot commit", async () => {
  const target = await insertUser(true);
  const requester = await insertUser();
  await followUser(db, requester, target);
  expect(await notifications(target, "follow_request")).toHaveLength(1);

  await db.execute(sql`
    create function reject_follow_test() returns trigger language plpgsql as $$
    begin raise exception 'injected follow failure'; end $$`);
  await db.execute(sql`
    create trigger reject_follow_test before insert on follow
    for each row execute function reject_follow_test()`);
  try {
    await expect(acceptFollowRequest(db, requester, target)).rejects.toThrow();
    expect(
      await db.select().from(pg.followRequest).where(eq(pg.followRequest.targetId, target)),
    ).toHaveLength(1);
    expect(await notifications(target, "follow")).toHaveLength(0);
  } finally {
    await db.execute(sql`drop trigger reject_follow_test on follow`);
    await db.execute(sql`drop function reject_follow_test()`);
  }

  expect(await acceptFollowRequest(db, requester, target)).toBe(1);
  expect(
    await db.select().from(pg.followRequest).where(eq(pg.followRequest.targetId, target)),
  ).toHaveLength(0);
  expect(await db.select().from(pg.follow).where(eq(pg.follow.followingId, target))).toHaveLength(
    1,
  );
});

it.each([false, true])(
  "notifies once for concurrent follow and approval retries (private=%s)",
  async (isPrivate) => {
    const target = await insertUser(isPrivate);
    const requester = await insertUser();

    await Promise.all(Array.from({ length: 6 }, () => followUser(db, requester, target)));
    expect(await notifications(target)).toMatchObject([
      { type: isPrivate ? "follow_request" : "follow", actorId: requester },
    ]);

    if (isPrivate) {
      await Promise.all(
        Array.from({ length: 6 }, () => acceptFollowRequest(db, requester, target)),
      );
      expect(await notifications(target, "follow")).toHaveLength(1);
      expect(
        await db.select().from(pg.followRequest).where(eq(pg.followRequest.targetId, target)),
      ).toHaveLength(0);
    }

    expect(await db.select().from(pg.follow).where(eq(pg.follow.followingId, target))).toEqual([
      expect.objectContaining({ followerId: requester }),
    ]);
  },
);

/**
 * D1's answers, measured through the real procedures before this port:
 *   follow  by a deleted account  -> raw FOREIGN KEY error (a 500)
 *   follow  of a deleted account  -> NOT_FOUND "No such user."
 *   block   by a deleted account  -> raw FOREIGN KEY error (a 500)
 *   block   of a deleted account  -> NOT_FOUND "This account doesn't exist."
 *   unfollow by a deleted account -> success (a no-op)
 *   accept  with a deleted side   -> NOT_FOUND "No such follow request."
 * The port must return the same outcome class without ever handing the
 * caller the driver's SQL, values or SQLSTATE.
 */
it("answers a relationship write by or against a deleted account like D1", async () => {
  const target = await insertUser();
  const gone = await insertUser();
  await db.delete(pg.user).where(eq(pg.user.id, gone));

  // A deleted actor fails as D1's foreign key did, but as a clean 500.
  const followByGone = await rejectionOf(followUser(db, gone, target));
  expect(followByGone).toMatchObject({ code: "INTERNAL_SERVER_ERROR" });
  expect(followByGone.message).not.toMatch(/insert into|follower_id|23503/i);

  const blockByGone = await rejectionOf(blockUser(db, gone, target));
  expect(blockByGone).toMatchObject({ code: "INTERNAL_SERVER_ERROR" });

  // A deleted counterpart is the same NOT_FOUND D1 gives.
  await expect(followUser(db, target, gone)).rejects.toMatchObject({
    code: "NOT_FOUND",
    message: "No such user.",
  });
  await expect(blockUser(db, target, gone)).rejects.toMatchObject({
    code: "NOT_FOUND",
    message: "This account doesn't exist.",
  });

  // D1's no-ops stay no-ops.
  await expect(unfollowUser(db, gone, target)).resolves.toMatchObject({
    followerCount: 0,
    viewerIsFollowing: false,
  });
  await expect(acceptFollowRequest(db, gone, target)).rejects.toMatchObject({
    code: "NOT_FOUND",
    message: "No such follow request.",
  });
  await expect(rejectFollowRequest(db, target, gone)).resolves.toMatchObject({
    rejected: true,
  });
  await expect(cancelFollowRequest(db, gone, target)).resolves.toMatchObject({
    cancelled: true,
  });
  await expect(unblockUser(db, gone, target)).resolves.toMatchObject({ blocked: false });
  await expect(unblockUser(db, target, gone)).rejects.toMatchObject({
    code: "NOT_FOUND",
    message: "This account doesn't exist.",
  });

  expect(await db.select().from(pg.follow).where(eq(pg.follow.followingId, target))).toHaveLength(
    0,
  );
  expect(
    await db.select().from(pg.userBlock).where(eq(pg.userBlock.blockedId, target)),
  ).toHaveLength(0);
});

it("clears an old request when the account turns public and is followed", async () => {
  const target = await insertUser(true);
  const requester = await insertUser();
  await followUser(db, requester, target);
  await db.update(pg.user).set({ isPrivate: false }).where(eq(pg.user.id, target));
  await followUser(db, requester, target);

  expect(await db.select().from(pg.follow).where(eq(pg.follow.followingId, target))).toHaveLength(
    1,
  );
  expect(
    await db.select().from(pg.followRequest).where(eq(pg.followRequest.targetId, target)),
  ).toEqual([]);
});
