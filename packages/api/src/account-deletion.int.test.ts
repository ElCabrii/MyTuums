import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  mediaIntent,
  moderationAction,
  moderationEmail,
  notification,
  post,
  postAttachment,
  report,
  user,
  verification,
} from "@my-tuums/db/schema";
import { purgeDeletedAccounts, queueDeletionReminders } from "./account-deletion.js";
import { deliverModerationEmails } from "./moderation-email.js";
import {
  createTestUser,
  seedPosts,
  setUserBan,
  testEmailSender,
  truncateAll,
} from "./testing/harness.js";
import { restRequest } from "./testing/rest.js";
import { appealToken, closeDb, db, webOrigin } from "./testing/runtime.js";

/**
 * The purge and the reminder: the maintenance duties behind account deletion.
 * Cascades and cleanup triggers are the existing deletion path
 * (packages/db behavior tests); these prove the duties call it only for the
 * right accounts, in bounded and repeatable batches.
 */

beforeEach(truncateAll);
afterAll(async () => {
  await truncateAll();
  await closeDb();
});

const DAY = 24 * 60 * 60 * 1000;

/** Marks an account as deactivated with its purge `daysFromNow` days away (negative: overdue). */
async function schedule(id: string, daysFromNow: number) {
  await db
    .update(user)
    .set({
      deletionRequestedAt: new Date(Date.now() + (daysFromNow - 30) * DAY),
      deletionScheduledFor: new Date(Date.now() + daysFromNow * DAY),
    })
    .where(eq(user.id, id));
}

const exists = async (id: string) =>
  (await db.select({ id: user.id }).from(user).where(eq(user.id, id))).length === 1;

describe("purging deactivated accounts", () => {
  it("deletes only accounts whose grace period has ended", async () => {
    const overdue = await createTestUser();
    const waiting = await createTestUser();
    const active = await createTestUser();
    await schedule(overdue.id, -1);
    await schedule(waiting.id, 5);

    expect(await purgeDeletedAccounts(db)).toEqual({ purged: 1, hasMore: false });

    expect(await exists(overdue.id)).toBe(false);
    expect(await exists(waiting.id)).toBe(true);
    expect(await exists(active.id)).toBe(true);
  });

  it("is batched, oldest first, and a replay finds nothing left", async () => {
    const accounts = await Promise.all([createTestUser(), createTestUser(), createTestUser()]);
    await schedule(accounts[0].id, -3);
    await schedule(accounts[1].id, -2);
    await schedule(accounts[2].id, -1);

    expect(await purgeDeletedAccounts(db, 2)).toEqual({ purged: 2, hasMore: true });
    expect(await exists(accounts[0].id)).toBe(false);
    expect(await exists(accounts[1].id)).toBe(false);
    expect(await exists(accounts[2].id)).toBe(true);

    expect(await purgeDeletedAccounts(db, 2)).toEqual({ purged: 1, hasMore: false });
    expect(await purgeDeletedAccounts(db, 2)).toEqual({ purged: 0, hasMore: false });
  });

  it("leaves an account alone that signed in after the purge picked it", async () => {
    const account = await createTestUser();
    await schedule(account.id, -1);
    // The cancel lands between the purge's read and its delete: the delete re-checks.
    await db
      .update(user)
      .set({ deletionRequestedAt: null, deletionScheduledFor: null })
      .where(eq(user.id, account.id));
    expect(await purgeDeletedAccounts(db)).toEqual({ purged: 0, hasMore: false });
    expect(await exists(account.id)).toBe(true);
  });

  it("removes what the account owned and records the media cleanup it leaves behind", async () => {
    const leaving = await createTestUser();
    const other = await createTestUser();
    await db
      .update(user)
      .set({ image: "/media/profiles/leaving.webp", imageOriginal: "/media/profiles/leaving.png" })
      .where(eq(user.id, leaving.id));
    const [own] = await seedPosts(leaving.id, 1);
    const [reply] = await seedPosts(other.id, 1, { parentId: own?.id ?? "" });
    await db.insert(postAttachment).values({
      postId: own?.id ?? "",
      position: 0,
      mediaPath: "/media/posts/leaving-1.webp",
      contentType: "image/webp",
      byteSize: 10,
      width: 1,
      height: 1,
    });
    await db.insert(verification).values({
      id: "reset-1",
      identifier: "reset-password:abc",
      value: leaving.id,
      expiresAt: new Date(Date.now() + DAY),
    });
    await schedule(leaving.id, -1);

    await purgeDeletedAccounts(db);

    expect(await exists(leaving.id)).toBe(false);
    // Their post and the replies under it go with them; other people's own posts stay.
    expect(
      await db
        .select({ id: post.id })
        .from(post)
        .where(inArray(post.id, [own?.id ?? "", reply?.id ?? ""])),
    ).toEqual([]);
    expect(await db.select().from(verification)).toHaveLength(0);
    const cleanup = await db.select().from(mediaIntent).where(eq(mediaIntent.kind, "cleanup"));
    expect(
      cleanup
        .flatMap((row) => row.paths)
        .filter((path) => path !== null)
        .sort(),
    ).toEqual([
      "/media/posts/leaving-1.webp",
      "/media/profiles/leaving.png",
      "/media/profiles/leaving.webp",
    ]);
  });

  it("keeps moderation records as the audit log always has", async () => {
    const leaving = await createTestUser();
    const reporter = await createTestUser();
    const [flagged] = await seedPosts(leaving.id, 1);
    await db.insert(report).values({
      reporterId: reporter.id,
      targetType: "post",
      targetId: flagged?.id ?? "",
      reason: "spam",
      snapshotText: "the words that were reported",
    });
    await db.insert(moderationAction).values({
      id: "action-1",
      action: "post_removed",
      actorId: reporter.id,
      targetType: "post",
      targetId: flagged?.id ?? "",
      reason: "spam",
    });
    await setUserBan(leaving.id, { reason: "earlier", expiresAt: new Date(Date.now() - DAY) });
    await schedule(leaving.id, -1);

    await purgeDeletedAccounts(db);

    expect(await db.select({ id: moderationAction.id }).from(moderationAction)).toEqual([
      { id: "action-1" },
    ]);
    expect(await db.select({ text: report.snapshotText }).from(report)).toEqual([
      { text: "the words that were reported" },
    ]);
    expect(await exists(reporter.id)).toBe(true);
  });

  it("never leaves a notification pointing at the deleted account's actions broken", async () => {
    const leaving = await createTestUser();
    const author = await createTestUser();
    const [theirs] = await seedPosts(author.id, 1);
    await db.insert(notification).values({
      id: "n-like",
      recipientId: author.id,
      actorId: leaving.id,
      type: "like",
      postId: theirs?.id ?? "",
    });
    await schedule(leaving.id, -1);
    await purgeDeletedAccounts(db);
    // The row stays for the author with its actor link cleared, and the list leaves it out.
    const [row] = await db.select().from(notification).where(eq(notification.id, "n-like"));
    expect(row?.actorId).toBeNull();
    const listed = await restRequest("/api/v1/notifications", {}, author);
    expect(listed.status).toBe(200);
    expect(await listed.json()).toMatchObject({ items: [] });
  });
});

describe("the reminder email", () => {
  const services = () => ({
    db,
    emailSender: testEmailSender,
    webOrigin,
    appealToken,
    requestId: "test-request-id",
  });

  it("queues once, three days before the purge, and not before", async () => {
    const soon = await createTestUser();
    const later = await createTestUser();
    await schedule(soon.id, 2.5);
    await schedule(later.id, 10);

    expect(await queueDeletionReminders(db)).toBe(1);
    expect(await queueDeletionReminders(db)).toBe(0);

    const queued = await db.select().from(moderationEmail);
    expect(queued.map((row) => row.userId)).toEqual([soon.id]);
    expect(queued[0]?.content).toMatchObject({ kind: "account_deletion_reminder" });
  });

  it("is delivered in the account's language and carries no secret", async () => {
    const fr = await createTestUser();
    const en = await createTestUser();
    await db.update(user).set({ localePreference: "fr" }).where(eq(user.id, fr.id));
    await schedule(fr.id, 1);
    await schedule(en.id, 1);

    await queueDeletionReminders(db);
    const result = await deliverModerationEmails(services());

    expect(result.sent).toBe(2);
    const sent = vi.mocked(testEmailSender.send).mock.calls.map(([email]) => email);
    const french = sent.find((email) => email.to === fr.session.user.email);
    const english = sent.find((email) => email.to === en.session.user.email);
    expect(french?.subject).toBe("Votre compte MyTuums sera bientôt supprimé");
    expect(english?.subject).toBe("Your MyTuums account will be deleted soon");
    for (const email of sent) {
      expect(email.text).toContain(`${webOrigin}/login`);
      expect(email.text).not.toMatch(/token=|appeal/i);
    }
    expect(await db.select().from(moderationEmail)).toHaveLength(0);
  });

  it("does not remind an account whose date has already passed", async () => {
    const overdue = await createTestUser();
    await createTestUser();
    await schedule(overdue.id, -1);
    expect(await queueDeletionReminders(db)).toBe(0);
    expect(await db.select().from(moderationEmail)).toEqual([]);
  });
});
