import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { follow, followRequest, notification, user, userBlock } from "@my-tuums/db/schema";
import { db } from "./testing/runtime.js";
import { createTestUser, failWrites, truncateAll } from "./testing/harness.js";
import {
  acceptFollowRequest,
  cancelFollowRequest,
  followUser,
  rejectFollowRequest,
  unfollowUser,
} from "./follow-lifecycle.js";
import { blockUser, unblockUser } from "./moderation.js";
import { acceptRequestAndReport } from "./users.js";

beforeEach(truncateAll);
afterAll(truncateAll);

describe("D1 follow lifecycle", () => {
  it.each([false, true])(
    "notifies once for concurrent follow and approval retries (private=%s)",
    async (isPrivate) => {
      const target = await createTestUser();
      const requester = await createTestUser();
      await db.update(user).set({ isPrivate }).where(eq(user.id, target.id));
      await Promise.all(
        Array.from({ length: 6 }, () => followUser(requester.context.db, requester.id, target.id)),
      );
      expect(
        await db.select().from(notification).where(eq(notification.recipientId, target.id)),
      ).toMatchObject([{ type: isPrivate ? "follow_request" : "follow", actorId: requester.id }]);
      if (isPrivate) {
        await Promise.all(
          Array.from({ length: 6 }, () =>
            acceptRequestAndReport(target.context.db, {
              requesterId: requester.id,
              targetId: target.id,
            }),
          ),
        );
        expect(
          await db
            .select()
            .from(notification)
            .where(and(eq(notification.recipientId, target.id), eq(notification.type, "follow"))),
        ).toHaveLength(1);
      }
      expect(await db.select().from(follow).where(eq(follow.followingId, target.id))).toMatchObject(
        [{ followerId: requester.id }],
      );
      expect(await db.select().from(followRequest)).toEqual([]);
    },
  );

  it("withdrawal racing approval leaves neither an edge nor a pending request", async () => {
    const target = await createTestUser();
    const requester = await createTestUser();
    await db.update(user).set({ isPrivate: true }).where(eq(user.id, target.id));
    await followUser(requester.context.db, requester.id, target.id);
    const [accepted, withdrawn] = await Promise.allSettled([
      acceptRequestAndReport(target.context.db, { requesterId: requester.id, targetId: target.id }),
      unfollowUser(requester.context.db, requester.id, target.id),
    ]);
    expect(withdrawn).toMatchObject({ status: "fulfilled" });
    if (accepted.status === "rejected")
      expect(accepted).toMatchObject({ reason: { code: "NOT_FOUND" } });
    expect(await db.select().from(follow)).toEqual([]);
    expect(await db.select().from(followRequest)).toEqual([]);
  });

  it("retains the request and rolls back its notice when approval cannot commit", async () => {
    const target = await createTestUser();
    const requester = await createTestUser();
    await db.update(user).set({ isPrivate: true }).where(eq(user.id, target.id));
    await followUser(requester.context.db, requester.id, target.id);
    expect(
      await db.select().from(notification).where(eq(notification.type, "follow_request")),
    ).toHaveLength(1);
    const accept = () =>
      acceptRequestAndReport(target.context.db, { requesterId: requester.id, targetId: target.id });
    const undo = await failWrites("insert on follow");
    try {
      await expect(accept()).rejects.toThrow();
      expect(await db.select().from(followRequest)).toHaveLength(1);
      expect(await db.select().from(notification).where(eq(notification.type, "follow"))).toEqual(
        [],
      );
    } finally {
      await undo();
    }
    expect(await accept()).toMatchObject({ followerCount: 1 });
    expect(await db.select().from(followRequest)).toEqual([]);
    expect(await db.select().from(follow)).toHaveLength(1);
  });
});

/**
 * D1's answers, measured through the real procedures before the Postgres port:
 *   follow  by a deleted account  -> raw FOREIGN KEY error (a 500)
 *   follow  of a deleted account  -> NOT_FOUND "No such user."
 *   block   by a deleted account  -> raw FOREIGN KEY error (a 500)
 *   block   of a deleted account  -> NOT_FOUND "This account doesn't exist."
 *   unfollow by a deleted account -> success (a no-op)
 *   accept  with a deleted side   -> NOT_FOUND "No such follow request."
 * The port must return the same outcome class without ever handing the
 * caller the driver's SQL, values or SQLSTATE.
 */
async function rejectionOf(run: Promise<unknown>): Promise<Error> {
  try {
    await run;
  } catch (error) {
    if (error instanceof Error) return error;
    throw error;
  }
  throw new Error("expected a rejection");
}

describe("relationship writes", () => {
  it("answers a relationship write by or against a deleted account like D1", async () => {
    const target = (await createTestUser()).id;
    const gone = (await createTestUser()).id;
    await db.delete(user).where(eq(user.id, gone));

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

    expect(await db.select().from(follow).where(eq(follow.followingId, target))).toHaveLength(0);
    expect(await db.select().from(userBlock).where(eq(userBlock.blockedId, target))).toHaveLength(
      0,
    );
  });

  it("clears an old request when the account turns public and is followed", async () => {
    const target = await createTestUser();
    const requester = await createTestUser();
    await db.update(user).set({ isPrivate: true }).where(eq(user.id, target.id));
    await followUser(db, requester.id, target.id);
    await db.update(user).set({ isPrivate: false }).where(eq(user.id, target.id));
    await followUser(db, requester.id, target.id);

    expect(await db.select().from(follow).where(eq(follow.followingId, target.id))).toHaveLength(1);
    expect(
      await db.select().from(followRequest).where(eq(followRequest.targetId, target.id)),
    ).toEqual([]);
  });
});
