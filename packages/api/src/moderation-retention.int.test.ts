import { eq } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { appeal, moderationAction, report, user } from "@my-tuums/db/schema";
import { pruneModerationRecords } from "./moderation-retention.js";
import { createTestUser, seedPosts, setUserBan, truncateAll } from "./testing/harness.js";
import { closeDb, db } from "./testing/runtime.js";

/**
 * The twelve-month moderation retention (docs/product.md, "Moderation records"):
 * what the duty deletes and, as important, what it never touches.
 */

beforeEach(truncateAll);
afterAll(async () => {
  await truncateAll();
  await closeDb();
});

const DAY = 24 * 60 * 60 * 1000;
const monthsAgo = (months: number) => new Date(Date.now() - months * 31 * DAY);

async function action(
  id: string,
  kind: "post_removed" | "user_banned" | "user_suspended",
  targetId: string,
  createdAt: Date,
) {
  await db.insert(moderationAction).values({
    id,
    action: kind,
    targetType: kind === "post_removed" ? "post" : "user",
    targetId,
    createdAt,
  });
}

const actionIds = async () =>
  (await db.select({ id: moderationAction.id }).from(moderationAction)).map((row) => row.id).sort();

describe("moderation records past twelve months", () => {
  it("deletes decided records and keeps anything younger, with their appeals", async () => {
    const author = await createTestUser();
    const [flagged] = await seedPosts(author.id, 1);
    await action("old", "post_removed", flagged?.id ?? "", monthsAgo(13));
    await action("recent", "post_removed", flagged?.id ?? "", monthsAgo(11));
    await action("old-appealed", "post_removed", flagged?.id ?? "", monthsAgo(13));
    await db.insert(appeal).values({
      id: "closed-appeal",
      actionId: "old-appealed",
      appellantId: author.id,
      tokenNonce: "n1",
      reason: "no",
      status: "upheld",
      reviewedAt: monthsAgo(13),
    });
    await action("old-reviewed-lately", "post_removed", flagged?.id ?? "", monthsAgo(13));
    await db.insert(appeal).values({
      id: "recent-appeal",
      actionId: "old-reviewed-lately",
      appellantId: author.id,
      tokenNonce: "n2",
      reason: "no",
      status: "overturned",
      reviewedAt: monthsAgo(2),
    });

    expect(await pruneModerationRecords(db)).toMatchObject({ deletedActions: 2 });

    expect(await actionIds()).toEqual(["old-reviewed-lately", "recent"]);
    expect((await db.select({ id: appeal.id }).from(appeal)).map((row) => row.id)).toEqual([
      "recent-appeal",
    ]);
  });

  it("never deletes an open appeal's action, nor an unresolved report", async () => {
    const reporter = await createTestUser();
    const author = await createTestUser();
    const [flagged] = await seedPosts(author.id, 1);
    await action("contested", "post_removed", flagged?.id ?? "", monthsAgo(20));
    await db.insert(appeal).values({
      id: "open",
      actionId: "contested",
      appellantId: author.id,
      tokenNonce: "n1",
      reason: "no",
    });
    await db.insert(report).values([
      {
        reporterId: reporter.id,
        targetType: "post",
        targetId: flagged?.id ?? "",
        reason: "spam",
        createdAt: monthsAgo(20),
      },
      {
        reporterId: reporter.id,
        targetType: "user",
        targetId: author.id,
        reason: "spam",
        createdAt: monthsAgo(20),
        resolvedAt: monthsAgo(14),
        snapshotText: "evidence",
      },
    ]);

    expect(await pruneModerationRecords(db)).toMatchObject({
      deletedActions: 0,
      deletedReports: 1,
    });

    expect(await actionIds()).toEqual(["contested"]);
    expect(await db.select({ type: report.targetType }).from(report)).toEqual([{ type: "post" }]);
  });

  it("keeps the resolved reports about a target while an appeal against it is open or recent", async () => {
    const reporter = await createTestUser();
    const author = await createTestUser();
    const [open, recent, closed] = await seedPosts(author.id, 3);
    for (const [target, status, reviewedAt] of [
      [open, "open", null],
      [recent, "upheld", monthsAgo(2)],
      [closed, "upheld", monthsAgo(13)],
    ] as const) {
      const id = target?.id ?? "";
      await action(`action-${id}`, "post_removed", id, monthsAgo(14));
      await db.insert(appeal).values({
        id: `appeal-${id}`,
        actionId: `action-${id}`,
        appellantId: author.id,
        tokenNonce: `nonce-${id}`,
        reason: "no",
        status,
        reviewedAt,
      });
      await db.insert(report).values({
        reporterId: reporter.id,
        targetType: "post",
        targetId: id,
        reason: "spam",
        createdAt: monthsAgo(15),
        resolvedAt: monthsAgo(14),
        snapshotText: "evidence",
      });
    }

    expect(await pruneModerationRecords(db)).toMatchObject({
      deletedActions: 1,
      deletedReports: 1,
    });

    expect(
      (await db.select({ id: report.targetId }).from(report)).map((row) => row.id).sort(),
    ).toEqual([open?.id, recent?.id].sort());
  });

  it("keeps the record of a ban or suspension while it is in force, and no longer after", async () => {
    const banned = await createTestUser();
    const suspended = await createTestUser();
    const reporter = await createTestUser();
    await setUserBan(banned.id, { reason: "abuse", expiresAt: null });
    await setUserBan(suspended.id, { reason: "abuse", expiresAt: new Date(Date.now() + DAY) });
    await action("ban", "user_banned", banned.id, monthsAgo(14));
    await action("suspension", "user_suspended", suspended.id, monthsAgo(14));
    // The reports the ban rests on are kept with it.
    await db.insert(report).values({
      reporterId: reporter.id,
      targetType: "user",
      targetId: banned.id,
      reason: "harassment",
      createdAt: monthsAgo(15),
      resolvedAt: monthsAgo(14),
      snapshotText: "evidence",
    });

    expect(await pruneModerationRecords(db)).toMatchObject({
      deletedActions: 0,
      deletedReports: 0,
    });
    expect(await actionIds()).toEqual(["ban", "suspension"]);

    await db.update(user).set({ banned: false, banExpires: null }).where(eq(user.id, banned.id));
    await db
      .update(user)
      .set({ banExpires: new Date(Date.now() - DAY) })
      .where(eq(user.id, suspended.id));
    expect(await pruneModerationRecords(db)).toMatchObject({
      deletedActions: 2,
      deletedReports: 1,
    });
    expect(await actionIds()).toEqual([]);
  });

  it("works in bounded batches and says when more is left", async () => {
    const author = await createTestUser();
    const [flagged] = await seedPosts(author.id, 1);
    for (const id of ["a", "b", "c"]) {
      await action(id, "post_removed", flagged?.id ?? "", monthsAgo(13));
    }
    expect(await pruneModerationRecords(db, 2)).toEqual({
      deletedActions: 2,
      deletedReports: 0,
      hasMore: true,
    });
    expect(await pruneModerationRecords(db, 2)).toEqual({
      deletedActions: 1,
      deletedReports: 0,
      hasMore: false,
    });
  });
});
