import { ORPCError } from "@orpc/server";
import { desc, eq, sql } from "drizzle-orm";
import type { PgDatabase } from "@my-tuums/db";
import { appeal, moderationAction, post } from "@my-tuums/db/schema";
import type { AppealTokenSigner } from "./appeal-token.js";
import { APPEALABLE_ACTIONS } from "./constants.js";
import { moderationActionState } from "./moderation-state.js";
import { RATE_LIMITS } from "./rate-limit.js";
import { rateLimitCapability } from "./procedures.js";
import { lockUserState, withTransactionRetry } from "./transactions.js";

export interface AppealRequest {
  token?: string;
  postId?: string;
  reason: string;
}

export interface OpenAppealArgs extends AppealRequest {
  sessionUserId?: string;
  appealToken: AppealTokenSigner;
  /** Charge the capability's budget at the point its key exists, as D1 does. */
  charge?: (key: string) => Promise<void>;
}

interface AppealTarget {
  actionId: string;
  appellantId: string;
  nonce: string;
}

async function fromEmailToken(args: OpenAppealArgs, token: string): Promise<AppealTarget> {
  const payload = await args.appealToken.verify(token);
  if (!payload) {
    throw new ORPCError("BAD_REQUEST", {
      message: "This appeal link is invalid or has expired.",
    });
  }
  await args.charge?.(`appeal:${payload.nonce}`);
  return { actionId: payload.actionId, appellantId: payload.userId, nonce: payload.nonce };
}

async function fromRemovedPostStub(
  db: PgDatabase,
  args: OpenAppealArgs,
  postId: string,
): Promise<AppealTarget> {
  if (!args.sessionUserId) throw new ORPCError("UNAUTHORIZED");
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
  if (!removal)
    throw new ORPCError("NOT_FOUND", { message: "This post has no removal to appeal." });

  await args.charge?.(`appeal:${removal.id}`);

  const [target] = await db
    .select({ authorId: post.authorId })
    .from(post)
    .where(eq(post.id, postId))
    .limit(1);
  if (!target) throw new ORPCError("NOT_FOUND", { message: "This post doesn't exist." });
  if (target.authorId !== args.sessionUserId) {
    throw new ORPCError("FORBIDDEN", { message: "You can only appeal your own posts." });
  }
  return {
    actionId: removal.id,
    appellantId: args.sessionUserId,
    nonce: crypto.randomUUID(),
  };
}

function refusalExpression(target: AppealTarget) {
  return sql<string | null>`case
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

/** Open one appeal from either capability, with D1's exact refusals. */
/** The D1 call shape: the whole request context instead of a bare handle. */
interface AppealContext {
  db: PgDatabase;
  session: { user?: { id: string } } | null;
  appealToken: AppealTokenSigner;
  rateLimiter: Parameters<typeof rateLimitCapability>[0]["rateLimiter"];
}

/**
 * Accept both call shapes: D1's `(context, input)` and the router's
 * `(db, args)`. A context supplies its session, signer and rate limiter.
 */
export function openAppeal(
  source: AppealContext,
  args: Omit<OpenAppealArgs, "appealToken" | "charge" | "sessionUserId">,
): ReturnType<typeof openAppealBody>;
export function openAppeal(
  source: PgDatabase,
  args: OpenAppealArgs,
): ReturnType<typeof openAppealBody>;
export async function openAppeal(
  source: PgDatabase | AppealContext,
  args: OpenAppealArgs | Omit<OpenAppealArgs, "appealToken" | "charge" | "sessionUserId">,
) {
  if ("db" in source) {
    // SAFETY: the cast only adapts the Postgres item union to the cache's page shape; values pass through unchanged.
    return openAppealBody(source.db, {
      ...args,
      // SAFETY: the cast only adapts the Postgres item union to the cache's page shape; values pass through unchanged.
      sessionUserId: source.session?.user?.id ?? (args as OpenAppealArgs).sessionUserId,
      appealToken: source.appealToken,
      charge: (key) => rateLimitCapability(source, RATE_LIMITS.report, key),
    } as OpenAppealArgs);
  }
  // SAFETY: the cast only adapts the Postgres item union to the cache's page shape; values pass through unchanged.
  return openAppealBody(source, args as OpenAppealArgs);
}

async function openAppealBody(db: PgDatabase, args: OpenAppealArgs) {
  if ((args.token ? 1 : 0) + (args.postId ? 1 : 0) !== 1) {
    throw new ORPCError("BAD_REQUEST", {
      message: "Provide either an appeal link or the removed post.",
    });
  }
  const target = args.token
    ? await fromEmailToken(args, args.token)
    : await fromRemovedPostStub(db, args, args.postId!);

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
        throw new ORPCError("BAD_REQUEST", {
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
        throw new ORPCError("BAD_REQUEST", {
          message: "This appeal link is no longer valid.",
        });
      }
      if (actionTarget.targetType === "post") {
        const postLock = await tx.execute<{ id: string }>(sql`
          select id from post where id = ${actionTarget.targetId}
          for no key update`);
        if (!postLock.rows[0]) {
          throw new ORPCError("BAD_REQUEST", {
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
      throw new ORPCError("BAD_REQUEST", {
        message: explained?.refusal ?? "This appeal link is no longer valid.",
      });
    }),
  );
}
