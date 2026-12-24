import { api } from "./testing/api.js";
import { jsonRequest, restRequest } from "./testing/rest.js";
import { auth, closeDb } from "./testing/runtime.js";
import { randomUUID } from "node:crypto";

import { and, desc, eq, inArray, sql } from "drizzle-orm";
import {
  appeal,
  follow,
  followRequest,
  moderationAction,
  post,
  postAttachment,
  postLike,
  report,
  user,
  userBlock,
} from "@my-tuums/db/schema";
import { deliverModerationEmails } from "./moderation-email.js";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { APPEAL_TOKEN_MAX_LENGTH } from "./appeal-token.js";
import { appealToken } from "./testing/runtime.js";
import {
  removePostEffect,
  restorePostEffect,
  suspendUserEffect,
  unbanEffect,
} from "./moderation-actions.js";
import type { Context } from "./context.js";
import { RATE_LIMITS } from "./rate-limit.js";
import { runSql } from "./sql.js";

// SAFETY: the selected row already has the action shape; the cast only names it.
const asActionRow = <T>(input: T): typeof moderationAction.$inferSelect =>
  input as typeof moderationAction.$inferSelect;
import {
  actionPostTarget,
  anonContext,
  buildPendingEmail,
  contextFor,
  createPasswordTestUser,
  createTestUser,
  freshSessionFor,
  postTarget,
  seedPosts,
  sessionHeaders,
  setUserBan,
  setUserRole,
  testEmailSender,
  truncateAll,
  type TestUser,
  userTarget,
  seedBatch,
} from "./testing/harness.js";
import { followUser } from "./follow-lifecycle.js";

beforeAll(async () => {
  await truncateAll();
});

afterAll(async () => {
  await truncateAll();
  await closeDb();
});

/** A user promoted to moderator through the row, re-fetched so the session carries the role (no cookieCache). */
async function moderatorUser(): Promise<TestUser> {
  const user = await createTestUser();
  await setUserRole(user.id, "moderator");
  return freshSessionFor(user);
}

/** Same idea as `moderatorUser`, one rank up. */
async function staffUser(): Promise<TestUser> {
  const user = await createTestUser();
  await setUserRole(user.id, "staff");
  return freshSessionFor(user);
}

/** Same idea as `moderatorUser`, at the top of the hierarchy. */
async function adminUser(): Promise<TestUser> {
  const user = await createTestUser();
  await setUserRole(user.id, "admin");
  return freshSessionFor(user);
}

/**
 * Direct inserts for content-controlled post fixtures — the same idea as
 * `seedPosts` in testing/harness.ts, but with caller-chosen content, which
 * the case view and the removal emails quote. Goes through `anonContext.db`
 * (a raw drizzle handle, not a rate-limited procedure call).
 */
async function seedPostContent(
  authorId: string,
  content: string,
  opts: { createdAt?: Date; parentId?: string } = {},
): Promise<{ id: string; createdAt: Date }> {
  const row: typeof post.$inferInsert = { authorId, content };
  if (opts.parentId) row.parentId = opts.parentId;
  if (opts.createdAt) row.createdAt = opts.createdAt;
  const [inserted] = await anonContext.db
    .insert(post)
    .values(row)
    .returning({ id: post.id, createdAt: post.createdAt });
  return inserted;
}

/**
 * Direct report inserts for fixtures where the procedure gets in the way —
 * mostly so `createdAt` can be controlled precisely, which the queue's
 * grouping and tie-breaking tests need. Skips the procedure's self-report and
 * block checks deliberately: these are fixtures, not contract assertions.
 */
async function seedReport(
  reporterId: string,
  targetType: "post" | "user",
  targetId: string,
  reason: string,
  createdAt?: Date,
): Promise<void> {
  const row: typeof report.$inferInsert = { reporterId, targetType, targetId, reason };
  if (createdAt) row.createdAt = createdAt;
  await anonContext.db.insert(report).values(row);
}

/**
 * The exact identity projection a queue preview carries, read straight from
 * the row — so the shape assertions pin the projection, not a fixture's
 * guess at what sign-up generated.
 */
async function identityOf(userId: string) {
  const [row] = await anonContext.db
    .select({
      id: user.id,
      name: user.name,
      username: user.username,
      displayUsername: user.displayUsername,
      image: user.image,
    })
    .from(user)
    .where(eq(user.id, userId))
    .limit(1);
  return row;
}

/**
 * Wipes every report and appeal row created so far.
 *
 * The queue's group view is global — an open case created by one test would
 * show up in another's absolute assertions ("the queue is empty"). These are
 * fixture rows the tests own, so every test that creates them sweeps them up
 * at its end; `moderation_action` rows are deliberately left behind, because
 * the audit-log walk asserts against the whole table.
 */
async function clearQueueFixtures(): Promise<void> {
  await anonContext.db.delete(appeal);
  await anonContext.db.delete(report);
}

/** The newest `moderation_action` row matching an action code and target — what a test asserts after acting. */
async function latestAction(
  actionCode: string,
  targetType: "post" | "user",
  targetId: string,
): Promise<typeof moderationAction.$inferSelect | undefined> {
  const where =
    targetType === "post"
      ? and(
          eq(moderationAction.action, actionCode),
          eq(moderationAction.targetType, "post"),
          postTarget(targetId),
        )
      : and(
          eq(moderationAction.action, actionCode),
          eq(moderationAction.targetType, "user"),
          userTarget(targetId),
        );
  const [row] = await anonContext.db
    .select()
    .from(moderationAction)
    .where(where)
    .orderBy(desc(moderationAction.createdAt), desc(moderationAction.id))
    .limit(1);
  return row;
}

/**
 * Mints an appeal link exactly the way the emails do: the process-wide
 * signer (the test env sets `BETTER_AUTH_SECRET`, which the signer is keyed
 * on — see appeal-token.ts), with the token's `userId` bound to the account
 * the action happened to.
 */
function appealLink(
  actionId: string,
  userId: string,
  opts: { iat?: number; nonce?: string } = {},
): Promise<string> {
  return appealToken.sign({
    purpose: "appeal",
    actionId,
    userId,
    nonce: opts.nonce ?? randomUUID(),
    iat: opts.iat ?? Math.floor(Date.now() / 1000),
  });
}

interface CursorPageInput {
  cursor?: string;
  limit?: number;
}

/** Walks `moderation.queue` to exhaustion via `nextCursor`, collecting every case's target key. */
async function walkAllQueuePages(
  context: Context,
  limit?: number,
): Promise<Array<{ targetType: string; targetId: string }>> {
  const keys: Array<{ targetType: string; targetId: string }> = [];
  let cursor: string | undefined;
  let pages = 0;
  do {
    const input: CursorPageInput = { cursor };
    if (limit) input.limit = limit;
    const page = await api.moderation.queue(context, input);
    keys.push(
      ...page.items.map((item) => ({ targetType: item.targetType, targetId: item.targetId })),
    );
    cursor = page.nextCursor ?? undefined;
    pages += 1;
    if (pages > 500) {
      throw new Error(
        "walkAllQueuePages: exceeded 500 pages — pagination looks like it's looping.",
      );
    }
  } while (cursor);
  return keys;
}

/** Walks `moderation.auditLog` to exhaustion via `nextCursor`, collecting every action id in order. */
async function walkAllAuditPages(context: Context, limit?: number): Promise<string[]> {
  const ids: string[] = [];
  let cursor: string | undefined;
  let pages = 0;
  do {
    const input: CursorPageInput = { cursor };
    if (limit) input.limit = limit;
    const page = await api.moderation.auditLog(context, input);
    ids.push(...page.items.map((item) => item.id));
    cursor = page.nextCursor ?? undefined;
    pages += 1;
    if (pages > 500) {
      throw new Error(
        "walkAllAuditPages: exceeded 500 pages — pagination looks like it's looping.",
      );
    }
  } while (cursor);
  return ids;
}

/** The queue's expected content, computed straight from the DB: every unresolved report group's key. */
async function openCaseKeysFromDb(): Promise<string[]> {
  const rows = await runSql<{ target_type: string; target_id: string }>(
    anonContext.db,
    sql`
    select ${report.targetType} as target_type, ${report.targetId} as target_id
    from ${report}
    where ${report.resolvedAt} is null
    group by ${report.targetType}, ${report.targetId}
  `,
  );
  return rows.map((row) => `${row.target_type}:${row.target_id}`);
}

describe("report", () => {
  it("reopens after a dismissal — a stamp clearing, still one row", async () => {
    const reporter = await createTestUser();
    const author = await createTestUser();
    const mod = await moderatorUser();
    const postRow = await seedPostContent(author.id, "reopen me");

    await api.moderation.report(contextFor(reporter), {
      targetType: "post",
      targetId: postRow.id,
      reason: "spam",
    });
    await api.moderation.resolve(contextFor(mod), {
      targetType: "post",
      targetId: postRow.id,
      outcome: "dismissed",
      note: "not a violation",
    });
    const [resolved] = await anonContext.db
      .select({ resolvedAt: report.resolvedAt })
      .from(report)
      .where(eq(report.reporterId, reporter.id));
    expect(resolved?.resolvedAt).not.toBeNull();

    await api.moderation.report(contextFor(reporter), {
      targetType: "post",
      targetId: postRow.id,
      reason: "spam",
    });
    const rows = await anonContext.db
      .select({ resolvedAt: report.resolvedAt })
      .from(report)
      .where(eq(report.reporterId, reporter.id));
    expect(rows).toHaveLength(1);
    expect(rows[0].resolvedAt).toBeNull();

    await clearQueueFixtures();
  });

  it("refreshes an OPEN case's timestamp on re-report — a repeat is never a new row, and the first reason is kept", async () => {
    const reporter = await createTestUser();
    const author = await createTestUser();
    const postRow = await seedPostContent(author.id, "report me twice");

    await api.moderation.report(contextFor(reporter), {
      targetType: "post",
      targetId: postRow.id,
      reason: "spam",
    });
    const [before] = await anonContext.db
      .select({ createdAt: report.createdAt })
      .from(report)
      .where(eq(report.reporterId, reporter.id));

    // Re-report while the case is still OPEN: the upsert refreshes the
    // row's clock (docs/product.md's "a repeat report refreshes the row's
    // timestamp without creating a new one") instead of doing nothing, and
    // the FIRST reason is the one moderators keep seeing. Before the
    // transactional fix, the `where resolvedAt is not null` guard made this
    // a silent no-op while the procedure reported success.
    const second = await api.moderation.report(contextFor(reporter), {
      targetType: "post",
      targetId: postRow.id,
      reason: "harassment",
    });
    expect(second).toEqual({ reported: true });

    const rows = await anonContext.db
      .select({ reason: report.reason, createdAt: report.createdAt, resolvedAt: report.resolvedAt })
      .from(report)
      .where(eq(report.reporterId, reporter.id));
    expect(rows).toHaveLength(1);
    expect(rows[0].reason).toBe("spam");
    expect(rows[0].resolvedAt).toBeNull();
    expect(rows[0].createdAt.getTime()).toBeGreaterThan(before.createdAt.getTime());

    await clearQueueFixtures();
  });

  it("refuses self-reports, missing targets, and cross-block reports", async () => {
    const a = await createTestUser();
    const b = await createTestUser();
    const author = await createTestUser();
    const postRow = await seedPostContent(author.id, "don't report me");

    await expect(
      api.moderation.report(contextFor(a), { targetType: "user", targetId: a.id, reason: "spam" }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST", message: "You can't report yourself." });

    await expect(
      api.moderation.report(contextFor(a), {
        targetType: "post",
        targetId: randomUUID(),
        reason: "spam",
      }),
    ).rejects.toMatchObject({
      code: "NOT_FOUND",
      message: "The thing you reported doesn't exist.",
    });
    await expect(
      api.moderation.report(contextFor(a), {
        targetType: "user",
        targetId: randomUUID(),
        reason: "spam",
      }),
    ).rejects.toMatchObject({
      code: "NOT_FOUND",
      message: "The thing you reported doesn't exist.",
    });

    await api.moderation.block(contextFor(a), { userId: b.id });
    await expect(
      api.moderation.report(contextFor(a), {
        targetType: "user",
        targetId: b.id,
        reason: "harassment",
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST", message: "You can't report this user." });
    await expect(
      api.moderation.report(contextFor(b), {
        targetType: "user",
        targetId: a.id,
        reason: "harassment",
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST", message: "You can't report this user." });

    // The same post stays reportable after all that.
    await expect(
      api.moderation.report(contextFor(a), {
        targetType: "post",
        targetId: postRow.id,
        reason: "spam",
      }),
    ).resolves.toEqual({ reported: true });

    await clearQueueFixtures();
  });

  it("enforces the per-kind reason codes — a post code is refused for a user target and vice versa", async () => {
    const reporter = await createTestUser();
    const author = await createTestUser();
    const postRow = await seedPostContent(author.id, "reason code fodder");

    // "nsfw" exists for posts only; "impersonation" for users only. The input
    // schema is a discriminated union on targetType, so a wrong-kind reason
    // is a 400 before any service runs.
    for (const body of [
      { targetType: "user", targetId: author.id, reason: "nsfw" },
      { targetType: "post", targetId: postRow.id, reason: "impersonation" },
    ]) {
      const response = await restRequest("/api/v1/reports", jsonRequest("POST", body), reporter);
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: { code: "BAD_REQUEST" } });
    }
  });
});

describe("block and unblock", () => {
  it("block severs follows in both directions, is idempotent, and leaves likes alone", async () => {
    const a = await createTestUser();
    const b = await createTestUser();
    const postRow = await seedPostContent(b.id, "liked through the block");

    await anonContext.db.insert(follow).values({ followerId: a.id, followingId: b.id });
    await anonContext.db.insert(follow).values({ followerId: b.id, followingId: a.id });
    await anonContext.db.insert(postLike).values({ userId: a.id, postId: postRow.id });

    const result = await api.moderation.block(contextFor(a), { userId: b.id });
    expect(result).toEqual({ userId: b.id, blocked: true });

    expect(await anonContext.db.select().from(follow)).toHaveLength(0);
    expect(await anonContext.db.select().from(postLike)).toHaveLength(1);

    // Idempotent.
    await expect(api.moderation.block(contextFor(a), { userId: b.id })).resolves.toEqual({
      userId: b.id,
      blocked: true,
    });
    const [blockRow] = await anonContext.db
      .select()
      .from(userBlock)
      .where(and(eq(userBlock.blockerId, a.id), eq(userBlock.blockedId, b.id)));
    expect(blockRow).toBeDefined();
  });

  it.each([false, true])(
    "a follow racing a block leaves no edge or request (private=%s)",
    async (isPrivate) => {
      const a = await createTestUser();
      const b = await createTestUser();
      await anonContext.db.update(user).set({ isPrivate }).where(eq(user.id, b.id));
      const [following, blocking] = await Promise.allSettled([
        followUser(a.context.db, a.id, b.id),
        api.moderation.block(contextFor(a), { userId: b.id }),
      ]);
      expect(blocking).toMatchObject({ status: "fulfilled", value: { blocked: true } });
      if (following.status === "rejected")
        expect(following).toMatchObject({ reason: { code: "BAD_REQUEST" } });
      expect(
        await anonContext.db
          .select()
          .from(follow)
          .where(and(eq(follow.followerId, a.id), eq(follow.followingId, b.id))),
      ).toEqual([]);
      expect(
        await anonContext.db
          .select()
          .from(followRequest)
          .where(and(eq(followRequest.requesterId, a.id), eq(followRequest.targetId, b.id))),
      ).toEqual([]);
      await expect(followUser(a.context.db, a.id, b.id)).rejects.toMatchObject({
        code: "BAD_REQUEST",
        message: "You can't follow this user.",
      });
    },
  );

  it("blocking yourself or a missing account is refused", async () => {
    const a = await createTestUser();
    await expect(api.moderation.block(contextFor(a), { userId: a.id })).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "You can't block yourself.",
    });
    await expect(
      api.moderation.block(contextFor(a), { userId: randomUUID() }),
    ).rejects.toMatchObject({ code: "NOT_FOUND", message: "This account doesn't exist." });
  });

  it("unblock removes the edge and is idempotent — and never resurrects the severed follows", async () => {
    const a = await createTestUser();
    const b = await createTestUser();
    await anonContext.db.insert(follow).values({ followerId: a.id, followingId: b.id });
    await api.moderation.block(contextFor(a), { userId: b.id });

    const result = await api.moderation.unblock(contextFor(a), { userId: b.id });
    expect(result).toEqual({ userId: b.id, blocked: false });

    // Scoped to this test's edge — an earlier test's block row may still be
    // standing (blocks are silent, and never swept).
    const remaining = await anonContext.db
      .select()
      .from(userBlock)
      .where(and(eq(userBlock.blockerId, a.id), eq(userBlock.blockedId, b.id)));
    expect(remaining).toHaveLength(0);
    // The severed follow does not come back — unblock is not an undo.
    expect(await anonContext.db.select().from(follow)).toHaveLength(0);

    await expect(api.moderation.unblock(contextFor(a), { userId: b.id })).resolves.toEqual({
      userId: b.id,
      blocked: false,
    });
    await expect(
      api.moderation.unblock(contextFor(a), { userId: randomUUID() }),
    ).rejects.toMatchObject({ code: "NOT_FOUND", message: "This account doesn't exist." });
  });
});

describe("listBlocked", () => {
  it("lists the viewer's blocks newest first, drops the unblocked, and stays private", async () => {
    const a = await createTestUser();
    const b = await createTestUser();
    const c = await createTestUser();
    await api.moderation.block(contextFor(a), { userId: b.id });
    await api.moderation.block(contextFor(a), { userId: c.id });

    // c was blocked after b, so the list is newest first.
    const list = await api.moderation.listBlocked(contextFor(a));
    expect(list.items.map((u) => u.id)).toEqual([c.id, b.id]);
    // The public profile shape plus the block's own timestamp — the row the
    // settings page renders, nothing more. (TestUser carries no name/username,
    // so read them from the row the join is supposed to have pulled in.)
    const [cRow] = await anonContext.db
      .select({ name: user.name, username: user.username })
      .from(user)
      .where(eq(user.id, c.id));
    expect(list.items[0]).toMatchObject({ id: c.id, name: cRow?.name, username: cRow?.username });
    expect(list.items[0].blockedAt).toBeInstanceOf(Date);

    // Unblocking drops the user from the list.
    await api.moderation.unblock(contextFor(a), { userId: c.id });
    const after = await api.moderation.listBlocked(contextFor(a));
    expect(after.items.map((u) => u.id)).toEqual([b.id]);

    // The list is the viewer's own: someone else's block of a doesn't show.
    const d = await createTestUser();
    await api.moderation.block(contextFor(d), { userId: a.id });
    const still = await api.moderation.listBlocked(contextFor(a));
    expect(still.items.map((u) => u.id)).toEqual([b.id]);
  });
});

describe("queue", () => {
  it("groups unresolved reports by target, counting reporters and deduping reasons", async () => {
    const author = await createTestUser();
    const r1 = await createTestUser();
    const r2 = await createTestUser();
    const r3 = await createTestUser();
    const mod = await moderatorUser();
    const postRow = await seedPostContent(author.id, "group me");

    await api.moderation.report(contextFor(r1), {
      targetType: "post",
      targetId: postRow.id,
      reason: "spam",
    });
    await api.moderation.report(contextFor(r2), {
      targetType: "post",
      targetId: postRow.id,
      reason: "spam",
    });
    await api.moderation.report(contextFor(r3), {
      targetType: "post",
      targetId: postRow.id,
      reason: "harassment",
    });

    const page = await api.moderation.queue(contextFor(mod), { limit: 10 });
    expect(page.items).toHaveLength(1);
    const [only] = page.items;
    expect(only.targetType).toBe("post");
    expect(only.targetId).toBe(postRow.id);
    expect(only.reportCount).toBe(3);
    expect([...only.reasons].sort()).toEqual(["harassment", "spam"]);
    expect(only.appeals).toEqual([]);
    expect(page.nextCursor).toBeNull();

    await clearQueueFixtures();
  });

  it("carries a target preview: a post's author and bounded excerpt, an account's identity and ban state", async () => {
    const author = await createTestUser();
    const reported = await createTestUser();
    const reporter = await createTestUser();
    const mod = await moderatorUser();
    const parent = await seedPostContent(author.id, "the parent");
    // One code point past the cap, so the excerpt is cut and the flag is set.
    const long = "x".repeat(141);
    const reply = await seedPostContent(author.id, long, { parentId: parent.id });

    await seedReport(reporter.id, "post", reply.id, "spam");
    await seedReport(reporter.id, "user", reported.id, "harassment");
    await setUserBan(reported.id, { reason: "rule break", expiresAt: null });

    const page = await api.moderation.queue(contextFor(mod), { limit: 10 });
    const byId = new Map(page.items.map((item) => [item.targetId, item]));

    const postCase = byId.get(reply.id);
    expect(postCase?.preview).toEqual({
      kind: "post",
      excerpt: "x".repeat(140),
      truncated: true,
      isReply: true,
      removed: false,
      attachments: [],
      author: await identityOf(author.id),
    });

    const userCase = byId.get(reported.id);
    expect(userCase?.preview).toEqual({
      kind: "user",
      user: await identityOf(reported.id),
      banned: true,
      banExpires: null,
    });

    await clearQueueFixtures();
  });

  it("carries a post's attachments in its preview, so an image report is visible in the queue", async () => {
    const author = await createTestUser();
    const reporter = await createTestUser();
    const mod = await moderatorUser();
    const postRow = await seedPostContent(author.id, "look at this");
    // The projection reads the row fields, not object storage, so the media
    // object is never written here — matching how `moderation.case` is tested.
    const attachmentPath = `/media/posts/${author.id}/${postRow.id}/${randomUUID()}.png`;
    await anonContext.db.insert(postAttachment).values({
      postId: postRow.id,
      position: 0,
      mediaPath: attachmentPath,
      contentType: "image/png",
      byteSize: 24,
      width: 256,
      height: 128,
    });
    await seedReport(reporter.id, "post", postRow.id, "spam");

    const page = await api.moderation.queue(contextFor(mod), { limit: 10 });
    const byId = new Map(page.items.map((item) => [item.targetId, item]));

    expect(byId.get(postRow.id)?.preview).toMatchObject({
      kind: "post",
      attachments: [
        expect.objectContaining({
          url: attachmentPath,
          position: 0,
          contentType: "image/png",
        }),
      ],
    });

    await clearQueueFixtures();
  });

  it("marks a removed post in its preview, and reads an expired suspension as no longer banned", async () => {
    const author = await createTestUser();
    const reported = await createTestUser();
    const reporter = await createTestUser();
    const mod = await moderatorUser();
    const postRow = await seedPostContent(author.id, "short body");
    await seedReport(reporter.id, "post", postRow.id, "spam");
    await seedReport(reporter.id, "user", reported.id, "spam");
    await setUserBan(reported.id, {
      reason: "served",
      expiresAt: new Date(Date.now() - 60_000),
    });
    await api.moderation.removePost(contextFor(mod), { postId: postRow.id, reason: "rule break" });
    // The removal stamps the post's report, so re-report it to keep the case open.
    await seedReport((await createTestUser()).id, "post", postRow.id, "spam");

    const page = await api.moderation.queue(contextFor(mod), { limit: 10 });
    const byId = new Map(page.items.map((item) => [item.targetId, item]));

    const postPreview = byId.get(postRow.id)?.preview;
    expect(postPreview).toMatchObject({
      kind: "post",
      excerpt: "short body",
      truncated: false,
      removed: true,
    });
    // The moderator projection deliberately does not filter removed content:
    // the removed post is the thing the appeal will be about.
    expect(byId.get(reported.id)?.preview).toMatchObject({ kind: "user", banned: false });

    await clearQueueFixtures();
  });

  it("renders a case whose target row is gone with a null preview instead of failing", async () => {
    const reporter = await createTestUser();
    const mod = await moderatorUser();
    // `report.targetId` is plain text with no foreign key, so a report can
    // outlive its target — the queue must still show the case.
    const orphanId = randomUUID();
    await seedReport(reporter.id, "post", orphanId, "spam");

    const page = await api.moderation.queue(contextFor(mod), { limit: 10 });
    expect(page.items).toHaveLength(1);
    expect(page.items[0].targetId).toBe(orphanId);
    expect(page.items[0].preview).toBeNull();

    await clearQueueFixtures();
  });

  it("keyset walk returns every open case exactly once, at any page size — the boundary case is never dropped", async () => {
    const author = await createTestUser();
    const reporter = await createTestUser();
    const mod = await moderatorUser();
    const base = Date.UTC(2026, 7, 6, 12, 0, 0);
    const posts = await seedPosts(author.id, 6, {
      createdAt: (index) => new Date(base - index * 60_000),
    });
    for (const p of posts) {
      await seedReport(reporter.id, "post", p.id, "spam", p.createdAt);
    }

    // Regression guard: the queue cursor anchors on the LAST case actually
    // returned (the house pattern); anchoring on the first case past the
    // page instead dropped exactly that case at every page boundary.
    for (const limit of [1, 2, 5]) {
      const walked = await walkAllQueuePages(contextFor(mod), limit);
      const keys = walked.map((k) => `${k.targetType}:${k.targetId}`);
      expect(new Set(keys).size).toBe(keys.length);
      expect(new Set(keys)).toEqual(new Set(await openCaseKeysFromDb()));
    }

    await clearQueueFixtures();
  });

  it("keyset walk stays exactly-once when a reported-and-appealed case's appeal is its newest half — the older report group is not re-admitted", async () => {
    const author = await createTestUser();
    const reporter = await createTestUser();
    const mod = await moderatorUser();
    const base = Date.UTC(2026, 7, 6, 12, 0, 0);

    // Seven report-only cases, so the dual case below (merged key = its
    // appeal, which is newer than every seeded report) is shown on page 1
    // while its older report group sits below every later cursor — the
    // position where a cursor that only knows the merged key re-admits the
    // half that lost the merge, on every page until the cursor passes it.
    const posts = await seedPosts(author.id, 7, {
      createdAt: (index) => new Date(base - index * 60_000),
    });
    for (const p of posts) {
      await seedReport(reporter.id, "post", p.id, "spam", p.createdAt);
    }

    // The dual case: reported (stamped by the removal), re-reported by a
    // second reporter, appealed. Its merged key is the appeal's instant; its
    // report group is older than every page-2+ cursor, so without the
    // per-side exclusion the report half is re-admitted on every later page
    // and the case shows up again.
    const dual = await seedPostContent(author.id, "dual half", {
      createdAt: new Date(base - 8 * 60_000),
    });
    const reporter2 = await createTestUser();
    await seedReport(reporter.id, "post", dual.id, "spam", new Date(base - 7 * 60_000));
    await api.moderation.removePost(contextFor(mod), { postId: dual.id, reason: "rule break" });
    await seedReport(reporter2.id, "post", dual.id, "harassment", new Date(base - 6 * 60_000));
    const removal = await latestAction("post_removed", "post", dual.id);
    await api.moderation.appealOpen(anonContext, {
      token: await appealLink(removal!.id, author.id),
      reason: "Appealing this removal",
    });

    for (const limit of [1, 2, 3]) {
      const walked = await walkAllQueuePages(contextFor(mod), limit);
      const keys = walked.map((k) => `${k.targetType}:${k.targetId}`);
      expect(new Set(keys).size).toBe(keys.length);
      expect(new Set(keys)).toEqual(new Set(await openCaseKeysFromDb()));
    }

    await clearQueueFixtures();
  });

  it("keyset walk stays exactly-once when the appeal is the older half — a newer report does not re-admit the appeal", async () => {
    const author = await createTestUser();
    const reporter = await createTestUser();
    const mod = await moderatorUser();
    const base = Date.UTC(2026, 7, 6, 12, 0, 0);

    const posts = await seedPosts(author.id, 7, {
      createdAt: (index) => new Date(base - index * 60_000),
    });
    for (const p of posts) {
      await seedReport(reporter.id, "post", p.id, "spam", p.createdAt);
    }

    // The dual case with the appeal as the OLDER half: reported, removed
    // (stamping that report actioned), appealed, restored, re-reported. Its
    // merged key is the re-report's instant, so the next page's appeal query
    // alone would re-admit the appeal as an appeal-only duplicate.
    const dual = await seedPostContent(author.id, "dual half, appeal older", {
      createdAt: new Date(base - 8 * 60_000),
    });
    await api.moderation.report(contextFor(reporter), {
      targetType: "post",
      targetId: dual.id,
      reason: "spam",
    });
    await api.moderation.removePost(contextFor(mod), { postId: dual.id, reason: "rule break" });
    const removal = await latestAction("post_removed", "post", dual.id);
    await api.moderation.appealOpen(anonContext, {
      token: await appealLink(removal!.id, author.id),
      reason: "Appealing this removal",
    });
    await api.moderation.restorePost(contextFor(mod), { postId: dual.id });
    await api.moderation.report(contextFor(reporter), {
      targetType: "post",
      targetId: dual.id,
      reason: "harassment",
    });

    for (const limit of [1, 2, 3]) {
      const walked = await walkAllQueuePages(contextFor(mod), limit);
      const keys = walked.map((k) => `${k.targetType}:${k.targetId}`);
      expect(new Set(keys).size).toBe(keys.length);
      expect(new Set(keys)).toEqual(new Set(await openCaseKeysFromDb()));
    }

    await clearQueueFixtures();
  });

  it("ties on the newest timestamp break on targetId desc", async () => {
    const author = await createTestUser();
    const reporter = await createTestUser();
    const mod = await moderatorUser();
    const instant = new Date(Date.UTC(2026, 7, 6, 12, 0, 0));
    const posts = await seedPosts(author.id, 3, { createdAt: instant });
    for (const p of posts) {
      await seedReport(reporter.id, "post", p.id, "spam", instant);
    }

    const walked = await walkAllQueuePages(contextFor(mod), 1);
    const expectedOrder = (
      await runSql<{ target_id: string }>(
        anonContext.db,
        sql`
        select ${report.targetId} as target_id
        from ${report}
        where ${report.resolvedAt} is null
        group by ${report.targetType}, ${report.targetId}
        order by max(${report.createdAt}) desc, ${report.targetId} desc
      `,
      )
    ).map((row) => row.target_id);
    expect(walked.map((k) => k.targetId)).toEqual(expectedOrder);

    await clearQueueFixtures();
  });

  it("merges open appeals — an appeal-only case has reportCount 0; a reported-and-appealed case carries both halves", async () => {
    const author = await createTestUser();
    const reporter = await createTestUser();
    const reporter2 = await createTestUser();
    const mod = await moderatorUser();

    // P1: reported, removed (stamping that report actioned), re-reported by a
    // second user, then appealed — the queue case carries both halves.
    const p1 = await seedPostContent(author.id, "reported and appealed");
    await api.moderation.report(contextFor(reporter), {
      targetType: "post",
      targetId: p1.id,
      reason: "spam",
    });
    await api.moderation.removePost(contextFor(mod), { postId: p1.id, reason: "rule break" });
    const removal1 = await latestAction("post_removed", "post", p1.id);
    await api.moderation.report(contextFor(reporter2), {
      targetType: "post",
      targetId: p1.id,
      reason: "harassment",
    });
    await api.moderation.appealOpen(anonContext, {
      token: await appealLink(removal1!.id, author.id),
      reason: "This removal is unfair",
    });

    // P2: removed with no reports, then appealed — appeal-only case.
    const p2 = await seedPostContent(author.id, "appealed only");
    await api.moderation.removePost(contextFor(mod), { postId: p2.id, reason: "rule break" });
    const removal2 = await latestAction("post_removed", "post", p2.id);
    await api.moderation.appealOpen(anonContext, {
      token: await appealLink(removal2!.id, author.id),
      reason: "This removal too",
    });

    const page = await api.moderation.queue(contextFor(mod), { limit: 10 });
    const byId = new Map(page.items.map((item) => [item.targetId, item]));
    const case1 = byId.get(p1.id);
    const case2 = byId.get(p2.id);
    expect(case1).toBeDefined();
    expect(case1!.reportCount).toBe(1);
    expect([...case1!.reasons]).toEqual(["harassment"]);
    // Shape pin: exactly id + reason + createdAt — the appeal half of a
    // merged case carries nothing else.
    expect(case1!.appeals).toHaveLength(1);
    expect(Object.keys(case1!.appeals[0]).sort()).toEqual(["createdAt", "id", "reason"]);
    expect(case1!.appeals[0].id).toMatch(/^[0-9a-f-]{36}$/);
    expect(case1!.appeals[0].reason).toBe("This removal is unfair");
    expect(case1!.appeals[0].createdAt).toBeInstanceOf(Date);
    expect(case2).toBeDefined();
    expect(case2!.reportCount).toBe(0);
    expect([...case2!.reasons]).toEqual([]);
    expect(case2!.appeals[0]?.reason).toBe("This removal too");

    await clearQueueFixtures();
  });

  it("paginates distinct cases when one target has multiple open appeals", async () => {
    const author = await createTestUser();
    const olderMod = await moderatorUser();
    const admin = await adminUser();
    const victim = await createTestUser();

    try {
      // This appeal is older than the two appeals that will share one target.
      const olderPost = await seedPostContent(author.id, "older appeal case");
      await api.moderation.removePost(contextFor(olderMod), {
        postId: olderPost.id,
        reason: "rule break",
      });
      const olderRemoval = await latestAction("post_removed", "post", olderPost.id);
      await api.moderation.appealOpen(anonContext, {
        token: await appealLink(olderRemoval!.id, author.id),
        reason: "The removal was mistaken",
      });

      await api.moderation.setRole(contextFor(admin), { userId: victim.id, role: "moderator" });
      const roleChange = await latestAction("role_changed", "user", victim.id);
      await api.moderation.appealOpen(anonContext, {
        token: await appealLink(roleChange!.id, victim.id),
        reason: "The role change was mistaken",
      });

      await api.moderation.banUser(contextFor(admin), {
        userId: victim.id,
        reason: "account violation",
      });
      const ban = await latestAction("user_banned", "user", victim.id);
      await api.moderation.appealOpen(anonContext, {
        token: await appealLink(ban!.id, victim.id),
        reason: "The ban was mistaken",
      });

      const firstPage = await api.moderation.queue(contextFor(olderMod), { limit: 1 });
      expect(firstPage.items.map(({ targetId }) => targetId)).toEqual([victim.id]);
      expect(firstPage.items[0]?.appeals).toHaveLength(2);
      expect(firstPage.nextCursor).not.toBeNull();

      const walked = await walkAllQueuePages(contextFor(olderMod), 1);
      expect(walked).toContainEqual({ targetType: "post", targetId: olderPost.id });
      expect(walked).toContainEqual({ targetType: "user", targetId: victim.id });
    } finally {
      await clearQueueFixtures();
    }
  });

  it("leaves a moderator's own cases out of their queue and fills its pages with the rest", async () => {
    try {
      const subject = await moderatorUser();
      const colleague = await moderatorUser();
      const staff = await staffUser();
      const author = await createTestUser();
      const reporter = await createTestUser();
      const reportNow = (targetType: "post" | "user" | "message", targetId: string) =>
        api.moderation.report(contextFor(reporter), { targetType, targetId, reason: "spam" });
      const removedAndAppealed = async (owner: TestUser) => {
        const { id: postId } = await seedPostContent(owner.id, "removed, then appealed");
        await api.moderation.removePost(contextFor(staff), { postId, reason: "rule break" });
        await api.moderation.appealOpen(contextFor(owner), { postId, reason: "This is unfair" });
        return postId;
      };

      // The oldest case of each half is about someone else...
      const reported = await seedPostContent(author.id, "reported");
      await seedReport(reporter.id, "post", reported.id, "spam", new Date(Date.now() - 60_000));
      const others = [await removedAndAppealed(author), reported.id];
      // ...behind more of the moderator's own than a page of one reads from either.
      const ownPost = await seedPostContent(subject.id, "my own post");
      const ownMessage = await api.message.send(contextFor(subject), {
        recipientId: reporter.id,
        body: "my own message",
      });
      await reportNow("user", subject.id);
      await reportNow("post", ownPost.id);
      await reportNow("message", ownMessage.id);
      const own = [
        subject.id,
        ownPost.id,
        ownMessage.id,
        await removedAndAppealed(subject),
        await removedAndAppealed(subject),
      ];

      const firstPage = await api.moderation.queue(contextFor(subject), { limit: 1 });
      expect(firstPage.items.map((item) => item.targetId)).toEqual([others[0]]);
      const walked = await walkAllQueuePages(contextFor(subject), 1);
      expect(walked.map((item) => item.targetId)).toEqual(others);

      // Only from their own queue: a colleague has every one of them to handle.
      const forColleague = await walkAllQueuePages(contextFor(colleague), 1);
      expect(forColleague.map((item) => item.targetId).sort()).toEqual([...own, ...others].sort());
    } finally {
      await clearQueueFixtures();
    }
  });

  it("drops cases once their reports are resolved", async () => {
    const author = await createTestUser();
    const reporter = await createTestUser();
    const mod = await moderatorUser();
    const postRow = await seedPostContent(author.id, "resolved fodder");
    await api.moderation.report(contextFor(reporter), {
      targetType: "post",
      targetId: postRow.id,
      reason: "spam",
    });

    expect(await walkAllQueuePages(contextFor(mod), 1)).toHaveLength(1);
    await api.moderation.resolve(contextFor(mod), {
      targetType: "post",
      targetId: postRow.id,
      outcome: "dismissed",
    });
    expect(await walkAllQueuePages(contextFor(mod), 1)).toHaveLength(0);

    await clearQueueFixtures();
  });

  it("rejects a malformed cursor", async () => {
    const mod = await moderatorUser();
    await expect(
      api.moderation.queue(contextFor(mod), { cursor: "%%%not-a-cursor%%%" }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST", message: "Malformed pagination cursor." });
  });
});

describe("case", () => {
  it("shows the moderator projection: raw content and removal fields for a removed post", async () => {
    const author = await createTestUser();
    const reporter = await createTestUser();
    const mod = await moderatorUser();
    const postRow = await seedPostContent(author.id, "this is the raw body");
    const attachmentPath = `/media/posts/${author.id}/${postRow.id}/${randomUUID()}.png`;
    await anonContext.db.insert(postAttachment).values({
      postId: postRow.id,
      position: 0,
      mediaPath: attachmentPath,
      contentType: "image/png",
      byteSize: 24,
      width: 256,
      height: 128,
    });
    await api.moderation.report(contextFor(reporter), {
      targetType: "post",
      targetId: postRow.id,
      reason: "spam",
    });
    await api.moderation.removePost(contextFor(mod), { postId: postRow.id, reason: "rule break" });

    const result = await api.moderation.case(contextFor(mod), {
      targetType: "post",
      targetId: postRow.id,
    });
    if (result.target.kind !== "post") throw new Error("expected a post target");
    expect(result.target.id).toBe(postRow.id);
    // The feeds hide the content of a removed post; the case view must not.
    expect(result.target.content).toBe("this is the raw body");
    expect(result.target.removedAt).not.toBeNull();
    expect(result.target.removedBy).toBe(mod.id);
    expect(result.target.removedReason).toBe("rule break");
    expect(result.target.attachments).toEqual([
      expect.objectContaining({ position: 0, url: attachmentPath }),
    ]);
    expect(result.target.author.username).toBe(author.session.user.username);
    expect(result.reports).toHaveLength(1);
    expect(result.reports[0].reporterId).toBe(reporter.id);

    await clearQueueFixtures();
  });

  it("returns the full report history, newest first, resolved rows included", async () => {
    const author = await createTestUser();
    const r1 = await createTestUser();
    const r2 = await createTestUser();
    const mod = await moderatorUser();
    const postRow = await seedPostContent(author.id, "history please");
    await api.moderation.report(contextFor(r1), {
      targetType: "post",
      targetId: postRow.id,
      reason: "spam",
    });
    await api.moderation.report(contextFor(r2), {
      targetType: "post",
      targetId: postRow.id,
      reason: "harassment",
    });
    await api.moderation.resolve(contextFor(mod), {
      targetType: "post",
      targetId: postRow.id,
      outcome: "dismissed",
    });
    // r1 re-reports after the dismissal — the newest row reopens.
    await api.moderation.report(contextFor(r1), {
      targetType: "post",
      targetId: postRow.id,
      reason: "spam",
    });

    const result = await api.moderation.case(contextFor(mod), {
      targetType: "post",
      targetId: postRow.id,
    });
    expect(result.reports).toHaveLength(2);
    expect(result.reports[0].reporterId).toBe(r1.id);
    expect(result.reports[0].resolvedAt).toBeNull();
    expect(result.reports[1].reporterId).toBe(r2.id);
    expect(result.reports[1].resolvedOutcome).toBe("dismissed");
    expect(result.appeals).toEqual([]);

    await clearQueueFixtures();
  });

  it("shows the account state for a user target", async () => {
    const victim = await createTestUser();
    const mod = await moderatorUser();
    await setUserBan(victim.id, {
      reason: "bad actor",
      expiresAt: new Date(Date.now() + 86_400_000),
    });

    const result = await api.moderation.case(contextFor(mod), {
      targetType: "user",
      targetId: victim.id,
    });
    if (result.target.kind !== "user") throw new Error("expected a user target");
    expect(result.target.id).toBe(victim.id);
    expect(result.target.username).toBe(victim.session.user.username);
    expect(result.target.role).toBe("user");
    expect(result.target.banned).toBe(true);
    expect(result.target.banReason).toBe("bad actor");
    expect(result.target.banExpires).toBeInstanceOf(Date);
  });

  it("doesn't show a suspension that has ended as one still in force", async () => {
    const victim = await createTestUser();
    const mod = await moderatorUser();
    // Nothing clears `banned` when the time is up, so the row still says true.
    await setUserBan(victim.id, { reason: "old", expiresAt: new Date(Date.now() - 60_000) });

    const result = await api.moderation.case(contextFor(mod), {
      targetType: "user",
      targetId: victim.id,
    });
    expect(result.target).toMatchObject({ kind: "user", id: victim.id, banned: false });
  });

  it("is NOT_FOUND for a target that doesn't exist", async () => {
    const mod = await moderatorUser();
    await expect(
      api.moderation.case(contextFor(mod), { targetType: "post", targetId: randomUUID() }),
    ).rejects.toMatchObject({ code: "NOT_FOUND", message: "This post doesn't exist." });
    await expect(
      api.moderation.case(contextFor(mod), { targetType: "user", targetId: randomUUID() }),
    ).rejects.toMatchObject({ code: "NOT_FOUND", message: "This account doesn't exist." });
  });

  it("opens a case whose post or account is gone, with its reports and an unavailable target", async () => {
    const reporter = await createTestUser();
    const mod = await moderatorUser();
    // Reports outlive a purged account and a tombstoned post on purpose
    // (docs/product.md): the case must stay readable so it can be closed.
    const gonePostId = randomUUID();
    const goneUserId = randomUUID();
    await seedReport(reporter.id, "post", gonePostId, "spam");
    await seedReport(reporter.id, "user", goneUserId, "harassment");

    for (const [targetType, targetId] of [
      ["post", gonePostId],
      ["user", goneUserId],
    ] as const) {
      const result = await api.moderation.case(contextFor(mod), { targetType, targetId });
      expect(result.target).toEqual({ kind: "unavailable" });
      expect(result.reports).toHaveLength(1);
      expect(result.targetType).toBe(targetType);
      expect(result.targetId).toBe(targetId);
      // The case can be closed, which is what starts its 12-month clock.
      await expect(
        api.moderation.resolve(contextFor(mod), { targetType, targetId, outcome: "dismissed" }),
      ).resolves.toMatchObject({ resolved: 1 });
    }

    await clearQueueFixtures();
  });

  it("opens and closes a case about an account tombstone as unavailable", async () => {
    const author = await createTestUser();
    const replier = await createTestUser();
    const reporter = await createTestUser();
    const mod = await moderatorUser();
    // Deleting the author tombstones a post that has a reply: author_id null,
    // empty content, deleted_at set (migration 0011's trigger).
    const tombstone = await seedPostContent(author.id, "soon a tombstone");
    await seedPostContent(replier.id, "a reply", { parentId: tombstone.id });
    await seedReport(reporter.id, "post", tombstone.id, "spam");
    await anonContext.db.delete(user).where(eq(user.id, author.id));
    const [row] = await anonContext.db.select().from(post).where(eq(post.id, tombstone.id));
    expect(row).toMatchObject({ authorId: null, content: "" });

    const target = { targetType: "post", targetId: tombstone.id } as const;
    const result = await api.moderation.case(contextFor(mod), target);
    expect(result.target).toEqual({ kind: "unavailable" });
    expect(result.reports).toHaveLength(1);
    await expect(
      api.moderation.resolve(contextFor(mod), { ...target, outcome: "dismissed" }),
    ).resolves.toMatchObject({ resolved: 1 });

    await clearQueueFixtures();
  });
});

describe("resolve", () => {
  it("stamps the case's open reports, logs case_resolved with the outcome and reporter count", async () => {
    const author = await createTestUser();
    const r1 = await createTestUser();
    const r2 = await createTestUser();
    const mod = await moderatorUser();
    const postRow = await seedPostContent(author.id, "resolve me");
    await api.moderation.report(contextFor(r1), {
      targetType: "post",
      targetId: postRow.id,
      reason: "spam",
    });
    await api.moderation.report(contextFor(r2), {
      targetType: "post",
      targetId: postRow.id,
      reason: "harassment",
    });

    const result = await api.moderation.resolve(contextFor(mod), {
      targetType: "post",
      targetId: postRow.id,
      outcome: "dismissed",
      note: "no rule broken",
    });
    expect(result).toEqual({ targetType: "post", targetId: postRow.id, resolved: 2 });

    // The moderator never waits for the reporters' emails: the minute Cron's
    // delivery finds both notices due at once.
    const send = vi.mocked(testEmailSender.send);
    expect(send).not.toHaveBeenCalled();
    await deliverModerationEmails(contextFor(mod));
    expect(send.mock.calls.map(([email]) => email.to)).toEqual(
      expect.arrayContaining([r1.session.user.email, r2.session.user.email]),
    );

    const stamped = await anonContext.db
      .select({
        resolvedAt: report.resolvedAt,
        resolvedBy: report.resolvedBy,
        resolvedOutcome: report.resolvedOutcome,
        resolutionNote: report.resolutionNote,
      })
      .from(report)
      .where(eq(report.targetId, postRow.id));
    for (const row of stamped) {
      expect(row.resolvedAt).not.toBeNull();
      expect(row.resolvedBy).toBe(mod.id);
      expect(row.resolvedOutcome).toBe("dismissed");
      expect(row.resolutionNote).toBe("no rule broken");
    }

    const action = await latestAction("case_resolved", "post", postRow.id);
    expect(action?.details).toEqual({ outcome: "dismissed", reporterCount: 2 });
    expect(action?.note).toBe("no rule broken");
  });

  it("refuses a case with no open reports — no stamp, no case_resolved audit row", async () => {
    const author = await createTestUser();
    const mod = await moderatorUser();
    const postRow = await seedPostContent(author.id, "nothing to dismiss");

    await expect(
      api.moderation.resolve(contextFor(mod), {
        targetType: "post",
        targetId: postRow.id,
        outcome: "dismissed",
      }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "This case has no open reports to resolve.",
    });

    const action = await latestAction("case_resolved", "post", postRow.id);
    expect(action).toBeUndefined();
  });
});

describe("removePost and restorePost", () => {
  // A failed assertion must not leak state into the next test: the email
  // failure test installs a console.error spy and a one-shot testEmailSender.send
  // rejection, and neither survives a mid-test failure without this
  // (mockClear in the file's beforeEach only clears call records).
  afterEach(() => {
    vi.restoreAllMocks();
  });
  it("tombstones the post: feeds keep a bare stub, only the author sees the reason", async () => {
    const author = await createTestUser();
    const viewer = await createTestUser();
    const mod = await moderatorUser();
    const postRow = await seedPostContent(author.id, "remove me please");

    const result = await api.moderation.removePost(contextFor(mod), {
      postId: postRow.id,
      reason: "spam content",
    });
    expect(result).toEqual({ postId: postRow.id, removed: true });

    const viewerFeed = await api.post.list(contextFor(viewer), { feed: "global" });
    const viewerItem = viewerFeed.items.find((p) => p.id === postRow.id);
    expect(viewerItem?.removed).toBe(true);
    expect(viewerItem?.content).toBeNull();
    expect(viewerItem?.removedReason).toBeNull();

    const authorFeed = await api.post.list(contextFor(author), { feed: "global" });
    const authorItem = authorFeed.items.find((p) => p.id === postRow.id);
    expect(authorItem?.removed).toBe(true);
    expect(authorItem?.content).toBeNull();
    expect(authorItem?.removedReason).toBe("spam content");

    // The moderator case view still shows what the feeds hide.
    const caseResult = await api.moderation.case(contextFor(mod), {
      targetType: "post",
      targetId: postRow.id,
    });
    if (caseResult.target.kind !== "post") throw new Error("expected a post target");
    expect(caseResult.target.content).toBe("remove me please");
  });

  it("replies to a removed post stay visible and creatable", async () => {
    const author = await createTestUser();
    const mod = await moderatorUser();
    const parent = await seedPostContent(author.id, "removed parent");
    await api.moderation.removePost(contextFor(mod), { postId: parent.id, reason: "spam" });

    const created = await api.post.create(contextFor(author), {
      content: "still fine down here",
      parentId: parent.id,
    });
    const replies = await api.post.list(contextFor(author), { parentId: parent.id });
    expect(replies.items.map((p) => p.id)).toContain(created.id);
    expect(replies.items[0].removed).toBe(false);
  });

  it("stamps the post's open reports actioned", async () => {
    const author = await createTestUser();
    const reporter = await createTestUser();
    const mod = await moderatorUser();
    const postRow = await seedPostContent(author.id, "stamp me");
    await api.moderation.report(contextFor(reporter), {
      targetType: "post",
      targetId: postRow.id,
      reason: "spam",
    });

    await api.moderation.removePost(contextFor(mod), { postId: postRow.id, reason: "spam" });
    const [stamped] = await anonContext.db
      .select({
        resolvedAt: report.resolvedAt,
        resolvedBy: report.resolvedBy,
        resolvedOutcome: report.resolvedOutcome,
      })
      .from(report)
      .where(eq(report.reporterId, reporter.id));
    expect(stamped?.resolvedAt).not.toBeNull();
    expect(stamped?.resolvedBy).toBe(mod.id);
    expect(stamped?.resolvedOutcome).toBe("actioned");
  });

  it("logs post_removed, and restorePost logs post_restored and clears the tombstone", async () => {
    const author = await createTestUser();
    const mod = await moderatorUser();
    const postRow = await seedPostContent(author.id, "round trip");
    const attachmentPath = `/media/posts/${author.id}/${postRow.id}/${randomUUID()}.png`;
    await anonContext.db.insert(postAttachment).values({
      postId: postRow.id,
      position: 0,
      mediaPath: attachmentPath,
      contentType: "image/png",
      byteSize: 24,
      width: 256,
      height: 128,
    });
    await api.moderation.removePost(contextFor(mod), { postId: postRow.id, reason: "rule break" });
    const removal = await latestAction("post_removed", "post", postRow.id);
    expect(removal?.reason).toBe("rule break");
    expect(removal?.actorId).toBe(mod.id);

    await api.moderation.restorePost(contextFor(mod), { postId: postRow.id, note: "appeal won" });
    const [restored] = await anonContext.db
      .select({ removedAt: post.removedAt, removedReason: post.removedReason })
      .from(post)
      .where(eq(post.id, postRow.id));
    expect(restored?.removedAt).toBeNull();
    expect(restored?.removedReason).toBeNull();
    const restoreAction = await latestAction("post_restored", "post", postRow.id);
    expect(restoreAction?.note).toBe("appeal won");

    const feed = await api.post.list(contextFor(author), { feed: "global" });
    const item = feed.items.find((p) => p.id === postRow.id);
    expect(item?.removed).toBe(false);
    expect(item?.content).toBe("round trip");
    expect(item?.attachments).toEqual([
      expect.objectContaining({ position: 0, url: attachmentPath }),
    ]);
  });

  it("removing twice is refused, restoring twice is a silent no-op", async () => {
    const author = await createTestUser();
    const mod = await moderatorUser();
    const postRow = await seedPostContent(author.id, "double trouble");
    await api.moderation.removePost(contextFor(mod), { postId: postRow.id, reason: "spam" });
    await expect(
      api.moderation.removePost(contextFor(mod), { postId: postRow.id, reason: "spam again" }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST", message: "This post is already removed." });

    await api.moderation.restorePost(contextFor(mod), { postId: postRow.id });
    await expect(
      api.moderation.restorePost(contextFor(mod), { postId: postRow.id }),
    ).resolves.toEqual({ postId: postRow.id, restored: true });
  });

  it("concurrent restores log exactly one audit row and send exactly one email — the restore is atomic (issue #51)", async () => {
    const author = await createTestUser();
    const postRow = await seedPostContent(author.id, "race me");
    await api.moderation.removePost(contextFor(await moderatorUser()), {
      postId: postRow.id,
      reason: "spam",
    });

    // The filed race: a moderator clicking Restore in the case dialog while an
    // appeal overturn commits. Every caller passes the unlocked "is it still
    // removed?" read before any transaction writes — so each one logs
    // `post_restored` and emails the author, and the audit log ends up with a
    // row for a restore that never happened.
    const mods = await Promise.all(Array.from({ length: 5 }, () => moderatorUser()));
    const results = await Promise.all(
      mods.map((mod) => api.moderation.restorePost(contextFor(mod), { postId: postRow.id })),
    );
    expect(results).toHaveLength(mods.length);

    const restoredRows = await anonContext.db
      .select({ id: moderationAction.id })
      .from(moderationAction)
      .where(
        and(
          eq(moderationAction.action, "post_restored"),
          eq(moderationAction.targetType, "post"),
          postTarget(postRow.id),
        ),
      );
    expect(restoredRows).toHaveLength(1);

    const restoreEmails = vi
      .mocked(testEmailSender.send)
      .mock.calls.filter(([mail]) => mail.subject === "Your post was restored");
    expect(restoreEmails).toHaveLength(1);
  });

  it("refuses removal and restoration for author-deleted posts without audit events", async () => {
    const author = await createTestUser();
    const mod = await moderatorUser();
    const postRow = await seedPostContent(author.id, "author deleted");

    await api.post.delete(contextFor(author), { postId: postRow.id });

    await expect(
      api.moderation.removePost(contextFor(mod), { postId: postRow.id, reason: "late moderation" }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "This post was deleted by its author and can no longer be moderated.",
    });

    // Defense in depth for a row that carries both tombstones (for example,
    // one created by an older version or a race before the guard existed):
    // restore must not manufacture a `post_restored` event either.
    await anonContext.db
      .update(post)
      .set({ removedAt: new Date(), removedBy: mod.id, removedReason: "legacy removal" })
      .where(eq(post.id, postRow.id));

    await expect(
      api.moderation.restorePost(contextFor(mod), { postId: postRow.id }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "This post was deleted by its author and can no longer be moderated.",
    });

    const actions = await anonContext.db
      .select({ action: moderationAction.action })
      .from(moderationAction)
      .where(and(eq(moderationAction.targetType, "post"), postTarget(postRow.id)));
    expect(actions).toEqual([]);
  });

  it("an author-deleted post withdraws its open appeal instead of stranding it open", async () => {
    // The appellant IS the author, so deleting the contested post ends the
    // grievance: every path that would touch such a post must close its open
    // appeals `withdrawn` rather than leave them upholdable-but-never-
    // overturnable in the queue. The row is driven straight to both
    // tombstones because `post.delete` refuses a moderated post by design —
    // this is the legacy-row shape the guards exist for.
    const author = await createTestUser();
    const mod = await moderatorUser();
    const postRow = await seedPostContent(author.id, "deleted after removal");

    await api.moderation.removePost(contextFor(mod), {
      postId: postRow.id,
      reason: "first offense",
    });
    const removal = await latestAction("post_removed", "post", postRow.id);
    const opened = await api.moderation.appealOpen(anonContext, {
      token: await appealLink(removal!.id, author.id),
      reason: "The removal was unfair",
    });

    await anonContext.db
      .update(post)
      .set({ deletedAt: new Date("2026-08-24T17:00:00.000Z") })
      .where(eq(post.id, postRow.id));

    // A further moderation attempt refuses — and the refusal is what commits
    // the withdrawal (it runs outside the effect transaction precisely so a
    // throw cannot roll it back).
    await expect(
      api.moderation.removePost(contextFor(mod), { postId: postRow.id, reason: "again" }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "This post was deleted by its author and can no longer be moderated.",
    });
    const [appealRow] = await anonContext.db
      .select({ status: appeal.status, reviewedBy: appeal.reviewedBy })
      .from(appeal)
      .where(eq(appeal.id, opened.appealId));
    expect(appealRow).toMatchObject({ status: "withdrawn", reviewedBy: null });

    // Restore takes the same guard: idempotent on an already-withdrawn appeal.
    await expect(
      api.moderation.restorePost(contextFor(mod), { postId: postRow.id }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "This post was deleted by its author and can no longer be moderated.",
    });

    // And the withdrawn appeal is off the queue's case view.
    const caseDetail = await api.moderation.case(contextFor(mod), {
      targetType: "post",
      targetId: postRow.id,
    });
    expect(caseDetail.appeals).toEqual([]);
  });

  it("an overturned appeal against an author-deleted post is refused after withdrawing", async () => {
    const author = await createTestUser();
    const mod = await moderatorUser();
    const mod2 = await moderatorUser();
    const postRow = await seedPostContent(author.id, "deleted before review");

    await api.moderation.removePost(contextFor(mod), {
      postId: postRow.id,
      reason: "first offense",
    });
    const removal = await latestAction("post_removed", "post", postRow.id);
    const opened = await api.moderation.appealOpen(anonContext, {
      token: await appealLink(removal!.id, author.id),
      reason: "Please reconsider",
    });

    await anonContext.db
      .update(post)
      .set({ deletedAt: new Date("2026-08-24T17:30:00.000Z") })
      .where(eq(post.id, postRow.id));

    // The reviewer cannot overturn (nothing can be restored), and reaching
    // that conclusion is what withdraws the appeal. Upholding stays available,
    // but there is no open appeal left for it to resolve.
    await expect(
      api.moderation.appealReview(contextFor(mod2), {
        appealId: opened.appealId,
        outcome: "overturned",
      }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "This post was deleted by its author and can no longer be moderated.",
    });
    const [appealRow] = await anonContext.db
      .select({ status: appeal.status })
      .from(appeal)
      .where(eq(appeal.id, opened.appealId));
    expect(appealRow?.status).toBe("withdrawn");

    await expect(
      api.moderation.appealReview(contextFor(mod2), {
        appealId: opened.appealId,
        outcome: "upheld",
      }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "This appeal has already been resolved.",
    });
  });

  it("a concurrent author deletion and moderation removal cannot both win or leave a false audit row", async () => {
    const author = await createTestUser();
    const mod = await moderatorUser();
    const postRow = await seedPostContent(author.id, "race the tombstones");
    const [deletion, removal] = await Promise.allSettled([
      api.post.delete(contextFor(author), { postId: postRow.id }),
      api.moderation.removePost(contextFor(mod), {
        postId: postRow.id,
        reason: "raced moderation",
      }),
    ]);
    const [state] = await anonContext.db.select().from(post).where(eq(post.id, postRow.id));
    const actions = await anonContext.db
      .select({ action: moderationAction.action })
      .from(moderationAction)
      .where(postTarget(postRow.id));
    if (state.deletedAt) {
      expect(state.removedAt).toBeNull();
      expect(deletion.status).toBe("fulfilled");
      expect(removal).toMatchObject({ status: "rejected", reason: { code: "BAD_REQUEST" } });
      expect(actions).toEqual([]);
      expect(vi.mocked(testEmailSender.send)).not.toHaveBeenCalled();
    } else {
      expect(state.removedAt).toBeInstanceOf(Date);
      expect(removal.status).toBe("fulfilled");
      expect(deletion).toMatchObject({ status: "rejected", reason: { code: "BAD_REQUEST" } });
      expect(actions).toEqual([{ action: "post_removed" }]);
      expect(vi.mocked(testEmailSender.send)).toHaveBeenCalledTimes(1);
    }
  });

  it("is NOT_FOUND for a missing post", async () => {
    const mod = await moderatorUser();
    await expect(
      api.moderation.removePost(contextFor(mod), { postId: randomUUID(), reason: "spam" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND", message: "This post doesn't exist." });
    await expect(
      api.moderation.restorePost(contextFor(mod), { postId: randomUUID() }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});

describe("suspendUser", () => {
  it("locks the account: every session dies and sign-in is refused", async () => {
    // The credential fixture, on purpose: Better Auth enforces a ban at
    // sign-in, so "sign-in is refused" is only a real assertion when there is
    // a password that would otherwise work (see createPasswordTestUser).
    const victim = await createPasswordTestUser();
    const mod = await moderatorUser();
    const result = await api.moderation.suspendUser(contextFor(mod), {
      userId: victim.id,
      reason: "spam",
      durationSeconds: 3600,
    });
    expect(result.suspended).toBe(true);
    const [stored] = await anonContext.db
      .select({ banExpires: user.banExpires })
      .from(user)
      .where(eq(user.id, victim.id));
    expect(stored?.banExpires).toEqual(result.banExpires);
    expect(Math.abs(result.banExpires.getTime() - (Date.now() + 3600_000))).toBeLessThan(60_000);

    // The live session is gone, and the working password no longer opens a new one.
    expect(await auth.api.getSession({ headers: sessionHeaders(victim) })).toBeNull();
    await expect(
      auth.api.signInEmail({
        body: { email: victim.email, password: victim.password },
        returnHeaders: true,
      }),
    ).rejects.toThrow();
  });

  it("stamps open user-target reports actioned and logs the duration", async () => {
    const victim = await createTestUser();
    const reporter = await createTestUser();
    const mod = await moderatorUser();
    await api.moderation.report(contextFor(reporter), {
      targetType: "user",
      targetId: victim.id,
      reason: "harassment",
    });

    await api.moderation.suspendUser(contextFor(mod), {
      userId: victim.id,
      reason: "harassing others",
      durationSeconds: 3600,
    });
    const [stamped] = await anonContext.db
      .select({ resolvedOutcome: report.resolvedOutcome, resolvedBy: report.resolvedBy })
      .from(report)
      .where(eq(report.reporterId, reporter.id));
    expect(stamped?.resolvedOutcome).toBe("actioned");
    expect(stamped?.resolvedBy).toBe(mod.id);
    const action = await latestAction("user_suspended", "user", victim.id);
    expect(action?.details).toEqual({ durationSeconds: 3600 });
    expect(action?.reason).toBe("harassing others");
  });

  it("the rank guard refuses moderators acting on moderators, staff, admins, or themselves", async () => {
    const mod = await moderatorUser();
    const mod2 = await moderatorUser();
    const staff = await staffUser();
    const admin = await adminUser();

    const attempt = (userId: string) =>
      api.moderation.suspendUser(contextFor(mod), {
        userId,
        reason: "spam",
        durationSeconds: 3600,
      });
    await expect(attempt(mod2.id)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(attempt(staff.id)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(attempt(admin.id)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(attempt(mod.id)).rejects.toMatchObject({ code: "FORBIDDEN" });

    // Staff may suspend a moderator — one rank down.
    await expect(
      api.moderation.suspendUser(contextFor(staff), {
        userId: mod2.id,
        reason: "spam",
        durationSeconds: 3600,
      }),
    ).resolves.toMatchObject({ suspended: true });
  });

  it("bounds the duration — 3599s and 31536001s are refused", async () => {
    const victim = await createTestUser();
    const mod = await moderatorUser();
    for (const durationSeconds of [3599, 31_536_001]) {
      const response = await restRequest(
        `/api/v1/moderation/users/${victim.id}/suspensions`,
        jsonRequest("POST", { reason: "spam", durationSeconds }),
        mod,
      );
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: { code: "BAD_REQUEST" } });
    }
  });

  it("refuses a permanently banned account — the sentence stays permanent", async () => {
    const victim = await createTestUser();
    const staff = await staffUser();
    const mod = await moderatorUser();
    await api.moderation.banUser(contextFor(staff), {
      userId: victim.id,
      reason: "permanent spam",
    });

    // A suspension would replace `banExpires: null` with a lapsing expiry —
    // one moderator click silently downgrading a staff-issued permanent ban.
    await expect(
      api.moderation.suspendUser(contextFor(mod), {
        userId: victim.id,
        reason: "spam",
        durationSeconds: 3600,
      }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "This account is permanently banned. Unban it before suspending.",
    });

    const [row] = await anonContext.db
      .select({ banned: user.banned, banExpires: user.banExpires })
      .from(user)
      .where(eq(user.id, victim.id));
    expect(row?.banned).toBe(true);
    expect(row?.banExpires).toBeNull();
  });

  it("refuses a repeated permanent ban: one audit row, one email, the appeal stays open", async () => {
    const victim = await createTestUser();
    const staff = await staffUser();
    const otherStaff = await staffUser();

    try {
      await api.moderation.banUser(contextFor(staff), { userId: victim.id, reason: "first ban" });
      const first = await latestAction("user_banned", "user", victim.id);
      const opened = await api.moderation.appealOpen(anonContext, {
        token: await appealLink(first!.id, victim.id),
        reason: "The ban was mistaken",
      });
      const emailsBefore = vi.mocked(testEmailSender.send).mock.calls.length;

      await expect(
        api.moderation.banUser(contextFor(otherStaff), { userId: victim.id, reason: "second ban" }),
      ).rejects.toMatchObject({
        code: "BAD_REQUEST",
        message: "This account is already permanently banned.",
      });

      const bans = await anonContext.db
        .select({ id: moderationAction.id })
        .from(moderationAction)
        .where(and(eq(moderationAction.action, "user_banned"), userTarget(victim.id)));
      expect(bans).toHaveLength(1);
      const [openedRow] = await anonContext.db
        .select({ status: appeal.status })
        .from(appeal)
        .where(eq(appeal.id, opened.appealId));
      expect(openedRow?.status).toBe("open");
      expect(vi.mocked(testEmailSender.send).mock.calls).toHaveLength(emailsBefore);
      const [row] = await anonContext.db
        .select({ banned: user.banned, banExpires: user.banExpires, banReason: user.banReason })
        .from(user)
        .where(eq(user.id, victim.id));
      expect(row).toEqual({ banned: true, banExpires: null, banReason: "first ban" });
    } finally {
      await clearQueueFixtures();
    }
  });
});

describe("banUser and unbanUser", () => {
  it("banUser bans permanently; unbanUser logs user_unbanned", async () => {
    const victim = await createTestUser();
    const staff = await staffUser();
    await api.moderation.banUser(contextFor(staff), {
      userId: victim.id,
      reason: "permanent spam",
    });
    const [banned] = await anonContext.db
      .select({ banned: user.banned, banExpires: user.banExpires, banReason: user.banReason })
      .from(user)
      .where(eq(user.id, victim.id));
    expect(banned?.banned).toBe(true);
    expect(banned?.banExpires).toBeNull();
    expect(banned?.banReason).toBe("permanent spam");
    expect(await auth.api.getSession({ headers: sessionHeaders(victim) })).toBeNull();

    await api.moderation.unbanUser(contextFor(staff), { userId: victim.id, note: "appeal won" });
    const [cleared] = await anonContext.db
      .select({ banned: user.banned, banReason: user.banReason })
      .from(user)
      .where(eq(user.id, victim.id));
    expect(cleared?.banned).toBe(false);
    expect(cleared?.banReason).toBeNull();
    const action = await latestAction("user_unbanned", "user", victim.id);
    expect(action?.note).toBe("appeal won");
  });

  it("unsuspending logs user_unsuspended — the code follows the expiry read", async () => {
    const victim = await createTestUser();
    const staff = await staffUser();
    await api.moderation.suspendUser(contextFor(staff), {
      userId: victim.id,
      reason: "temporary spam",
      durationSeconds: 3600,
    });
    await api.moderation.unbanUser(contextFor(staff), { userId: victim.id });
    expect(await latestAction("user_unsuspended", "user", victim.id)).toBeDefined();
    expect(await latestAction("user_unbanned", "user", victim.id)).toBeUndefined();
  });

  it("unbanUser on an unbanned account is refused", async () => {
    const victim = await createTestUser();
    const staff = await staffUser();
    await expect(
      api.moderation.unbanUser(contextFor(staff), { userId: victim.id }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "This account isn't banned or suspended.",
    });
  });

  it("unbanUser carries the same rank guard as the sentence — staff cannot lift an admin's ban on a staff peer", async () => {
    const staffVictim = await staffUser();
    const admin = await adminUser();
    const staffReviewer = await staffUser();

    // Only an admin can impose a sentence on a staff member — and only
    // someone who could have imposed it may lift it (issue #38 review: the
    // inverse path was the one enforcement gap).
    await api.moderation.banUser(contextFor(admin), { userId: staffVictim.id, reason: "spam" });

    await expect(
      api.moderation.unbanUser(contextFor(staffReviewer), { userId: staffVictim.id }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    // The admin who could impose the sentence can lift it.
    await api.moderation.unbanUser(contextFor(admin), { userId: staffVictim.id });
    expect(await latestAction("user_unbanned", "user", staffVictim.id)).toBeDefined();
  });

  it("concurrent unbans log exactly one audit row and send exactly one email — the guard read is locked (issue #51)", async () => {
    const victim = await createTestUser();
    await api.moderation.banUser(contextFor(await staffUser()), {
      userId: victim.id,
      reason: "permanent spam",
    });

    // The filed race: several reviewers lifting the same sentence at once.
    // Every caller passes the unlocked "is it banned?" read before any
    // transaction writes — so each one logs `user_unbanned` and emails the
    // user, and the audit log ends up with rows for unbans that never happened.
    const staff = await Promise.all(Array.from({ length: 5 }, () => staffUser()));
    const results = await Promise.allSettled(
      staff.map((s) => api.moderation.unbanUser(contextFor(s), { userId: victim.id })),
    );

    // Strict mode: the winner lifts the sentence; every loser reads the
    // winner's committed clear under the row lock and refuses with the
    // caller-facing error instead of double-logging.
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    for (const r of rejected) {
      expect(r.reason).toMatchObject({
        code: "BAD_REQUEST",
        message: "This account isn't banned or suspended.",
      });
    }

    const unbannedRows = await anonContext.db
      .select({ id: moderationAction.id })
      .from(moderationAction)
      .where(
        and(
          eq(moderationAction.action, "user_unbanned"),
          eq(moderationAction.targetType, "user"),
          userTarget(victim.id),
        ),
      );
    expect(unbannedRows).toHaveLength(1);

    const unbanEmails = vi
      .mocked(testEmailSender.send)
      .mock.calls.filter(([mail]) => mail.subject === "Your account is no longer banned");
    expect(unbanEmails).toHaveLength(1);
  });
});

describe("unbanEffect", () => {
  it("refuses an absent sentence in strict mode and returns no effects when tolerateNotBanned is set", async () => {
    const target = await createTestUser();
    const actor = await staffUser();

    // Never banned. Strict mode — what moderation.unbanUser uses — refuses
    // with the caller-facing error.
    await expect(
      unbanEffect(anonContext, {
        userId: target.id,
        actorId: actor.id,
        actorRole: "staff",
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    // The tolerant effect mode accepts the same state: the caller
    // must not fail over a lost race with a manual unban, and the appeal
    // still gets stamped.
    await expect(
      unbanEffect(anonContext, {
        userId: target.id,
        actorId: actor.id,
        actorRole: "staff",
        tolerateNotBanned: true,
      }),
    ).resolves.toEqual({ pending: [] });

    // No audit row was written for either attempt — nothing was lifted.
    const rows = await anonContext.db
      .select({ id: moderationAction.id })
      .from(moderationAction)
      .where(userTarget(target.id));
    expect(rows).toHaveLength(0);
  });

  it("clears the sentence and returns the matching notice when the account is banned", async () => {
    const target = await createTestUser();
    await setUserBan(target.id, { reason: "permanent spam", expiresAt: null });
    const actor = await staffUser();

    const pending = await unbanEffect(anonContext, {
      userId: target.id,
      actorId: actor.id,
      actorRole: "staff",
    });
    expect(pending.pending).toHaveLength(1);
    expect(pending.pending[0].userId).toBe(target.id);
    expect((await buildPendingEmail(pending.pending[0], "en", anonContext.webOrigin)).subject).toBe(
      "Your account is no longer banned",
    );

    const [row] = await anonContext.db
      .select({ banned: user.banned, banExpires: user.banExpires })
      .from(user)
      .where(eq(user.id, target.id));
    expect(row?.banned).toBe(false);
    expect(row?.banExpires).toBeNull();
    expect(await latestAction("user_unbanned", "user", target.id)).toBeDefined();
  });
});

describe("setRole, team, auditLog", () => {
  it("setRole: staff may grant moderator; admin grants staff and admin; the swing is logged", async () => {
    const staff = await staffUser();
    const admin = await adminUser();
    const bob = await createTestUser();
    const carol = await createTestUser();
    const dave = await createTestUser();

    await api.moderation.setRole(contextFor(staff), { userId: bob.id, role: "moderator" });
    const [bobRow] = await anonContext.db
      .select({ role: user.role })
      .from(user)
      .where(eq(user.id, bob.id));
    expect(bobRow?.role).toBe("moderator");
    const action = await latestAction("role_changed", "user", bob.id);
    expect(action?.details).toEqual({ oldRole: "user", newRole: "moderator" });

    // Staff cannot grant staff or admin — that needs admin.
    await expect(
      api.moderation.setRole(contextFor(staff), { userId: carol.id, role: "staff" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await api.moderation.setRole(contextFor(admin), { userId: carol.id, role: "staff" });
    await api.moderation.setRole(contextFor(admin), { userId: dave.id, role: "admin" });
    const [carolRow] = await anonContext.db
      .select({ role: user.role })
      .from(user)
      .where(eq(user.id, carol.id));
    expect(carolRow?.role).toBe("staff");
  });

  it("setRole: granting at or above your own rank is refused, and same-role is a BAD_REQUEST", async () => {
    const admin = await adminUser();
    const staff = await staffUser();
    const bob = await createTestUser();
    await api.moderation.setRole(contextFor(admin), { userId: bob.id, role: "staff" });

    // Staff cannot touch another staff member (same rank), nor grant admin.
    await expect(
      api.moderation.setRole(contextFor(staff), { userId: bob.id, role: "moderator" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      api.moderation.setRole(contextFor(staff), { userId: bob.id, role: "admin" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    // Nobody can act on their own rank — even the admin on themselves.
    await expect(
      api.moderation.setRole(contextFor(admin), { userId: admin.id, role: "moderator" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    // Same-role is a plain refusal, not a no-op.
    await expect(
      api.moderation.setRole(contextFor(admin), { userId: bob.id, role: "staff" }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "This account already has that role.",
    });
  });

  it("the promoted user's next session opens the moderator surface", async () => {
    const admin = await adminUser();
    const bob = await createTestUser();
    await api.moderation.setRole(contextFor(admin), { userId: bob.id, role: "moderator" });
    // No cookieCache: the new role lands on the NEXT session fetch.
    const promoted = await freshSessionFor(bob);
    const [bobRow] = await anonContext.db
      .select({ role: user.role })
      .from(user)
      .where(eq(user.id, bob.id));
    expect(bobRow?.role).toBe("moderator");
    await expect(api.moderation.queue(contextFor(promoted))).resolves.toMatchObject({ items: [] });
  });

  it("team lists the moderation team ranked admin → staff → moderator", async () => {
    const admin = await adminUser();
    const staff = await staffUser();
    const mod = await moderatorUser();
    const result = await api.moderation.team(contextFor(admin));
    const roles = result.items
      .filter((member) => [admin.id, staff.id, mod.id].includes(member.id))
      .map((member) => member.role);
    expect(roles).toEqual(["admin", "staff", "moderator"]);

    await expect(api.moderation.team(contextFor(mod))).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("searchUsers reaches accounts the roster does not list, and carries the role each holds", async () => {
    const admin = await adminUser();
    // A handle unique to this test: the suite shares one database and every
    // other fixture is a `vitest<uuid>` account called "Vitest User", so a
    // query that matched those would assert against whatever ran before it.
    const tag = randomUUID().replace(/-/g, "").slice(0, 10);
    const plain = await createTestUser({ username: `zz${tag}`, name: `Zz ${tag} Plain` });
    const mod = await createTestUser({ username: `mm${tag}`, name: `Zz ${tag} Mod` });
    await setUserRole(mod.id, "moderator");

    // A plain `user` is invisible to `team` and reachable here — the whole
    // point of the procedure (issue #145).
    const roster = await api.moderation.team(contextFor(admin));
    expect(roster.items.map((member) => member.id)).not.toContain(plain.id);

    const byHandle = await api.moderation.searchUsers(contextFor(admin), { q: `zz${tag}` });
    expect(byHandle.items.map((row) => row.id)).toEqual([plain.id]);
    expect(byHandle.items[0]?.role).toBe("user");

    // A display-name substring finds both, handle-prefix match first: `mm…`
    // matches the moderator's handle, the plain account only by name.
    const byName = await api.moderation.searchUsers(contextFor(admin), { q: `mm${tag}` });
    expect(byName.items.map((row) => row.id)).toEqual([mod.id]);
    const byDisplayName = await api.moderation.searchUsers(contextFor(admin), { q: `Zz ${tag}` });
    expect(byDisplayName.items.map((row) => row.role).sort()).toEqual(["moderator", "user"]);
  });

  it("searchUsers keeps an exact handle ahead of enough prefix matches to fill the limit", async () => {
    const admin = await adminUser();
    const tag = randomUUID().replace(/-/g, "").slice(0, 10);
    const query = `sam${tag}`;
    const exactId = `exact-${tag}`;
    const prefixRows = Array.from({ length: 10 }, (_, index) => ({
      id: `prefix-${tag}-${index}`,
      name: `A Prefix ${String(index).padStart(2, "0")}`,
      email: `prefix-${tag}-${index}@example.com`,
      emailVerified: true,
      username: `${query}${index}`,
      displayUsername: `${query}${index}`,
      role: "user",
    }));
    await seedBatch(
      [
        ...prefixRows,
        {
          id: exactId,
          name: "Z Exact Handle",
          email: `exact-${tag}@example.com`,
          emailVerified: true,
          username: query,
          displayUsername: query,
          role: "user",
        },
      ].map((row) => anonContext.db.insert(user).values(row)),
    );

    const result = await api.moderation.searchUsers(contextFor(admin), { q: query });

    expect(result.items[0]?.id).toBe(exactId);
    expect(result.items.map((row) => row.id)).toContain(exactId);
  });

  it("searchUsers is staff-gated, like the roster it feeds", async () => {
    const plain = await createTestUser();
    const mod = await moderatorUser();

    await expect(
      api.moderation.searchUsers(contextFor(plain), { q: "vitest" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      api.moderation.searchUsers(contextFor(mod), { q: "vitest" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("an admin promotes an account found by search, and the roster then lists it", async () => {
    const admin = await adminUser();
    const tag = randomUUID().replace(/-/g, "").slice(0, 10);
    const target = await createTestUser({ username: `pp${tag}`, name: `Pp ${tag}` });

    const found = await api.moderation.searchUsers(contextFor(admin), { q: `pp${tag}` });
    const picked = found.items[0];
    expect(picked?.id).toBe(target.id);

    await api.moderation.setRole(contextFor(admin), {
      userId: picked?.id ?? "",
      role: "moderator",
    });

    const roster = await api.moderation.team(contextFor(admin));
    expect(roster.items.find((member) => member.id === target.id)?.role).toBe("moderator");
    const action = await latestAction("role_changed", "user", target.id);
    expect(action?.details).toEqual({ oldRole: "user", newRole: "moderator" });
  });

  it("auditLog keyset walk returns every action exactly once, newest first — the boundary row is never dropped", async () => {
    // The walk asserts against the WHOLE table, and each page is a procedure
    // call against the `moderate` rate tier (60/min per user). The suite
    // accumulates audit rows on purpose (evidence is append-only), so the
    // table only grows — truncating here keeps the walk bounded and
    // deterministic instead of one PR away from a rate-limit failure. The
    // append-only re-walk below still proves the head-of-queue behavior.
    await anonContext.db.delete(moderationAction);

    const staff = await staffUser();
    const victim = await createTestUser();
    const bob = await createTestUser();
    const carol = await createTestUser();
    const p1 = await seedPostContent(victim.id, "audit 1");
    const p2 = await seedPostContent(victim.id, "audit 2");

    await api.moderation.setRole(contextFor(staff), { userId: bob.id, role: "moderator" });
    await api.moderation.setRole(contextFor(staff), { userId: carol.id, role: "moderator" });
    await api.moderation.removePost(contextFor(staff), { postId: p1.id, reason: "one" });
    await api.moderation.removePost(contextFor(staff), { postId: p2.id, reason: "two" });
    await api.moderation.suspendUser(contextFor(staff), {
      userId: carol.id,
      reason: "three",
      durationSeconds: 3600,
    });

    const expected = (
      await anonContext.db
        .select({ id: moderationAction.id })
        .from(moderationAction)
        .orderBy(desc(moderationAction.createdAt), desc(moderationAction.id))
    ).map((row) => row.id);
    expect(expected.length).toBeGreaterThanOrEqual(5);

    // Regression guard for the cursor fix: every page size walks the exact
    // DB order — no dropped boundary row, no repeats, order preserved.
    for (const limit of [1, 3, 10]) {
      const walked = await walkAllAuditPages(contextFor(staff), limit);
      expect(walked).toEqual(expected);
    }

    // Append-only: one more action lands at the head of a re-walk.
    await api.moderation.unbanUser(contextFor(staff), { userId: carol.id });
    const newAction = await latestAction("user_unsuspended", "user", carol.id);
    const rewalked = await walkAllAuditPages(contextFor(staff), 10);
    expect(rewalked[0]).toBe(newAction!.id);
    expect(rewalked).toEqual([newAction!.id, ...expected]);
  });

  it("auditLog carries actor and target summaries for the actions", async () => {
    const staff = await staffUser();
    const bob = await createTestUser();
    // This test's own action becomes the newest row — nothing from an
    // earlier test can masquerade as the head of the walk.
    await api.moderation.setRole(contextFor(staff), { userId: bob.id, role: "moderator" });

    const page = await api.moderation.auditLog(contextFor(staff), { limit: 10 });
    const [first] = page.items;
    expect(first.action).toBe("role_changed");
    expect(first.actor?.id).toBe(staff.id);
    expect(first.actor?.username).toBe(staff.session.user.username);
    expect(first.targetUser?.id).toBe(bob.id);
    expect(first.targetUser?.username).toBe(bob.session.user.username);
    // SAFETY: the cast only adapts the Postgres item union to the cache's page shape; values pass through unchanged.
    expect(actionPostTarget(asActionRow(first))).toBeNull();
  });
});

describe("appeal flow", () => {
  it("signed-out appeal from the email link, reviewed by a different moderator, overturns and restores the post", async () => {
    const author = await createTestUser();
    const mod1 = await moderatorUser();
    const mod2 = await moderatorUser();
    const postRow = await seedPostContent(author.id, "appeal me please");
    await api.moderation.removePost(contextFor(mod1), {
      postId: postRow.id,
      reason: "rules violation",
    });
    const removal = await latestAction("post_removed", "post", postRow.id);
    const token = await appealLink(removal!.id, author.id);

    // Signed-out: the email link opens the appeal with no session at all.
    const opened = await api.moderation.appealOpen(anonContext, {
      token,
      reason: "I disagree with this removal",
    });
    expect(opened.appealId).toMatch(/^[0-9a-f-]{36}$/);
    expect(opened.status).toBe("open");
    const [appealRow] = await anonContext.db
      .select({
        actionId: appeal.actionId,
        appellantId: appeal.appellantId,
        tokenNonce: appeal.tokenNonce,
        reason: appeal.reason,
      })
      .from(appeal)
      .where(eq(appeal.id, opened.appealId));
    expect(appealRow?.actionId).toBe(removal!.id);
    expect(appealRow?.appellantId).toBe(author.id);
    expect(appealRow?.reason).toBe("I disagree with this removal");

    // Replaying the same link is refused — the nonce is spent.
    await expect(
      api.moderation.appealOpen(anonContext, { token, reason: "replaying the same link" }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "This appeal link has already been used.",
    });

    // The actor of the original action cannot review their own work.
    await expect(
      api.moderation.appealReview(contextFor(mod1), {
        appealId: opened.appealId,
        outcome: "overturned",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN", message: "You can't review your own action." });

    // A different moderator overturns: the post comes back, the inverse and
    // the resolution are both logged.
    const reviewed = await api.moderation.appealReview(contextFor(mod2), {
      appealId: opened.appealId,
      outcome: "overturned",
      note: "no rule broken",
    });
    expect(reviewed).toEqual({ appealId: opened.appealId, status: "overturned" });
    const [restored] = await anonContext.db
      .select({ removedAt: post.removedAt })
      .from(post)
      .where(eq(post.id, postRow.id));
    expect(restored?.removedAt).toBeNull();
    expect(await latestAction("post_restored", "post", postRow.id)).toBeDefined();
    const resolution = await latestAction("appeal_resolved", "post", postRow.id);
    expect(resolution?.details).toEqual({ outcome: "overturned" });

    // The case leaves the queue, and the author's feed shows the post again.
    expect(await walkAllQueuePages(contextFor(mod2), 1)).toHaveLength(0);
    const feed = await api.post.list(contextFor(author), { feed: "global" });
    const item = feed.items.find((p) => p.id === postRow.id);
    expect(item?.removed).toBe(false);
    expect(item?.content).toBe("appeal me please");

    // Reviewing twice is refused.
    await expect(
      api.moderation.appealReview(contextFor(mod2), {
        appealId: opened.appealId,
        outcome: "upheld",
      }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "This appeal has already been resolved.",
    });
  });

  it("a manual post restore closes its open appeal and removes the case from the queue", async () => {
    const author = await createTestUser();
    const mod = await moderatorUser();
    const postRow = await seedPostContent(author.id, "restore outside appeal review");
    await api.moderation.removePost(contextFor(mod), {
      postId: postRow.id,
      reason: "rules violation",
    });
    const removal = await latestAction("post_removed", "post", postRow.id);
    const opened = await api.moderation.appealOpen(anonContext, {
      token: await appealLink(removal!.id, author.id),
      reason: "This removal should be reversed",
    });

    expect(await walkAllQueuePages(contextFor(mod), 1)).toContainEqual({
      targetType: "post",
      targetId: postRow.id,
    });

    await api.moderation.restorePost(contextFor(mod), {
      postId: postRow.id,
      note: "restored after another review",
    });

    const [closed] = await anonContext.db
      .select({
        status: appeal.status,
        reviewedBy: appeal.reviewedBy,
        reviewedAt: appeal.reviewedAt,
      })
      .from(appeal)
      .where(eq(appeal.id, opened.appealId));
    expect(closed).toEqual({ status: "reversed", reviewedBy: null, reviewedAt: null });
    expect(await walkAllQueuePages(contextFor(mod), 1)).not.toContainEqual({
      targetType: "post",
      targetId: postRow.id,
    });
    const restoreEmails = vi
      .mocked(testEmailSender.send)
      .mock.calls.filter(([mail]) => mail.subject === "Your post was restored");
    expect(restoreEmails).toHaveLength(1);

    await clearQueueFixtures();
  });

  it("appeal creation racing manual restore never leaves a stale open appeal", async () => {
    const author = await createTestUser();
    const mod = await moderatorUser();
    const removals: Array<{ actionId: string; postId: string }> = [];
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const postRow = await seedPostContent(author.id, `appeal-open race ${attempt}`);
      await api.moderation.removePost(contextFor(mod), {
        postId: postRow.id,
        reason: "rules violation",
      });
      const removal = await latestAction("post_removed", "post", postRow.id);
      removals.push({ actionId: removal!.id, postId: postRow.id });
    }

    await Promise.all(
      removals.map(async ({ actionId, postId }) => {
        const token = await appealLink(actionId, author.id);
        return Promise.allSettled([
          api.moderation.appealOpen(anonContext, {
            token,
            reason: "This removal should be reversed",
          }),
          api.moderation.restorePost(contextFor(mod), { postId }),
        ]);
      }),
    );

    try {
      const staleAppeals = await anonContext.db
        .select({ id: appeal.id })
        .from(appeal)
        .where(
          and(
            eq(appeal.status, "open"),
            inArray(
              appeal.actionId,
              removals.map(({ actionId }) => actionId),
            ),
          ),
        );
      expect(staleAppeals).toHaveLength(0);
    } finally {
      await clearQueueFixtures();
    }
  });

  it("a manual restore racing an appeal overturn resolves once without duplicate effects", async () => {
    const author = await createTestUser();
    const actingMod = await moderatorUser();
    const reviewingMod = await moderatorUser();
    const postRow = await seedPostContent(author.id, "restore race with appeal review");
    await api.moderation.removePost(contextFor(actingMod), {
      postId: postRow.id,
      reason: "rules violation",
    });
    const removal = await latestAction("post_removed", "post", postRow.id);
    const opened = await api.moderation.appealOpen(anonContext, {
      token: await appealLink(removal!.id, author.id),
      reason: "This removal should be reversed",
    });

    const [manual, review] = await Promise.allSettled([
      api.moderation.restorePost(contextFor(actingMod), {
        postId: postRow.id,
        note: "manual review",
      }),
      api.moderation.appealReview(contextFor(reviewingMod), {
        appealId: opened.appealId,
        outcome: "overturned",
        note: "appeal review",
      }),
    ]);

    expect(manual.status).toBe("fulfilled");
    if (review.status === "rejected") {
      expect(review.reason).toMatchObject({
        code: "BAD_REQUEST",
        message: "This appeal has already been resolved.",
      });
    }

    const [closed] = await anonContext.db
      .select({ status: appeal.status })
      .from(appeal)
      .where(eq(appeal.id, opened.appealId));
    expect(["overturned", "reversed"]).toContain(closed?.status);
    const restoredRows = await anonContext.db
      .select({ id: moderationAction.id })
      .from(moderationAction)
      .where(
        and(
          eq(moderationAction.action, "post_restored"),
          eq(moderationAction.targetType, "post"),
          postTarget(postRow.id),
        ),
      );
    expect(restoredRows).toHaveLength(1);
    const restoreEmails = vi
      .mocked(testEmailSender.send)
      .mock.calls.filter(([mail]) => mail.subject === "Your post was restored");
    expect(restoreEmails).toHaveLength(1);

    await clearQueueFixtures();
  });

  it("manual unban and unsuspend close their open appeals as reversed", async () => {
    const suspendedUser = await createTestUser();
    const bannedUser = await createTestUser();
    const staff = await staffUser();
    await api.moderation.suspendUser(contextFor(staff), {
      userId: suspendedUser.id,
      reason: "temporary spam",
      durationSeconds: 3600,
    });
    await api.moderation.banUser(contextFor(staff), {
      userId: bannedUser.id,
      reason: "permanent spam",
    });
    const suspension = await latestAction("user_suspended", "user", suspendedUser.id);
    const ban = await latestAction("user_banned", "user", bannedUser.id);
    const suspensionAppeal = await api.moderation.appealOpen(anonContext, {
      token: await appealLink(suspension!.id, suspendedUser.id),
      reason: "The suspension should be reversed",
    });
    const banAppeal = await api.moderation.appealOpen(anonContext, {
      token: await appealLink(ban!.id, bannedUser.id),
      reason: "The ban should be reversed",
    });

    await api.moderation.unbanUser(contextFor(staff), { userId: suspendedUser.id });
    await api.moderation.unbanUser(contextFor(staff), { userId: bannedUser.id });

    const closed = await anonContext.db
      .select({ id: appeal.id, status: appeal.status, reviewedBy: appeal.reviewedBy })
      .from(appeal);
    expect(closed).toEqual(
      expect.arrayContaining([
        { id: suspensionAppeal.appealId, status: "reversed", reviewedBy: null },
        { id: banAppeal.appealId, status: "reversed", reviewedBy: null },
      ]),
    );
    const queue = await walkAllQueuePages(contextFor(staff), 1);
    expect(queue).not.toContainEqual({ targetType: "user", targetId: suspendedUser.id });
    expect(queue).not.toContainEqual({ targetType: "user", targetId: bannedUser.id });

    await clearQueueFixtures();
  });

  it("a manual role change closes an appeal against the role it supersedes", async () => {
    const userToPromote = await createTestUser();
    const admin = await adminUser();
    await api.moderation.setRole(contextFor(admin), {
      userId: userToPromote.id,
      role: "moderator",
    });
    const promotion = await latestAction("role_changed", "user", userToPromote.id);
    const opened = await api.moderation.appealOpen(anonContext, {
      token: await appealLink(promotion!.id, userToPromote.id),
      reason: "I do not want this role change",
    });

    await api.moderation.setRole(contextFor(admin), { userId: userToPromote.id, role: "user" });

    const [closed] = await anonContext.db
      .select({ status: appeal.status, reviewedBy: appeal.reviewedBy })
      .from(appeal)
      .where(eq(appeal.id, opened.appealId));
    expect(closed).toEqual({ status: "reversed", reviewedBy: null });
    expect(await walkAllQueuePages(contextFor(admin), 1)).not.toContainEqual({
      targetType: "user",
      targetId: userToPromote.id,
    });

    await clearQueueFixtures();
  });

  it("a newer suspension supersedes the old appeal and leaves the new sentence appealable", async () => {
    const victim = await createTestUser();
    const actingMod = await moderatorUser();
    const reviewingMod = await moderatorUser();

    try {
      await api.moderation.suspendUser(contextFor(actingMod), {
        userId: victim.id,
        reason: "first suspension",
        durationSeconds: 3600,
      });
      const first = await latestAction("user_suspended", "user", victim.id);
      const firstAppeal = await api.moderation.appealOpen(anonContext, {
        token: await appealLink(first!.id, victim.id),
        reason: "The first suspension was unfair",
      });

      await api.moderation.suspendUser(contextFor(actingMod), {
        userId: victim.id,
        reason: "second suspension",
        durationSeconds: 7200,
      });
      const second = await latestAction("user_suspended", "user", victim.id);
      expect(second?.id).not.toBe(first?.id);

      const secondAppeal = await api.moderation.appealOpen(anonContext, {
        token: await appealLink(second!.id, victim.id),
        reason: "The second suspension was unfair",
      });

      const statuses = await anonContext.db
        .select({ id: appeal.id, status: appeal.status, reviewedBy: appeal.reviewedBy })
        .from(appeal)
        .where(inArray(appeal.id, [firstAppeal.appealId, secondAppeal.appealId]));
      expect(statuses).toEqual(
        expect.arrayContaining([
          { id: firstAppeal.appealId, status: "superseded", reviewedBy: null },
          { id: secondAppeal.appealId, status: "open", reviewedBy: null },
        ]),
      );

      const detail = await api.moderation.case(contextFor(reviewingMod), {
        targetType: "user",
        targetId: victim.id,
      });
      expect(detail.appeals.map(({ id }) => id)).toEqual([secondAppeal.appealId]);

      await api.moderation.appealReview(contextFor(reviewingMod), {
        appealId: secondAppeal.appealId,
        outcome: "overturned",
      });
      const [cleared] = await anonContext.db
        .select({ banned: user.banned, banExpires: user.banExpires })
        .from(user)
        .where(eq(user.id, victim.id));
      expect(cleared?.banned).toBe(false);
      expect(cleared?.banExpires).toBeNull();
    } finally {
      await clearQueueFixtures();
    }
  });

  it("a ban supersedes an open suspension appeal without hiding the ban appeal", async () => {
    const victim = await createTestUser();
    const actingMod = await staffUser();
    const reviewingMod = await moderatorUser();

    try {
      await api.moderation.suspendUser(contextFor(actingMod), {
        userId: victim.id,
        reason: "temporary suspension",
        durationSeconds: 3600,
      });
      const suspension = await latestAction("user_suspended", "user", victim.id);
      const suspensionAppeal = await api.moderation.appealOpen(anonContext, {
        token: await appealLink(suspension!.id, victim.id),
        reason: "The suspension was mistaken",
      });

      await api.moderation.banUser(contextFor(actingMod), {
        userId: victim.id,
        reason: "permanent violation",
      });
      const ban = await latestAction("user_banned", "user", victim.id);
      const banAppeal = await api.moderation.appealOpen(anonContext, {
        token: await appealLink(ban!.id, victim.id),
        reason: "The permanent ban was mistaken",
      });

      const statuses = await anonContext.db
        .select({ id: appeal.id, status: appeal.status })
        .from(appeal)
        .where(inArray(appeal.id, [suspensionAppeal.appealId, banAppeal.appealId]));
      expect(statuses).toEqual(
        expect.arrayContaining([
          { id: suspensionAppeal.appealId, status: "superseded" },
          { id: banAppeal.appealId, status: "open" },
        ]),
      );

      const detail = await api.moderation.case(contextFor(reviewingMod), {
        targetType: "user",
        targetId: victim.id,
      });
      expect(detail.appeals).toHaveLength(1);
      expect(detail.appeals[0]?.id).toBe(banAppeal.appealId);

      await api.moderation.appealReview(contextFor(reviewingMod), {
        appealId: banAppeal.appealId,
        outcome: "upheld",
      });
      const [stillBanned] = await anonContext.db
        .select({ banned: user.banned, banExpires: user.banExpires })
        .from(user)
        .where(eq(user.id, victim.id));
      expect(stillBanned?.banned).toBe(true);
      expect(stillBanned?.banExpires).toBeNull();
    } finally {
      await clearQueueFixtures();
    }
  });

  it("the case detail keeps open appeals from separate moderation families in newest-first order", async () => {
    const victim = await staffUser();
    const actingAdmin = await adminUser();

    try {
      await api.moderation.setRole(contextFor(actingAdmin), {
        userId: victim.id,
        role: "moderator",
      });
      const roleChange = await latestAction("role_changed", "user", victim.id);
      const roleAppeal = await api.moderation.appealOpen(anonContext, {
        token: await appealLink(roleChange!.id, victim.id),
        reason: "The role change was mistaken",
      });

      await api.moderation.banUser(contextFor(actingAdmin), {
        userId: victim.id,
        reason: "account violation",
      });
      const ban = await latestAction("user_banned", "user", victim.id);
      const banAppeal = await api.moderation.appealOpen(anonContext, {
        token: await appealLink(ban!.id, victim.id),
        reason: "The ban was mistaken",
      });

      const detail = await api.moderation.case(contextFor(actingAdmin), {
        targetType: "user",
        targetId: victim.id,
      });
      expect(detail.appeals.map(({ id }) => id)).toEqual([banAppeal.appealId, roleAppeal.appealId]);
    } finally {
      await clearQueueFixtures();
    }
  });

  it("both outcomes refuse an open appeal whose action was superseded outside the wrapper", async () => {
    const victim = await createTestUser();
    const actingMod = await moderatorUser();
    const reviewingMod = await moderatorUser();

    try {
      await suspendUserEffect(anonContext, {
        userId: victim.id,
        actorId: actingMod.id,
        actorRole: actingMod.session.user.role ?? "moderator",
        reason: "first suspension",
        durationSeconds: 3600,
      });
      const first = await latestAction("user_suspended", "user", victim.id);
      const opened = await api.moderation.appealOpen(anonContext, {
        token: await appealLink(first!.id, victim.id),
        reason: "The first suspension was unfair",
      });

      // The raw effect models an older caller that bypasses the wrapper. The
      // review guard must still refuse both outcomes rather than resolving an
      // appeal for a sentence that no longer governs the account.
      await suspendUserEffect(anonContext, {
        userId: victim.id,
        actorId: actingMod.id,
        actorRole: actingMod.session.user.role ?? "moderator",
        reason: "second suspension",
        durationSeconds: 7200,
      });

      for (const outcome of ["upheld", "overturned"] as const) {
        await expect(
          api.moderation.appealReview(contextFor(reviewingMod), {
            appealId: opened.appealId,
            outcome,
          }),
        ).rejects.toMatchObject({
          code: "BAD_REQUEST",
          message: "A newer moderation action has superseded this one.",
        });
      }

      const [unchanged] = await anonContext.db
        .select({ status: appeal.status, reviewedBy: appeal.reviewedBy })
        .from(appeal)
        .where(eq(appeal.id, opened.appealId));
      expect(unchanged).toEqual({ status: "open", reviewedBy: null });
    } finally {
      await clearQueueFixtures();
    }
  });

  it("upholding leaves the action in force", async () => {
    const author = await createTestUser();
    const mod1 = await moderatorUser();
    const mod2 = await moderatorUser();
    const postRow = await seedPostContent(author.id, "uphold me");
    await api.moderation.removePost(contextFor(mod1), {
      postId: postRow.id,
      reason: "rules violation",
    });
    const removal = await latestAction("post_removed", "post", postRow.id);
    const opened = await api.moderation.appealOpen(anonContext, {
      token: await appealLink(removal!.id, author.id),
      reason: "I want it back",
    });
    const reviewed = await api.moderation.appealReview(contextFor(mod2), {
      appealId: opened.appealId,
      outcome: "upheld",
      note: "the rule was broken",
    });
    expect(reviewed).toEqual({ appealId: opened.appealId, status: "upheld" });

    const [stillRemoved] = await anonContext.db
      .select({ removedAt: post.removedAt })
      .from(post)
      .where(eq(post.id, postRow.id));
    expect(stillRemoved?.removedAt).not.toBeNull();
    expect(await latestAction("post_restored", "post", postRow.id)).toBeUndefined();
    const resolution = await latestAction("appeal_resolved", "post", postRow.id);
    expect(resolution?.details).toEqual({ outcome: "upheld" });
  });

  it("a token for the wrong user, an expired token, and garbage are refused", async () => {
    const author = await createTestUser();
    const stranger = await createTestUser();
    const mod = await moderatorUser();
    const postRow = await seedPostContent(author.id, "token checks");
    await api.moderation.removePost(contextFor(mod), { postId: postRow.id, reason: "spam" });
    const removal = await latestAction("post_removed", "post", postRow.id);

    await expect(
      api.moderation.appealOpen(anonContext, {
        token: "x".repeat(APPEAL_TOKEN_MAX_LENGTH + 1),
        reason: "This token is too large",
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    await expect(
      api.moderation.appealOpen(anonContext, {
        token: await appealLink(removal!.id, stranger.id),
        reason: "This link is not for me",
      }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "This appeal link is no longer valid.",
    });

    const expired = await appealLink(removal!.id, author.id, {
      iat: Math.floor(Date.now() / 1000) - 8 * 24 * 60 * 60,
    });
    await expect(
      api.moderation.appealOpen(anonContext, { token: expired, reason: "This link is stale" }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "This appeal link is invalid or has expired.",
    });

    await expect(
      api.moderation.appealOpen(anonContext, {
        token: "garbage-not-a-token",
        reason: "This link is nonsense",
      }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "This appeal link is invalid or has expired.",
    });
  });

  it("an action that can't be appealed, or one already undone, is refused", async () => {
    const author = await createTestUser();
    const mod = await moderatorUser();
    const postRow = await seedPostContent(author.id, "appealability checks");
    await api.moderation.removePost(contextFor(mod), { postId: postRow.id, reason: "spam" });
    const removal = await latestAction("post_removed", "post", postRow.id);
    await api.moderation.restorePost(contextFor(mod), { postId: postRow.id });
    const restoreAction = await latestAction("post_restored", "post", postRow.id);

    // post_restored is not an appealable action.
    await expect(
      api.moderation.appealOpen(anonContext, {
        token: await appealLink(restoreAction!.id, author.id),
        reason: "Restore this restore",
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST", message: "This action can't be appealed." });

    // The removal was already undone — nothing left to contest.
    await expect(
      api.moderation.appealOpen(anonContext, {
        token: await appealLink(removal!.id, author.id),
        reason: "The removal was wrong",
      }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "There's nothing to appeal anymore — this action was already undone.",
    });
  });

  it("a second open appeal on the same action is refused", async () => {
    const author = await createTestUser();
    const mod = await moderatorUser();
    const postRow = await seedPostContent(author.id, "one appeal only");
    await api.moderation.removePost(contextFor(mod), { postId: postRow.id, reason: "spam" });
    const removal = await latestAction("post_removed", "post", postRow.id);

    await api.moderation.appealOpen(anonContext, {
      token: await appealLink(removal!.id, author.id),
      reason: "First appeal",
    });
    // A fresh link for the same action still collides on the open appeal.
    await expect(
      api.moderation.appealOpen(anonContext, {
        token: await appealLink(removal!.id, author.id),
        reason: "Second appeal",
      }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "There's already an open appeal for this action.",
    });

    await clearQueueFixtures();
  });

  it("a reviewed appeal is final — a fresh link for the same action is refused even after the review", async () => {
    const author = await createTestUser();
    const mod = await moderatorUser();
    const mod2 = await moderatorUser();
    const postRow = await seedPostContent(author.id, "final appeal");

    await api.moderation.removePost(contextFor(mod), { postId: postRow.id, reason: "spam" });
    const removal = await latestAction("post_removed", "post", postRow.id);

    const opened = await api.moderation.appealOpen(anonContext, {
      token: await appealLink(removal!.id, author.id),
      reason: "This removal is unfair",
    });
    await api.moderation.appealReview(contextFor(mod2), {
      appealId: opened.appealId,
      outcome: "upheld",
    });

    // The action is still current (upheld), so a second appeal would
    // otherwise be meaningful — but the review is final by design: the
    // schema comment and the resolution email both promise it.
    await expect(
      api.moderation.appealOpen(anonContext, {
        token: await appealLink(removal!.id, author.id),
        reason: "Appealing again anyway",
      }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "This action has already been appealed, and the review is final.",
    });

    await clearQueueFixtures();
  });

  it("an appeal cannot overturn a newer sentence — the contested action must still be the latest of its kind", async () => {
    const author = await createTestUser();
    const mod = await moderatorUser();
    const mod2 = await moderatorUser();
    const postRow = await seedPostContent(author.id, "superseded removal");

    await api.moderation.removePost(contextFor(mod), {
      postId: postRow.id,
      reason: "first offense",
    });
    const removal1 = await latestAction("post_removed", "post", postRow.id);
    const opened = await api.moderation.appealOpen(anonContext, {
      token: await appealLink(removal1!.id, author.id),
      reason: "The first removal was unfair",
    });

    // Use raw effects as fixtures so this test can isolate the latest-action
    // gate. The public wrappers now close the old appeal as superseded, which
    // is covered by the forward-action tests above.
    await restorePostEffect(anonContext, {
      postId: postRow.id,
      actorId: mod.id,
      actorRole: "moderator",
    });
    await removePostEffect(anonContext, {
      postId: postRow.id,
      actorId: mod.id,
      actorRole: "moderator",
      reason: "second offense",
    });

    await expect(
      api.moderation.appealReview(contextFor(mod2), {
        appealId: opened.appealId,
        outcome: "overturned",
      }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "A newer moderation action has superseded this one.",
    });

    // The newer removal is untouched.
    const [row] = await anonContext.db
      .select({ removedAt: post.removedAt })
      .from(post)
      .where(eq(post.id, postRow.id));
    expect(row?.removedAt).not.toBeNull();

    // A fresh link for the superseded action can't open a new appeal either.
    await expect(
      api.moderation.appealOpen(anonContext, {
        token: await appealLink(removal1!.id, author.id),
        reason: "Appealing the old removal",
      }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "A newer moderation action has superseded this one.",
    });

    await clearQueueFixtures();
  });

  it("an overturn cannot restore a rank above the reviewer's own — only a rank that could manage the state may undo it", async () => {
    const victim = await staffUser();
    const admin = await adminUser();
    const otherAdmin = await adminUser();
    const mod = await moderatorUser();

    // The admin demotes the staff member; the demotion is appealable.
    await api.moderation.setRole(contextFor(admin), { userId: victim.id, role: "moderator" });
    const demotion = await latestAction("role_changed", "user", victim.id);

    const opened = await api.moderation.appealOpen(anonContext, {
      token: await appealLink(demotion!.id, victim.id),
      reason: "I should keep my rank",
    });

    // A moderator reviewer cannot overturn — that would re-grant staff, a
    // state they could never have imposed (issue #38 review).
    await expect(
      api.moderation.appealReview(contextFor(mod), {
        appealId: opened.appealId,
        outcome: "overturned",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    // An admin (not the original actor) can: the restore is another role
    // change, logged with the full swing.
    await api.moderation.appealReview(contextFor(otherAdmin), {
      appealId: opened.appealId,
      outcome: "overturned",
    });
    const [row] = await anonContext.db
      .select({ role: user.role })
      .from(user)
      .where(eq(user.id, victim.id));
    expect(row?.role).toBe("staff");
  });

  it("the signed-in stub path: the author appeals their own removed post; others are refused", async () => {
    const author = await createTestUser();
    const stranger = await createTestUser();
    const mod = await moderatorUser();
    const postRow = await seedPostContent(author.id, "stub appeal");
    await api.moderation.removePost(contextFor(mod), { postId: postRow.id, reason: "spam" });

    const opened = await api.moderation.appealOpen(contextFor(author), {
      postId: postRow.id,
      reason: "Appealing from the stub",
    });
    expect(opened.appealId).toMatch(/^[0-9a-f-]{36}$/);
    expect(opened.status).toBe("open");

    await expect(
      api.moderation.appealOpen(contextFor(stranger), {
        postId: postRow.id,
        reason: "Not my post to appeal",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN", message: "You can only appeal your own posts." });

    // A post with no removal record has nothing to appeal.
    const neverRemoved = await seedPostContent(author.id, "never removed");
    await expect(
      api.moderation.appealOpen(contextFor(author), {
        postId: neverRemoved.id,
        reason: "Nothing happened here",
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND", message: "This post has no removal to appeal." });

    // Signed out, the stub path has no session to authenticate with.
    await expect(
      api.moderation.appealOpen(anonContext, { postId: postRow.id, reason: "No session at all" }),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });

    await clearQueueFixtures();
  });

  it("exactly one of token or postId must be provided — and the reason has its 10..2000 bounds", async () => {
    const mod = await moderatorUser();
    await expect(
      api.moderation.appealOpen(anonContext, { reason: "No identifier at all" }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "Provide either an appeal link or the removed post.",
    });
    await expect(
      api.moderation.appealOpen(anonContext, {
        token: "whatever",
        postId: randomUUID(),
        reason: "Both identifiers at once",
      }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "Provide either an appeal link or the removed post.",
    });

    const author = await createTestUser();
    const postRow = await seedPostContent(author.id, "reason bounds");
    await api.moderation.removePost(contextFor(mod), { postId: postRow.id, reason: "spam" });
    const removal = await latestAction("post_removed", "post", postRow.id);
    const short = await restRequest(
      "/api/v1/appeals",
      jsonRequest("POST", { token: await appealLink(removal!.id, author.id), reason: "short" }),
    );
    expect(short.status).toBe(400);
    expect(await short.json()).toMatchObject({ error: { code: "BAD_REQUEST" } });
  });

  it("suspension overturn: the account is unsuspended and can sign back in", async () => {
    // Credential fixture: "can sign back in" is the assertion (see the
    // suspendUser lock test for why an ordinary fixture makes it vacuous).
    const victim = await createPasswordTestUser();
    const mod1 = await moderatorUser();
    const mod2 = await moderatorUser();
    await api.moderation.suspendUser(contextFor(mod1), {
      userId: victim.id,
      reason: "spam",
      durationSeconds: 3600,
    });
    const suspension = await latestAction("user_suspended", "user", victim.id);

    const opened = await api.moderation.appealOpen(anonContext, {
      token: await appealLink(suspension!.id, victim.id),
      reason: "I was not spamming",
    });
    await api.moderation.appealReview(contextFor(mod2), {
      appealId: opened.appealId,
      outcome: "overturned",
    });

    const [cleared] = await anonContext.db
      .select({ banned: user.banned, banExpires: user.banExpires, banReason: user.banReason })
      .from(user)
      .where(eq(user.id, victim.id));
    expect(cleared?.banned).toBe(false);
    expect(cleared?.banExpires).toBeNull();
    expect(cleared?.banReason).toBeNull();
    expect(await latestAction("user_unsuspended", "user", victim.id)).toBeDefined();

    // ...and the password that was refused while the sentence stood works again.
    const signIn = await auth.api.signInEmail({
      body: { email: victim.email, password: victim.password },
      returnHeaders: true,
    });
    expect(signIn.headers.get("set-cookie")).toBeTruthy();
  });

  it("the report-tier budget gates the signed-in postId branch — a 21st appeal in a minute trips TOO_MANY_REQUESTS", async () => {
    const author = await createTestUser();
    const mod = await moderatorUser();
    const postRow = await seedPostContent(author.id, "appeal budget fodder");
    await api.moderation.removePost(contextFor(mod), { postId: postRow.id, reason: "spam" });

    // Every call lands on the same key (`report:appeal:<actionId>`): the
    // first opens the appeal, the rest are refused as duplicates — and each
    // still consumes budget, so the 21st call trips the tier.
    let refused: Error | null = null;
    for (let i = 0; i < RATE_LIMITS.report.limit + 1; i++) {
      try {
        await api.moderation.appealOpen(contextFor(author), {
          postId: postRow.id,
          reason: "Appeal budget fodder",
        });
      } catch (error) {
        if (!(error instanceof Error)) {
          throw new Error("expected an Error instance", { cause: error });
        }
        refused = error;
      }
    }

    expect(refused).toMatchObject({ code: "TOO_MANY_REQUESTS" });

    await clearQueueFixtures();
  });

  it("the report-tier budget also gates the signed-out token branch, keyed on the link's nonce", async () => {
    const author = await createTestUser();
    const mod = await moderatorUser();
    const postRow = await seedPostContent(author.id, "appeal budget fodder");
    await api.moderation.removePost(contextFor(mod), { postId: postRow.id, reason: "spam" });
    const removal = await latestAction("post_removed", "post", postRow.id);
    const token = await appealLink(removal!.id, author.id);

    // Replays of one link share its nonce's budget (`report:appeal:<nonce>`):
    // the first opens the appeal, later ones are refused as used links — and
    // each still consumes budget, so the 21st replay trips the tier.
    let refused: Error | null = null;
    for (let i = 0; i < RATE_LIMITS.report.limit + 1; i++) {
      try {
        await api.moderation.appealOpen(anonContext, { token, reason: "Appeal budget fodder" });
      } catch (error) {
        if (!(error instanceof Error)) {
          throw new Error("expected an Error instance", { cause: error });
        }
        refused = error;
      }
    }

    expect(refused).toMatchObject({ code: "TOO_MANY_REQUESTS" });

    await clearQueueFixtures();
  });
});

describe("actor versus subject", () => {
  const removeAs = (actor: TestUser, postId: string) =>
    api.moderation.removePost(contextFor(actor), { postId, reason: "spam" });
  const restoreAs = (actor: TestUser, postId: string) =>
    api.moderation.restorePost(contextFor(actor), { postId });
  const reviewAs = (actor: TestUser, appealId: string, outcome: "upheld" | "overturned") =>
    api.moderation.appealReview(contextFor(actor), { appealId, outcome });
  const postState = async (postId: string) => {
    const [row] = await anonContext.db
      .select({ removedAt: post.removedAt })
      .from(post)
      .where(eq(post.id, postId));
    return row;
  };
  const actionCount = async (postId: string) => {
    const rows = await anonContext.db
      .select({ id: moderationAction.id })
      .from(moderationAction)
      .where(postTarget(postId));
    return rows.length;
  };

  it("a moderator cannot remove their own post, or restore it after staff removed it", async () => {
    const mod = await moderatorUser();
    const staff = await staffUser();
    const own = await seedPostContent(mod.id, "my own post");

    await expect(removeAs(mod, own.id)).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: "You can't moderate your own post.",
    });
    expect((await postState(own.id))?.removedAt).toBeNull();
    expect(await actionCount(own.id)).toBe(0);

    await removeAs(staff, own.id);
    const removedAt = (await postState(own.id))?.removedAt;
    expect(removedAt).not.toBeNull();
    const actions = await actionCount(own.id);

    await expect(restoreAs(mod, own.id)).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: "You can't moderate your own post.",
    });
    expect((await postState(own.id))?.removedAt).toEqual(removedAt);
    expect(await actionCount(own.id)).toBe(actions);
  });

  it("a moderator cannot remove a staff member's post, while staff can remove a moderator's", async () => {
    const mod = await moderatorUser();
    const staff = await staffUser();
    const staffPost = await seedPostContent(staff.id, "staff post");
    const modPost = await seedPostContent(mod.id, "moderator post");

    await expect(removeAs(mod, staffPost.id)).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect((await postState(staffPost.id))?.removedAt).toBeNull();
    expect(await actionCount(staffPost.id)).toBe(0);

    await removeAs(staff, modPost.id);
    expect((await postState(modPost.id))?.removedAt).not.toBeNull();
  });

  it("a moderator can neither review their own appeal nor, as a peer, overturn it", async () => {
    try {
      const author = await moderatorUser();
      const peer = await moderatorUser();
      const s1 = await staffUser();
      const s2 = await staffUser();
      const postRow = await seedPostContent(author.id, "removed moderator post");
      await removeAs(s1, postRow.id);
      const opened = await api.moderation.appealOpen(contextFor(author), {
        postId: postRow.id,
        reason: "Appealing my own post",
      });

      await expect(reviewAs(author, opened.appealId, "overturned")).rejects.toMatchObject({
        code: "FORBIDDEN",
        message: "You can't review your own appeal.",
      });
      await expect(reviewAs(peer, opened.appealId, "overturned")).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
      expect((await postState(postRow.id))?.removedAt).not.toBeNull();

      await reviewAs(s2, opened.appealId, "overturned");
      expect((await postState(postRow.id))?.removedAt).toBeNull();
    } finally {
      await clearQueueFixtures();
    }
  });

  it("a moderator cannot uphold an appeal against a sanction on staff; another admin can", async () => {
    try {
      const admin = await adminUser();
      const admin2 = await adminUser();
      const mod = await moderatorUser();
      const victim = await staffUser();

      await api.moderation.suspendUser(contextFor(admin), {
        userId: victim.id,
        reason: "spam",
        durationSeconds: 3600,
      });
      const suspension = await latestAction("user_suspended", "user", victim.id);
      const opened = await api.moderation.appealOpen(anonContext, {
        token: await appealLink(suspension!.id, victim.id),
        reason: "Unfair suspension",
      });

      await expect(reviewAs(mod, opened.appealId, "upheld")).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
      const [still] = await anonContext.db
        .select({ status: appeal.status })
        .from(appeal)
        .where(eq(appeal.id, opened.appealId));
      expect(still?.status).toBe("open");

      await expect(reviewAs(admin2, opened.appealId, "upheld")).resolves.toMatchObject({
        status: "upheld",
      });
    } finally {
      await clearQueueFixtures();
    }
  });

  it("a reported moderator cannot open or resolve a case about themselves or their post", async () => {
    try {
      const subject = await moderatorUser();
      const other = await moderatorUser();
      const r1 = await createTestUser();
      const r2 = await createTestUser();
      const subjectPost = await seedPostContent(subject.id, "reported moderator post");
      await seedReport(r1.id, "user", subject.id, "spam");
      await seedReport(r2.id, "user", subject.id, "spam");
      await seedReport(r1.id, "post", subjectPost.id, "spam");
      await seedReport(r2.id, "post", subjectPost.id, "spam");

      const targets = [
        { targetType: "user", targetId: subject.id },
        { targetType: "post", targetId: subjectPost.id },
      ] as const;
      for (const target of targets) {
        await expect(api.moderation.case(contextFor(subject), target)).rejects.toMatchObject({
          code: "FORBIDDEN",
        });
        await expect(
          api.moderation.resolve(contextFor(subject), { ...target, outcome: "dismissed" }),
        ).rejects.toMatchObject({
          code: "FORBIDDEN",
          message: "You can't resolve a case about yourself.",
        });
      }
      const open = await anonContext.db
        .select({ reporterId: report.reporterId })
        .from(report)
        .where(and(inArray(report.reporterId, [r1.id, r2.id]), sql`${report.resolvedAt} is null`));
      expect(open).toHaveLength(4);

      for (const target of targets) {
        await expect(
          api.moderation.resolve(contextFor(other), { ...target, outcome: "dismissed" }),
        ).resolves.toMatchObject({ resolved: 2 });
      }
    } finally {
      await clearQueueFixtures();
    }
  });
});
