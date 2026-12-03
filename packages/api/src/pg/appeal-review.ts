import { ORPCError } from "@orpc/server";
import { and, eq, sql } from "drizzle-orm";
import type { PgDatabase } from "@my-tuums/db/pg";
import { appeal, moderationAction, post, session, user } from "@my-tuums/db/pg/schema";
import { APPEALABLE_ACTIONS } from "../constants.js";
import type { EmailLocale } from "@my-tuums/auth";
import { canManageRole, roleAtLeast } from "../roles.js";
import type { ModerationActionDetails } from "@my-tuums/db/pg/schema";
import { z } from "zod";
import { deliverModerationEmails, moderationEmailInsert } from "./moderation-email.js";
import { refuseIfAuthorDeleted } from "./moderation-post.js";
import { moderationActionState } from "./moderation-state.js";
import { notificationInsert } from "./notification-writer.js";
import { lockUserState, withTransactionRetry, type PgTx } from "./transactions.js";

type ReviewArgs = {
  appealId: string;
  outcome: "upheld" | "overturned";
  note?: string;
  actorId: string;
  actorRole: string;
  emailLocale: EmailLocale;
};

type ReviewContext = {
  db: PgDatabase;
  emailSender: Parameters<typeof deliverModerationEmails>[0]["emailSender"];
  webOrigin: string;
  appealToken: Parameters<typeof deliverModerationEmails>[0]["appealToken"];
  requestId: string;
};

const now = sql`date_trunc('milliseconds', clock_timestamp())`;

const roleChange = z.object({ oldRole: z.string().min(1), newRole: z.string().min(1) });

function roleChangeDetails(value: ModerationActionDetails) {
  const parsed = roleChange.safeParse(value);
  return parsed.success ? parsed.data : null;
}

async function actionRow(tx: PgTx, actionId: string) {
  const [row] = await tx
    .select({
      id: moderationAction.id,
      action: moderationAction.action,
      actorId: moderationAction.actorId,
      targetType: moderationAction.targetType,
      targetId: moderationAction.targetId,
      details: moderationAction.details,
      current: moderationActionState.current,
      latest: moderationActionState.latest,
    })
    .from(moderationAction)
    .where(eq(moderationAction.id, actionId))
    .limit(1);
  return row;
}

/** Uphold or overturn one open appeal, applying the inverse under the same locks. */
export async function reviewAppeal(context: ReviewContext, args: ReviewArgs) {
  const db = context.db;

  // D1 refuses (after committing the withdrawal) before taking the review locks.
  const [peek] = await db
    .select({
      appealStatus: appeal.status,
      actionId: appeal.actionId,
      targetType: moderationAction.targetType,
      targetId: moderationAction.targetId,
    })
    .from(appeal)
    .innerJoin(moderationAction, eq(moderationAction.id, appeal.actionId))
    .where(eq(appeal.id, args.appealId))
    .limit(1);
  if (!peek) throw new ORPCError("NOT_FOUND", { message: "This appeal doesn't exist." });
  if (args.outcome === "overturned" && peek.targetType === "post") {
    await refuseIfAuthorDeleted(db, peek.targetId);
  }

  const result = await withTransactionRetry(() =>
    db.transaction(async (tx) => {
      // Lock users first: reviewer, appellant, and the action's subject.
      const [pre] = await tx
        .select({
          appellantId: appeal.appellantId,
          actionId: appeal.actionId,
          targetType: moderationAction.targetType,
          targetId: moderationAction.targetId,
        })
        .from(appeal)
        .innerJoin(moderationAction, eq(moderationAction.id, appeal.actionId))
        .where(eq(appeal.id, args.appealId))
        .limit(1);
      if (!pre) throw new ORPCError("NOT_FOUND", { message: "This appeal doesn't exist." });
      const subjectId =
        pre.targetType === "user"
          ? pre.targetId
          : (
              await tx
                .select({ authorId: post.authorId })
                .from(post)
                .where(eq(post.id, pre.targetId))
                .limit(1)
            )[0]?.authorId;
      if (!subjectId) {
        throw new ORPCError("NOT_FOUND", { message: "This appeal doesn't exist." });
      }
      const locked = await lockUserState(tx, [args.actorId, pre.appellantId, subjectId]);
      const actor = locked.byId.get(args.actorId);
      const subject = locked.byId.get(subjectId);
      if (!actor) {
        throw new ORPCError("INTERNAL_SERVER_ERROR", { message: "Internal server error." });
      }
      if (!roleAtLeast(actor.role ?? "user", "moderator")) throw new ORPCError("FORBIDDEN");

      // A post target locks next, then the appeal; no user lock follows.
      let postRow: {
        id: string;
        authorId: string;
        removedAt: Date | null;
        deletedAt: Date | null;
      } | null = null;
      if (pre.targetType === "post") {
        const [row] = await tx
          .select({
            id: post.id,
            authorId: post.authorId,
            removedAt: post.removedAt,
            deletedAt: post.deletedAt,
          })
          .from(post)
          .where(eq(post.id, pre.targetId))
          .for("no key update");
        if (!row) throw new ORPCError("NOT_FOUND", { message: "This appeal doesn't exist." });
        if (row.deletedAt) {
          throw new ORPCError("BAD_REQUEST", { message: "This post was deleted." });
        }
        postRow = row;
      }

      const [lockedAppeal] = await tx
        .select({
          status: appeal.status,
          appellantId: appeal.appellantId,
          actionId: appeal.actionId,
        })
        .from(appeal)
        .where(eq(appeal.id, args.appealId))
        .for("no key update");
      if (!lockedAppeal) {
        throw new ORPCError("NOT_FOUND", { message: "This appeal doesn't exist." });
      }
      if (lockedAppeal.status !== "open") {
        throw new ORPCError("BAD_REQUEST", { message: "This appeal has already been resolved." });
      }
      const action = await actionRow(tx, lockedAppeal.actionId);
      if (!action) throw new ORPCError("NOT_FOUND", { message: "This appeal doesn't exist." });
      if (action.actorId === args.actorId) {
        throw new ORPCError("FORBIDDEN", { message: "You can't review your own action." });
      }
      if (action.actorId === null) {
        throw new ORPCError("FORBIDDEN");
      }
      if (lockedAppeal.appellantId === args.actorId) {
        throw new ORPCError("FORBIDDEN", { message: "You can't review your own appeal." });
      }
      if (!canManageRole(actor.role ?? "user", subject?.role ?? "user")) {
        throw new ORPCError("FORBIDDEN");
      }
      if (!action.latest) {
        throw new ORPCError("BAD_REQUEST", {
          message: "A newer moderation action has superseded this one.",
        });
      }
      if (!APPEALABLE_ACTIONS.some((code) => code === action.action)) {
        throw new ORPCError("BAD_REQUEST", { message: "This action can't be overturned." });
      }
      if (args.outcome === "overturned" && !action.current) {
        throw new ORPCError("BAD_REQUEST", {
          message: "There's nothing left to overturn — this action was already undone.",
        });
      }

      const resolutionId = crypto.randomUUID();
      let inverseActionId: string | null = null;

      if (args.outcome === "overturned") {
        inverseActionId = crypto.randomUUID();
        const targetUserId = action.targetType === "user" ? action.targetId : subjectId;
        const details = roleChangeDetails(action.details);
        if (action.action === "post_removed") {
          if (!postRow) throw new ORPCError("BAD_REQUEST");
          if (!postRow.removedAt) {
            throw new ORPCError("BAD_REQUEST", {
              message: "There's nothing left to overturn — this action was already undone.",
            });
          }
          await tx.insert(moderationAction).values({
            id: inverseActionId,
            action: "post_restored",
            actorId: args.actorId,
            targetType: "post",
            targetId: action.targetId,
            note: args.note ?? null,
            details: {},
            createdAt: now,
          });
          await tx
            .update(post)
            .set({ removedAt: null, removedBy: null, removedReason: null })
            .where(eq(post.id, action.targetId));
          await notificationInsert(tx, {
            recipientId: postRow.authorId,
            actorId: null,
            type: "moderation",
            actionId: inverseActionId,
          });
          await moderationEmailInsert(tx, {
            sourceId: inverseActionId,
            recipientIds: [postRow.authorId],
            fallbackLocale: args.emailLocale,
            content: { kind: "post_restored" },
          });
        } else if (action.action === "user_suspended" || action.action === "user_banned") {
          const code = subject?.banExpires === null ? "user_unbanned" : "user_unsuspended";
          await tx.insert(moderationAction).values({
            id: inverseActionId,
            action: code,
            actorId: args.actorId,
            targetType: "user",
            targetId: targetUserId,
            note: args.note ?? null,
            details: {},
            createdAt: now,
          });
          await tx
            .update(user)
            .set({ banned: false, banReason: null, banExpires: null })
            .where(eq(user.id, targetUserId));
          await tx.delete(session).where(eq(session.userId, targetUserId));
          await notificationInsert(tx, {
            recipientId: targetUserId,
            actorId: null,
            type: "moderation",
            actionId: inverseActionId,
          });
          await moderationEmailInsert(tx, {
            sourceId: inverseActionId,
            recipientIds: [targetUserId],
            fallbackLocale: args.emailLocale,
            content: { kind: code },
          });
        } else {
          if (!details || !canManageRole(actor.role ?? "user", details.oldRole)) {
            throw new ORPCError("FORBIDDEN");
          }
          if ((subject?.role ?? "user") !== details.newRole) {
            throw new ORPCError("BAD_REQUEST", {
              message: "There's nothing left to overturn — this action was already undone.",
            });
          }
          await tx.insert(moderationAction).values({
            id: inverseActionId,
            action: "role_changed",
            actorId: args.actorId,
            targetType: "user",
            targetId: targetUserId,
            note: args.note ?? null,
            details: { oldRole: details.newRole, newRole: details.oldRole },
            createdAt: now,
          });
          await tx.update(user).set({ role: details.oldRole }).where(eq(user.id, targetUserId));
          await notificationInsert(tx, {
            recipientId: targetUserId,
            actorId: null,
            type: "moderation",
            actionId: inverseActionId,
          });
          await moderationEmailInsert(tx, {
            sourceId: inverseActionId,
            recipientIds: [targetUserId],
            fallbackLocale: args.emailLocale,
            content: { kind: "role_changed", role: details.oldRole, reason: null },
          });
        }
      }

      await tx.insert(moderationAction).values({
        id: resolutionId,
        action: "appeal_resolved",
        actorId: args.actorId,
        targetType: action.targetType,
        targetId: action.targetId,
        note: args.note ?? null,
        details: { outcome: args.outcome },
        createdAt: now,
      });
      const resolved = await tx
        .update(appeal)
        .set({
          status: args.outcome,
          reviewedBy: args.actorId,
          reviewNote: args.note ?? null,
          reviewedAt: sql`(select created_at from moderation_action where id = ${resolutionId})`,
        })
        .where(and(eq(appeal.id, args.appealId), eq(appeal.status, "open")))
        .returning({ id: appeal.id });
      if (!resolved[0]) {
        throw new ORPCError("BAD_REQUEST", {
          message: "This appeal has already been resolved.",
        });
      }
      await notificationInsert(tx, {
        recipientId: lockedAppeal.appellantId,
        actorId: null,
        type: "moderation",
        actionId: resolutionId,
      });
      await moderationEmailInsert(tx, {
        sourceId: resolutionId,
        recipientIds: [lockedAppeal.appellantId],
        fallbackLocale: args.emailLocale,
        content: { kind: "appeal_resolved", outcome: args.outcome, note: args.note ?? null },
      });
      return { appealId: args.appealId, status: args.outcome, inverseActionId, resolutionId };
    }),
  );

  if (result.inverseActionId) await deliverModerationEmails(context, result.inverseActionId);
  await deliverModerationEmails(context, result.resolutionId);
  return { appealId: args.appealId, status: args.outcome };
}
