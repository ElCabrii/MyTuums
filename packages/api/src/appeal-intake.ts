import { AppError } from "./errors.js";
import { desc, eq, sql } from "drizzle-orm";
import type { PgDatabase } from "@my-tuums/db";
import { appeal, moderationAction, post, user } from "@my-tuums/db/schema";
import type { AppealTokenSigner } from "./appeal-token.js";
import { APPEALABLE_ACTIONS } from "./constants.js";
import { moderationActionState } from "./moderation-state.js";
import { lockUserState, withTransactionRetry } from "./transactions.js";

export interface AppealRequest {
  token?: string;
  postId?: string;
  reason: string;
}

export interface OpenAppealArgs extends AppealRequest {
  sessionUserId?: string;
  appealToken: AppealTokenSigner;
  /** Charge the capability's budget at the point its key exists. */
  charge?: (key: string) => Promise<void>;
}

/** Everything but the reason: what decides whether an appeal may be opened. */
export type CheckAppealArgs = Omit<OpenAppealArgs, "reason">;

interface AppealTarget {
  actionId: string;
  appellantId: string;
  nonce: string;
}

async function fromEmailToken(args: CheckAppealArgs, token: string): Promise<AppealTarget> {
  const payload = await args.appealToken.verify(token);
  if (!payload) {
    throw new AppError("BAD_REQUEST", {
      message: "This appeal link is invalid or has expired.",
    });
  }
  await args.charge?.(`appeal:${payload.nonce}`);
  return { actionId: payload.actionId, appellantId: payload.userId, nonce: payload.nonce };
}

async function fromRemovedPostStub(
  db: PgDatabase,
  args: CheckAppealArgs,
  postId: string,
): Promise<AppealTarget> {
  if (!args.sessionUserId) throw new AppError("UNAUTHORIZED");
  const [removal] = await db
    .select({ id: moderationAction.id })
    .from(moderationAction)
    .where(
      sql`${moderationAction.targetType} = 'post'
        and ${moderationAction.action} = 'post_removed'
        and ${moderationAction.targetId} = ${postId}`,
    )
    .orderBy(desc(moderationAction.createdAt), desc(moderationAction.id))
    .limit(1);
  if (!removal) throw new AppError("NOT_FOUND", { message: "This post has no removal to appeal." });

  const [target] = await db
    .select({ authorId: post.authorId })
    .from(post)
    .where(eq(post.id, postId))
    .limit(1);
  if (!target) throw new AppError("NOT_FOUND", { message: "This post doesn't exist." });
  if (target.authorId !== args.sessionUserId) {
    throw new AppError("FORBIDDEN", { message: "You can only appeal your own posts." });
  }
  // Charged only once the caller is the author, so a stranger who knows a
  // removed post's id cannot spend the author's budget.
  await args.charge?.(`appeal:${removal.id}`);
  return {
    actionId: removal.id,
    appellantId: args.sessionUserId,
    nonce: crypto.randomUUID(),
  };
}

/** The action and the account an appeal names, from whichever proof was given. */
async function appealTarget(db: PgDatabase, args: CheckAppealArgs): Promise<AppealTarget> {
  if ((args.token ? 1 : 0) + (args.postId ? 1 : 0) !== 1) {
    throw new AppError("BAD_REQUEST", {
      message: "Provide either an appeal link or the removed post.",
    });
  }
  return args.token
    ? fromEmailToken(args, args.token)
    : fromRemovedPostStub(db, args, args.postId!);
}

function refusalExpression(target: AppealTarget) {
  return sql<string | null>`case
    when not exists (select 1 from ${user} where ${user.id} = ${target.appellantId})
      then 'This appeal link is no longer valid.'
    when ${moderationAction.action} not in (${sql.join(
      APPEALABLE_ACTIONS.map((action) => sql`${action}`),
      sql`, `,
    )}) then 'This action can''t be appealed.'
    when ${moderationActionState.recipientId} is distinct from ${target.appellantId}
      then 'This appeal link is no longer valid.'
    when not (${moderationActionState.current})
      then 'There''s nothing to appeal anymore — this action was already undone.'
    when not (${moderationActionState.latest})
      then 'A newer moderation action has superseded this one.'
    when exists (select 1 from ${appeal} where ${appeal.tokenNonce} = ${target.nonce})
      then 'This appeal link has already been used.'
    when exists (select 1 from ${appeal}
      where ${appeal.actionId} = ${target.actionId} and ${appeal.status} = 'open')
      then 'There''s already an open appeal for this action.'
    when exists (select 1 from ${appeal} where ${appeal.actionId} = ${target.actionId})
      then 'This action has already been appealed, and the review is final.'
    else null end`;
}

/**
 * What {@link openAppeal} would answer now, so the page can say so before
 * anyone writes a reason. It takes no lock and writes nothing: opening the
 * appeal decides again.
 */
export async function checkAppeal(db: PgDatabase, args: CheckAppealArgs) {
  const target = await appealTarget(db, args);
  const [action] = await db
    .select({ refusal: refusalExpression(target) })
    .from(moderationAction)
    .where(eq(moderationAction.id, target.actionId))
    .limit(1);
  if (!action || action.refusal) {
    throw new AppError("BAD_REQUEST", {
      message: action?.refusal ?? "This appeal link is no longer valid.",
    });
  }
  return { appealable: true as const };
}

/** Open one appeal from either capability: an emailed link or the author's removed post. */
export async function openAppeal(db: PgDatabase, args: OpenAppealArgs) {
  const target = await appealTarget(db, args);

  return withTransactionRetry(() =>
    db.transaction(async (tx) => {
      // Target first: the action names a user or a post, and the state that
      // decides contestability lives on that row. Locking it here serializes
      // intake against the lift/role change/author delete it races.
      const [actionTarget] = await tx
        .select({
          targetType: moderationAction.targetType,
          targetId: moderationAction.targetId,
        })
        .from(moderationAction)
        .where(eq(moderationAction.id, target.actionId))
        .limit(1);
      if (!actionTarget) {
        throw new AppError("BAD_REQUEST", {
          message: "This appeal link is no longer valid.",
        });
      }
      const locked = await lockUserState(
        tx,
        actionTarget.targetType === "user"
          ? [target.appellantId, actionTarget.targetId]
          : [target.appellantId],
      );
      if (!locked.byId.has(target.appellantId)) {
        throw new AppError("BAD_REQUEST", {
          message: "This appeal link is no longer valid.",
        });
      }
      if (actionTarget.targetType === "post") {
        const postLock = await tx.execute<{ id: string }>(sql`
          select id from post where id = ${actionTarget.targetId}
          for no key update`);
        if (!postLock.rows[0]) {
          throw new AppError("BAD_REQUEST", {
            message: "This appeal link is no longer valid.",
          });
        }
      }
      const id = crypto.randomUUID();
      const refusal = refusalExpression({ ...target, actionId: target.actionId });
      const [inserted] = await tx
        .insert(appeal)
        .select(
          sql`select ${id}, ${target.actionId}, ${target.appellantId},
          ${target.nonce}, ${args.reason}, 'open', null, null,
          date_trunc('milliseconds', clock_timestamp()), null
          from ${moderationAction}
          where ${moderationAction.id} = ${target.actionId} and (${refusal}) is null`,
        )
        .onConflictDoNothing()
        .returning({ id: appeal.id });
      if (inserted) return { appealId: inserted.id, status: "open" as const };
      const [explained] = await tx
        .select({ refusal })
        .from(moderationAction)
        .where(eq(moderationAction.id, target.actionId))
        .limit(1);
      throw new AppError("BAD_REQUEST", {
        message: explained?.refusal ?? "This appeal link is no longer valid.",
      });
    }),
  );
}
