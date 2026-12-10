import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { follow, followRequest, notification, user } from "@my-tuums/db/schema";
import { db } from "./testing/runtime.js";
import { createTestUser, failWrites, truncateAll } from "./testing/harness.js";
import { followUser, unfollowUser } from "./follow-lifecycle.js";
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
    await accept();
    expect(await db.select().from(followRequest)).toEqual([]);
    expect(await db.select().from(follow)).toHaveLength(1);
  });
});
