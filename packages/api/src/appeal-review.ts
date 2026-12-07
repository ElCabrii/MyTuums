import { ORPCError } from "@orpc/server";
import { and, eq, sql } from "drizzle-orm";
import type { PgDatabase } from "@my-tuums/db";
import { appeal, moderationAction, post } from "@my-tuums/db/schema";
import { APPEALABLE_ACTIONS } from "./constants.js";
import type { EmailLocale } from "@my-tuums/auth";
import { canManageRole, roleAtLeast } from "./roles.js";
import type { ModerationActionDetails } from "@my-tuums/db/schema";
import { z } from "zod";
import { deliverModerationEmails, moderationEmailInsert } from "./moderation-email.js";
import {
  moderatePostTx,
  refuseIfAuthorDeleted,
  withdrawDeletedPostAppeals,
} from "./moderation-post.js";
import { moderationActionState } from "./moderation-state.js";
import { notificationInsert } from "./notification-writer.js";
import { lockUserState, withTransactionRetry, type PgTx } from "./transactions.js";
import { moderateUserTx } from "./moderation-user.js";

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

class AuthorDeletedDuringReview extends Error {
  constructor(readonly postId: string) {
    super("post deleted during review");
  }
}

/** Uphold or overturn one open appeal, applying the inverse under the same locks. */
export function reviewAppeal(
  context: ReviewContext,
  args: Omit<ReviewArgs, "emailLocale"> & { emailLocale?: ReviewArgs["emailLocale"] },
): ReturnType<typeof reviewAppealBody>;
export async function reviewAppeal(
  context: ReviewContext,
  args:
    ReviewArgs | (Omit<ReviewArgs, "emailLocale"> & { emailLocale?: ReviewArgs["emailLocale"] }),
) {
  // SAFETY: the context form of the call supplies everything ReviewArgs needs
  // except the optional emailLocale, which the body defaults.
  return reviewAppealBody(context, args as ReviewArgs);
}
async function reviewAppealBody(context: ReviewContext, args: ReviewArgs) {
  const db = context.db;

  // D1 reads the appeal once for its caller-facing checks, then refuses an
  // author-deleted post only for an overturn. A plain user must be refused
  // before that withdrawal can commit.
  const [pre] = await db
    .select({
      status: appeal.status,
      appellantId: appeal.appellantId,
      actionId: appeal.actionId,
      action: sql<string>`${moderationAction.action}`,
      actionActorId: moderationAction.actorId,
      targetType: moderationAction.targetType,
      targetId: moderationAction.targetId,
      details: moderationAction.details,
      current: moderationActionState.current,
      latest: moderationActionState.latest,
      subjectRole: sql<string | null>`case when ${moderationAction.targetType} = 'user'
        then (select role from "user" where id = ${moderationAction.targetId})
        else (select role from "user" where id =
          (select author_id from post where id = ${moderationAction.targetId})) end`,
      reviewerRole: sql<string | null>`(select role from "user" where id = ${args.actorId})`,
    })
    .from(appeal)
    .innerJoin(moderationAction, eq(moderationAction.id, appeal.actionId))
    .where(eq(appeal.id, args.appealId))
    .limit(1);
  if (!pre) throw new ORPCError("NOT_FOUND", { message: "This appeal doesn't exist." });
  if (pre.status !== "open") {
    throw new ORPCError("BAD_REQUEST", { message: "This appeal has already been resolved." });
  }
  if (pre.actionActorId === args.actorId) {
    throw new ORPCError("FORBIDDEN", { message: "You can't review your own action." });
  }
  if (pre.appellantId === args.actorId) {
    throw new ORPCError("FORBIDDEN", { message: "You can't review your own appeal." });
  }
  if (!roleAtLeast(pre.reviewerRole ?? "user", "moderator")) throw new ORPCError("FORBIDDEN");
  if (!canManageRole(pre.reviewerRole ?? "user", pre.subjectRole ?? "user")) {
    throw new ORPCError("FORBIDDEN");
  }
  if (args.outcome === "overturned" && pre.targetType === "post") {
    await refuseIfAuthorDeleted(db, pre.targetId);
  }
  if (!pre.latest) {
    throw new ORPCError("BAD_REQUEST", {
      message: "A newer moderation action has superseded this one.",
    });
  }
  if (!APPEALABLE_ACTIONS.some((code) => code === pre.action)) {
    throw new ORPCError("BAD_REQUEST", { message: "This action can't be overturned." });
  }
  if (args.outcome === "overturned" && !pre.current) {
    throw new ORPCError("BAD_REQUEST", {
      message: "There's nothing left to overturn — this action was already undone.",
    });
  }

  let result: {
    appealId: string;
    status: "upheld" | "overturned";
    inverseActionId: string | null;
    resolutionId: string;
  };
  try {
    result = await withTransactionRetry(() =>
      db.transaction(async (tx) => {
        const [before] = await tx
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
        if (!before) throw new ORPCError("NOT_FOUND", { message: "This appeal doesn't exist." });
        const subjectId =
          before.targetType === "user"
            ? before.targetId
            : (
                await tx
                  .select({ authorId: post.authorId })
                  .from(post)
                  .where(eq(post.id, before.targetId))
                  .limit(1)
              )[0]?.authorId;
        if (!subjectId) {
          throw new ORPCError("NOT_FOUND", { message: "This appeal doesn't exist." });
        }
        // Lock users first; a post target locks next, then the appeal.
        const locked = await lockUserState(tx, [args.actorId, before.appellantId, subjectId]);
        const actor = locked.byId.get(args.actorId);
        const subject = locked.byId.get(subjectId);
        if (!actor) {
          throw new ORPCError("INTERNAL_SERVER_ERROR", { message: "Internal server error." });
        }
        if (!roleAtLeast(actor.role ?? "user", "moderator")) throw new ORPCError("FORBIDDEN");

        let postRow: {
          id: string;
          authorId: string;
          removedAt: Date | null;
          deletedAt: Date | null;
        } | null = null;
        if (before.targetType === "post") {
          const [row] = await tx
            .select({
              id: post.id,
              authorId: post.authorId,
              removedAt: post.removedAt,
              deletedAt: post.deletedAt,
            })
            .from(post)
            .where(eq(post.id, before.targetId))
            .for("no key update");
          if (!row) throw new ORPCError("NOT_FOUND", { message: "This appeal doesn't exist." });
          if (row.deletedAt && args.outcome === "overturned") {
            throw new AuthorDeletedDuringReview(row.id);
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
          throw new ORPCError("BAD_REQUEST", {
            message: "This appeal has already been resolved.",
          });
        }
        const action = await actionRow(tx, lockedAppeal.actionId);
        if (!action) throw new ORPCError("NOT_FOUND", { message: "This appeal doesn't exist." });
        if (action.actorId === args.actorId) {
          throw new ORPCError("FORBIDDEN", { message: "You can't review your own action." });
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
          const targetUserId = action.targetType === "user" ? action.targetId : subjectId;
          const details = roleChangeDetails(action.details);
          if (action.action === "post_removed") {
            if (!postRow) throw new ORPCError("BAD_REQUEST");
            const inverse = await moderatePostTx(
              tx,
              {
                postId: action.targetId,
                actorId: args.actorId,
                actorRole: actor.role ?? "user",
                operation: "restore",
                note: args.note,
                closeAppeals: false,
                emailLocale: args.emailLocale,
              },
              locked.byId,
            );
            if (!inverse.changed) {
              throw new ORPCError("BAD_REQUEST", {
                message: "There's nothing left to overturn — this action was already undone.",
              });
            }
            inverseActionId = inverse.actionId;
          } else if (action.action === "user_suspended" || action.action === "user_banned") {
            const inverse = await moderateUserTx(
              tx,
              {
                userId: targetUserId,
                actorId: args.actorId,
                actorRole: actor.role ?? "user",
                operation: "unban",
                note: args.note,
                closeAppeals: false,
                emailLocale: args.emailLocale,
              },
              locked.byId,
            );
            inverseActionId = inverse.actionId;
          } else {
            if (!details || !canManageRole(actor.role ?? "user", details.oldRole)) {
              throw new ORPCError("FORBIDDEN");
            }
            const inverse = await moderateUserTx(
              tx,
              {
                userId: targetUserId,
                actorId: args.actorId,
                actorRole: actor.role ?? "user",
                operation: "restoreRole",
                grantedRole: details.newRole,
                oldRole: details.oldRole,
                note: args.note,
                closeAppeals: false,
                emailLocale: args.emailLocale,
              },
              locked.byId,
            );
            inverseActionId = inverse.actionId;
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
          fallbackLocale: args.emailLocale ?? "en",
          content: { kind: "appeal_resolved", outcome: args.outcome, note: args.note ?? null },
        });
        return { appealId: args.appealId, status: args.outcome, inverseActionId, resolutionId };
      }),
    );
  } catch (error) {
    if (error instanceof AuthorDeletedDuringReview) {
      await withdrawDeletedPostAppeals(db, error.postId);
      throw new ORPCError("BAD_REQUEST", {
        message: "This post was deleted by its author and can no longer be moderated.",
      });
    }
    throw error;
  }

  if (result.inverseActionId) await deliverModerationEmails(context, result.inverseActionId);
  await deliverModerationEmails(context, result.resolutionId);
  return { appealId: args.appealId, status: args.outcome };
}
