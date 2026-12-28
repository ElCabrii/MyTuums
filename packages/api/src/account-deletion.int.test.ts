import { eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  mediaIntent,
  moderationAction,
  moderationEmail,
  notification,
  post,
  postAttachment,
  postBookmark,
  postEdit,
  postLike,
  postRepost,
  report,
  user,
  verification,
} from "@my-tuums/db/schema";
import {
  purgeDeletedAccounts,
  queueDeletionReminders,
  requestAccountDeletion,
} from "./account-deletion.js";
import { deliverModerationEmails } from "./moderation-email.js";
import {
  createTestUser,
  seedPosts,
  setUserBan,
  testEmailSender,
  truncateAll,
} from "./testing/harness.js";
import { jsonRequest, restRequest } from "./testing/rest.js";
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

/** Runs `work` while deleting any of these accounts fails, the way a constraint or a timeout would. */
async function withStuckAccounts(accounts: { id: string }[], work: () => Promise<void>) {
  await db.execute(sql`
    create function refuse_stuck_purge() returns trigger language plpgsql as $$
    begin raise exception 'stuck account'; end $$`);
  try {
    await db.execute(
      sql.raw(`create trigger refuse_stuck_purge before delete on "user" for each row
        when (old.id in (${accounts.map(({ id }) => `'${id}'`).join(", ")}))
        execute function refuse_stuck_purge()`),
    );
    await work();
  } finally {
    await db.execute(sql`drop function refuse_stuck_purge() cascade`);
  }
}

describe("purging deactivated accounts", () => {
  it("deletes only accounts whose grace period has ended", async () => {
    const overdue = await createTestUser();
    const waiting = await createTestUser();
    const active = await createTestUser();
    await schedule(overdue.id, -1);
    await schedule(waiting.id, 5);

    expect(await purgeDeletedAccounts(db)).toEqual({ purged: 1, failed: 0, hasMore: false });

    expect(await exists(overdue.id)).toBe(false);
    expect(await exists(waiting.id)).toBe(true);
    expect(await exists(active.id)).toBe(true);
  });

  it("is batched, and a replay finds nothing left", async () => {
    const accounts = await Promise.all([createTestUser(), createTestUser(), createTestUser()]);
    for (const { id } of accounts) await schedule(id, -1);

    expect(await purgeDeletedAccounts(db, 2)).toEqual({ purged: 2, failed: 0, hasMore: true });
    // Which two go is a random draw, so only the count is certain.
    const left = await Promise.all(accounts.map(({ id }) => exists(id)));
    expect(left.filter(Boolean)).toHaveLength(1);

    expect(await purgeDeletedAccounts(db, 2)).toEqual({ purged: 1, failed: 0, hasMore: false });
    expect(await purgeDeletedAccounts(db, 2)).toEqual({ purged: 0, failed: 0, hasMore: false });
  });

  it("leaves an account alone that signed in after the purge picked it", async () => {
    const account = await createTestUser();
    await schedule(account.id, -1);
    // The cancel lands between the purge's read and its delete: the delete re-checks.
    await db
      .update(user)
      .set({ deletionRequestedAt: null, deletionScheduledFor: null })
      .where(eq(user.id, account.id));
    expect(await purgeDeletedAccounts(db)).toEqual({ purged: 0, failed: 0, hasMore: false });
    expect(await exists(account.id)).toBe(true);
  });

  it("purges the rest of the batch when one account cannot be deleted", async () => {
    const stuck = await createTestUser();
    const behind = await createTestUser();
    await schedule(stuck.id, -2);
    await schedule(behind.id, -1);
    await withStuckAccounts([stuck], async () => {
      expect(await purgeDeletedAccounts(db)).toEqual({ purged: 1, failed: 1, hasMore: false });
      expect(await exists(behind.id)).toBe(false);
      expect(await exists(stuck.id)).toBe(true);
    });
  });

  it("still reaches healthy accounts when more than a whole batch keeps failing", async () => {
    // Eleven failing accounts, all due before the healthy ones: a batch of ten
    // taken oldest first would hold only failing accounts, on every run.
    const stuck = await Promise.all(Array.from({ length: 11 }, () => createTestUser()));
    const healthy = await Promise.all([createTestUser(), createTestUser()]);
    for (const { id } of stuck) await schedule(id, -2);
    for (const { id } of healthy) await schedule(id, -1);

    await withStuckAccounts(stuck, async () => {
      let purged = 0;
      // A run misses a given account at most 3 times in 13, so 40 misses in a row do not happen.
      for (let run = 0; run < 40 && purged < healthy.length; run += 1)
        purged += (await purgeDeletedAccounts(db)).purged;
    });

    for (const { id } of healthy) expect(await exists(id)).toBe(false);
    for (const { id } of stuck) expect(await exists(id)).toBe(true);
  });

  it("removes what the account owned and records the media cleanup it leaves behind", async () => {
    const leaving = await createTestUser();
    await db
      .update(user)
      .set({ image: "/media/profiles/leaving.webp", imageOriginal: "/media/profiles/leaving.png" })
      .where(eq(user.id, leaving.id));
    const [own] = await seedPosts(leaving.id, 1);
    const [reply] = await seedPosts(leaving.id, 1, { parentId: own?.id ?? "" });
    await db.insert(postAttachment).values({
      postId: own?.id ?? "",
      position: 0,
      mediaPath: "/media/posts/leaving-1.webp",
      contentType: "image/webp",
      byteSize: 10,
      width: 1,
      height: 1,
    });
    await db.insert(verification).values([
      {
        id: "reset-1",
        identifier: "reset-password:abc",
        value: leaving.id,
        expiresAt: new Date(Date.now() + DAY),
      },
      {
        id: "email-1",
        identifier: `email-change:${leaving.id}`,
        value: "confirm.hash.new@example.com",
        expiresAt: new Date(Date.now() + DAY),
      },
    ]);
    await schedule(leaving.id, -1);

    await purgeDeletedAccounts(db);

    expect(await exists(leaving.id)).toBe(false);
    // Their post and their own replies under it go with them (nobody else replied).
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

const items = z.object({ items: z.array(z.object({ id: z.string() }).loose()) });
const thread = z.object({
  post: z.object({}).loose(),
  ancestors: z.array(z.object({}).loose()),
});

/** The blank card and flags an account tombstone carries on the wire. */
const tombstone = (id: string) => ({
  id,
  content: null,
  deleted: true,
  accountDeleted: true,
  removed: false,
  removedReason: null,
  private: false,
  attachments: [],
  likeCount: 0,
  repostCount: 0,
  viewerHasLiked: false,
  viewerHasBookmarked: false,
  author: { id: "", name: "", username: null, displayUsername: null, image: null },
});

const purge = async (id: string) => {
  await schedule(id, -1);
  await purgeDeletedAccounts(db);
};

describe("replies by other people survive a purge", () => {
  it("keeps the post as a tombstone: no author, text or media, reachable from its replies", async () => {
    const leaving = await createTestUser();
    const other = await createTestUser();
    const [own] = await seedPosts(leaving.id, 1);
    const ownId = own?.id ?? "";
    const [reply] = await seedPosts(other.id, 1, { parentId: ownId });
    const replyId = reply?.id ?? "";
    // The account's own reply to that reply, and a post nobody answered: both go.
    const [ownReply] = await seedPosts(leaving.id, 1, { parentId: replyId });
    const [unanswered] = await seedPosts(leaving.id, 1);
    await db.insert(postAttachment).values({
      postId: ownId,
      position: 0,
      mediaPath: "/media/posts/tombstoned.webp",
      contentType: "image/webp",
      byteSize: 10,
      width: 1,
      height: 1,
    });
    await db.insert(postLike).values({ postId: ownId, userId: other.id });
    await db.insert(postBookmark).values({ postId: ownId, userId: other.id });
    await db.insert(postRepost).values({ postId: ownId, userId: other.id });
    await db.insert(postEdit).values({ postId: ownId, content: "an earlier draft" });
    await db.insert(notification).values({
      id: "n-reply",
      recipientId: other.id,
      actorId: leaving.id,
      type: "like",
      postId: ownId,
    });

    await purge(leaving.id);

    const [kept] = await db.select().from(post).where(eq(post.id, ownId));
    expect(kept).toMatchObject({ authorId: null, content: "", quotedPostId: null });
    expect(kept?.deletedAt).toBeInstanceOf(Date);
    const gone = await db
      .select({ id: post.id })
      .from(post)
      .where(inArray(post.id, [ownReply?.id ?? "", unanswered?.id ?? ""]));
    expect(gone).toEqual([]);
    expect((await db.select({ id: post.id }).from(post).where(eq(post.id, replyId))).length).toBe(
      1,
    );
    for (const table of [postLike, postBookmark, postRepost, postEdit]) {
      expect(await db.select().from(table).where(eq(table.postId, ownId))).toEqual([]);
    }
    expect(await db.select({ id: notification.id }).from(notification)).toEqual([]);
    const cleanup = await db.select().from(mediaIntent).where(eq(mediaIntent.kind, "cleanup"));
    expect(cleanup.flatMap((row) => row.paths)).toContain("/media/posts/tombstoned.webp");

    // The thread still works: the reply names the tombstone as its ancestor, the tombstone
    // opens with its replies below, and the count includes the reply under it.
    const fromReply = thread.parse(
      await (await restRequest(`/api/v1/posts/${replyId}`, {}, other)).json(),
    );
    expect(fromReply.ancestors).toMatchObject([tombstone(ownId)]);
    const focused = await restRequest(`/api/v1/posts/${ownId}`, {}, other);
    expect(focused.status).toBe(200);
    expect(thread.parse(await focused.json()).post).toMatchObject({
      ...tombstone(ownId),
      replyCount: 1,
    });
    const replies = await restRequest(`/api/v1/posts/${ownId}/replies`, {}, other);
    expect(items.parse(await replies.json()).items.map((item) => item.id)).toEqual([replyId]);
    const below = await restRequest(`/api/v1/posts/${replyId}/replies/continuation`, {}, other);
    expect(below.status).toBe(200);
  });

  it("stays out of feeds, search, profiles, bookmarks and reposts", async () => {
    const leaving = await createTestUser();
    const other = await createTestUser();
    const [own] = await seedPosts(leaving.id, 1);
    await seedPosts(other.id, 1, { parentId: own?.id ?? "" });
    await db.insert(postRepost).values({ postId: own?.id ?? "", userId: other.id });
    await purge(leaving.id);

    const ids = async (path: string) =>
      items.parse(await (await restRequest(path, {}, other)).json()).items.map((item) => item.id);
    expect(await ids("/api/v1/feeds/global")).not.toContain(own?.id);
    expect(await ids(`/api/v1/users/${other.id}/posts?kind=all&includeReposts=true`)).not.toContain(
      own?.id,
    );
    expect(await ids("/api/v1/search/posts?q=seed")).not.toContain(own?.id);
    expect(await ids("/api/v1/me/bookmarks")).toEqual([]);
    const like = await restRequest(`/api/v1/posts/${own?.id}/like`, { method: "PUT" }, other);
    expect(like.status).toBe(404);
    const reported = await restRequest(
      "/api/v1/reports",
      jsonRequest("POST", { targetType: "post", targetId: own?.id, reason: "spam" }),
      other,
    );
    expect(reported.status).toBe(404);
  });

  it("keeps the whole chain: a reply by the account between two others' posts", async () => {
    const leaving = await createTestUser();
    const other = await createTestUser();
    const [root] = await seedPosts(other.id, 1);
    const [middle] = await seedPosts(leaving.id, 1, { parentId: root?.id ?? "" });
    const [leaf] = await seedPosts(other.id, 1, { parentId: middle?.id ?? "" });
    // A moderator removal on the middle post does not survive as a "removed" tombstone.
    await db
      .update(post)
      .set({ removedAt: new Date(), removedReason: "spam" })
      .where(eq(post.id, middle?.id ?? ""));

    await purge(leaving.id);

    const fromLeaf = thread.parse(
      await (await restRequest(`/api/v1/posts/${leaf?.id}`, {}, other)).json(),
    );
    expect(fromLeaf.ancestors.map((ancestor) => ancestor.id)).toEqual([root?.id, middle?.id]);
    expect(fromLeaf.ancestors[1]).toMatchObject(tombstone(middle?.id ?? ""));
    const listed = await restRequest(`/api/v1/posts/${root?.id}/replies`, {}, other);
    const [item] = items.parse(await listed.json()).items;
    expect(item).toMatchObject({ ...tombstone(middle?.id ?? ""), replyCount: 1 });
  });

  it("removes a tombstone once its last reply is gone", async () => {
    const leaving = await createTestUser();
    const other = await createTestUser();
    const [own] = await seedPosts(leaving.id, 1);
    await seedPosts(other.id, 1, { parentId: own?.id ?? "" });
    await purge(leaving.id);
    expect(await db.select({ id: post.id }).from(post)).toHaveLength(2);

    await purge(other.id);

    expect(await db.select({ id: post.id }).from(post)).toEqual([]);
  });

  it("applies to any deletion of the account, not only the purge", async () => {
    const leaving = await createTestUser();
    const other = await createTestUser();
    const [own] = await seedPosts(leaving.id, 1);
    const [reply] = await seedPosts(other.id, 1, { parentId: own?.id ?? "" });
    await db.delete(user).where(eq(user.id, leaving.id));
    const rows = await db.select({ id: post.id, authorId: post.authorId }).from(post);
    expect(rows.map((row) => row.id).sort()).toEqual([own?.id, reply?.id].sort());
    expect(rows.find((row) => row.id === own?.id)?.authorId).toBeNull();
  });

  it("refuses a database row that is neither a post nor a tombstone", async () => {
    const author = await createTestUser();
    const [seeded] = await seedPosts(author.id, 1);
    await expect(
      db
        .update(post)
        .set({ authorId: null })
        .where(eq(post.id, seeded?.id ?? "")),
    ).rejects.toMatchObject({ cause: { constraint: "post_account_tombstone" } });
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

  it("keeps the reminder deliverable until the purge date", async () => {
    const soon = await createTestUser();
    await schedule(soon.id, 2);

    await queueDeletionReminders(db);

    const [queued] = await db.select().from(moderationEmail);
    const [account] = await db.select().from(user).where(eq(user.id, soon.id));
    expect(queued?.expiresAt).toEqual(account?.deletionScheduledFor);
  });

  it("keeps the confirmation deliverable until the purge date", async () => {
    const account = await createTestUser();

    const { scheduledFor } = await requestAccountDeletion(db, {
      userId: account.id,
      fallbackLocale: "en",
    });

    const [queued] = await db.select().from(moderationEmail);
    expect(queued?.content).toMatchObject({ kind: "account_deletion_scheduled" });
    expect(queued?.expiresAt).toEqual(scheduledFor);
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
