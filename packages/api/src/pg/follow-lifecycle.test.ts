import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { createPgDatabase, type PgDatabase } from "@my-tuums/db/pg";
import * as pg from "@my-tuums/db/pg/schema";
import { createPgTestDatabase, type PgTestDatabase } from "@my-tuums/db/pg/testing";
import { acceptFollowRequest, followUser } from "./follow-lifecycle.js";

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
