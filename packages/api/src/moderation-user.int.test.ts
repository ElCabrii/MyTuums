import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { call } from "@orpc/server";
import { and, eq, sql } from "drizzle-orm";
import {
  appeal,
  moderationAction,
  moderationEmail,
  notification,
  report,
  session,
  user,
} from "@my-tuums/db/schema";
import { db } from "./testing/runtime.js";
import {
  anonContext,
  contextFor,
  createTestUser,
  freshSessionFor,
  setUserBan,
  setUserRole,
  testEmailSender,
  truncateAll,
} from "./testing/harness.js";
import { banUser, setRole, suspendUser, unbanUser } from "./moderation-actions.js";
import { userModerationStatements } from "./moderation-user.js";
import { appRouter } from "./router.js";

beforeEach(truncateAll);
afterAll(truncateAll);

describe("atomic D1 account moderation", () => {
  it("case resolution rolls back on report-stamp failure and concurrent retries resolve only once", async () => {
    const target = await createTestUser();
    const actor = await createTestUser();
    await setUserRole(actor.id, "moderator");
    const moderator = await freshSessionFor(actor);
    const reporter = await createTestUser();
    await db
      .insert(report)
      .values({ reporterId: reporter.id, targetType: "user", targetId: target.id, reason: "spam" });
    const resolve = () =>
      call(
        appRouter.moderation.resolve,
        {
          targetType: "user",
          targetId: target.id,
          outcome: "dismissed",
        },
        { context: contextFor(moderator) },
      );
    await db.run(sql`create trigger reject_report_stamp_test before update on report
      when new.resolved_at is not null
      begin select raise(abort, 'injected report resolution failure'); end`);
    try {
      await expect(resolve()).rejects.toThrow();
    } finally {
      await db.run(sql`drop trigger reject_report_stamp_test`);
    }
    expect((await db.select().from(report))[0].resolvedAt).toBeNull();
    expect(await db.select().from(moderationAction)).toHaveLength(0);
    expect(vi.mocked(testEmailSender.send)).not.toHaveBeenCalled();
    const results = await Promise.allSettled([resolve(), resolve()]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.find((result) => result.status === "rejected")).toMatchObject({
      status: "rejected",
      reason: { code: "BAD_REQUEST" },
    });
    const actions = await db.select().from(moderationAction);
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({
      action: "case_resolved",
      details: { outcome: "dismissed", reporterCount: 1 },
    });
    expect(vi.mocked(testEmailSender.send)).toHaveBeenCalledTimes(1);
  });

  it("a failed ban preserves active sessions, open reports, account state and notification history", async () => {
    const target = await createTestUser();
    const actor = await createTestUser();
    await setUserRole(actor.id, "admin");
    const reporter = await createTestUser();
    const sessions = await db.select().from(session).where(eq(session.userId, target.id));
    expect(sessions.length).toBeGreaterThan(0);
    await db
      .insert(report)
      .values({ reporterId: reporter.id, targetType: "user", targetId: target.id, reason: "spam" });
    const ban = () =>
      banUser(anonContext, {
        userId: target.id,
        actorId: actor.id,
        actorRole: "admin",
        reason: "spam",
      });
    await db.run(sql`create trigger reject_ban_test before update on user
      when new.banned = 1
      begin select raise(abort, 'injected ban failure'); end`);
    try {
      await expect(ban()).rejects.toThrow();
    } finally {
      await db.run(sql`drop trigger reject_ban_test`);
    }
    expect((await db.select().from(user).where(eq(user.id, target.id)))[0].banned).toBe(false);
    expect(await db.select().from(session).where(eq(session.userId, target.id))).toEqual(sessions);
    expect((await db.select().from(report))[0].resolvedAt).toBeNull();
    expect(await db.select().from(moderationAction)).toHaveLength(0);
    expect(await db.select().from(notification)).toHaveLength(0);
    expect(vi.mocked(testEmailSender.send)).not.toHaveBeenCalled();
    await ban();
    expect(await db.select().from(session).where(eq(session.userId, target.id))).toHaveLength(0);
    expect((await db.select().from(report))[0].resolvedOutcome).toBe("actioned");
    expect(await db.select().from(moderationAction)).toHaveLength(1);
    expect(await db.select().from(notification)).toHaveLength(1);
    expect(vi.mocked(testEmailSender.send)).toHaveBeenCalledTimes(1);
  });

  it("supersedes only sanction appeals and reverses only the matching control family", async () => {
    const target = await createTestUser();
    const actor = await createTestUser();
    await setUserRole(actor.id, "admin");
    const args = { userId: target.id, actorId: actor.id, actorRole: "admin" };
    const openFor = async (code: string) => {
      const [action] = await db
        .select()
        .from(moderationAction)
        .where(
          and(eq(moderationAction.targetUserId, target.id), eq(moderationAction.action, code)),
        );
      const [opened] = await db
        .insert(appeal)
        .values({
          actionId: action.id,
          appellantId: target.id,
          tokenNonce: crypto.randomUUID(),
          reason: "Please review this action.",
        })
        .returning();
      return opened;
    };
    const expires = await suspendUser(anonContext, {
      ...args,
      reason: "First sentence",
      durationSeconds: 3600,
    });
    expect((await db.select().from(user).where(eq(user.id, target.id)))[0].banExpires).toEqual(
      expires,
    );
    const sanctionAppeal = await openFor("user_suspended");
    await setRole(anonContext, { ...args, role: "moderator" });
    const roleAppeal = await openFor("role_changed");
    await banUser(anonContext, { ...args, reason: "New sentence" });
    expect(
      (await db.select().from(appeal).where(eq(appeal.id, sanctionAppeal.id)))[0],
    ).toMatchObject({
      status: "superseded",
      reviewedAt: null,
      reviewedBy: null,
    });
    expect((await db.select().from(appeal).where(eq(appeal.id, roleAppeal.id)))[0].status).toBe(
      "open",
    );
    const banAppeal = await openFor("user_banned");
    await unbanUser(anonContext, args);
    expect((await db.select().from(appeal).where(eq(appeal.id, banAppeal.id)))[0]).toMatchObject({
      status: "reversed",
      reviewedAt: null,
      reviewedBy: null,
    });
    expect((await db.select().from(appeal).where(eq(appeal.id, roleAppeal.id)))[0].status).toBe(
      "open",
    );
    await setRole(anonContext, { ...args, role: "user" });
    expect((await db.select().from(appeal).where(eq(appeal.id, roleAppeal.id)))[0]).toMatchObject({
      status: "reversed",
      reviewedAt: null,
      reviewedBy: null,
    });
  });
});

describe("a moderator may extend a suspension but not shorten it (plan 007)", () => {
  const WEEK = 7 * 24 * 3600;

  /** A live week-long suspension, an open appeal and report against it, and a session it did not end. */
  async function suspendedUser() {
    const target = await createTestUser();
    const mod = await createTestUser();
    await setUserRole(mod.id, "moderator");
    const staff = await createTestUser();
    await setUserRole(staff.id, "staff");
    await suspendUser(anonContext, {
      userId: target.id,
      actorId: staff.id,
      actorRole: "staff",
      reason: "first",
      durationSeconds: WEEK,
    });
    const [first] = await db
      .select()
      .from(moderationAction)
      .where(eq(moderationAction.targetUserId, target.id));
    await db.insert(appeal).values({
      actionId: first.id,
      appellantId: target.id,
      tokenNonce: crypto.randomUUID(),
      reason: "Please review this action.",
    });
    const reporter = await createTestUser();
    await db
      .insert(report)
      .values({ reporterId: reporter.id, targetType: "user", targetId: target.id, reason: "spam" });
    await db.insert(session).values({
      id: crypto.randomUUID(),
      token: crypto.randomUUID(),
      userId: target.id,
      expiresAt: new Date(Date.now() + 3_600_000),
      updatedAt: new Date(),
    });
    vi.mocked(testEmailSender.send).mockClear();
    return { target, mod, staff };
  }

  const stateOf = async (userId: string) => ({
    user: (await db.select().from(user).where(eq(user.id, userId)))[0],
    actions: await db
      .select()
      .from(moderationAction)
      .where(eq(moderationAction.targetUserId, userId)),
    sessions: await db.select().from(session).where(eq(session.userId, userId)),
    appeals: await db.select().from(appeal).where(eq(appeal.appellantId, userId)),
    reports: await db.select().from(report).where(eq(report.targetId, userId)),
    notices: await db.select().from(notification).where(eq(notification.recipientId, userId)),
    pendingEmails: await db.select().from(moderationEmail),
    emailsSent: vi.mocked(testEmailSender.send).mock.calls.length,
  });

  const suspend = (
    target: { id: string },
    actor: { id: string },
    actorRole: string,
    durationSeconds: number,
  ) =>
    suspendUser(anonContext, {
      userId: target.id,
      actorId: actor.id,
      actorRole,
      reason: "again",
      durationSeconds,
    });

  it("refuses a shorter suspension and leaves audit, email, appeal, report and session untouched", async () => {
    const { target, mod } = await suspendedUser();
    const before = await stateOf(target.id);
    expect(before.sessions).toHaveLength(1);
    expect(before.appeals[0]).toMatchObject({ status: "open" });

    await expect(suspend(target, mod, "moderator", 3600)).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: "Only staff can shorten a suspension.",
    });

    expect(await stateOf(target.id)).toEqual(before);
  });

  it("lets a moderator extend a suspension", async () => {
    const { target, mod } = await suspendedUser();
    const before = await stateOf(target.id);
    const expires = await suspend(target, mod, "moderator", 2 * WEEK);
    expect(expires.getTime()).toBeGreaterThan(before.user.banExpires!.getTime());
    expect((await stateOf(target.id)).appeals[0]).toMatchObject({ status: "superseded" });
  });

  it("lets staff and admins shorten it", async () => {
    for (const role of ["staff", "admin"] as const) {
      const { target } = await suspendedUser();
      const actor = await createTestUser();
      await setUserRole(actor.id, role);
      const expires = await suspend(target, actor, role, 3600);
      expect(Math.abs(expires.getTime() - (Date.now() + 3_600_000))).toBeLessThan(60_000);
    }
  });

  it("does not count an expired suspension as active", async () => {
    const { target, mod } = await suspendedUser();
    await setUserBan(target.id, { reason: "old", expiresAt: new Date(Date.now() - 1000) });
    const expires = await suspend(target, mod, "moderator", 3600);
    expect(Math.abs(expires.getTime() - (Date.now() + 3_600_000))).toBeLessThan(60_000);
  });

  it("keeps the permanent-ban refusal", async () => {
    const { target, mod } = await suspendedUser();
    await setUserBan(target.id, { reason: "permanent", expiresAt: null });
    await expect(suspend(target, mod, "moderator", WEEK * 4)).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "This account is permanently banned. Unban it before suspending.",
    });
  });

  it("checks inside the batch: a plan made before a longer suspension landed is refused", async () => {
    const { target, mod, staff } = await suspendedUser();
    await setUserBan(target.id, { reason: "old", expiresAt: new Date(Date.now() - 1000) });
    // The moderator's request was built while the old suspension had expired...
    const plan = userModerationStatements(db, {
      operation: "suspend",
      userId: target.id,
      actorId: mod.id,
      actorRole: "moderator",
      reason: "late",
      durationSeconds: 3600,
    });
    // ...then a longer suspension lands before it commits.
    await suspend(target, staff, "staff", WEEK);
    const before = await stateOf(target.id);

    const [, ...effects] = await db.batch([plan.snapshot, ...plan.statements, plan.result]);

    expect(effects.at(-1)).toEqual([]);
    expect(await stateOf(target.id)).toEqual(before);
  });

  it("two requests at once end on the longer suspension", async () => {
    const { target, mod } = await suspendedUser();
    await setUserBan(target.id, { reason: "old", expiresAt: new Date(Date.now() - 1000) });
    const other = await createTestUser();
    await setUserRole(other.id, "moderator");

    const results = await Promise.allSettled([
      suspend(target, mod, "moderator", 3600),
      suspend(target, other, "moderator", WEEK),
    ]);

    expect(results[1]).toMatchObject({ status: "fulfilled" });
    const [row] = await db.select().from(user).where(eq(user.id, target.id));
    expect(row.banExpires!.getTime()).toBeGreaterThan(Date.now() + (WEEK - 60) * 1000);
  });
});
