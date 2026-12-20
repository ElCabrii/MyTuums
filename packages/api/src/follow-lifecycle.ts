import { AppError } from "./errors.js";
import { and, eq, sql, type SQL } from "drizzle-orm";
import type { PgDatabase } from "@my-tuums/db";
import { follow, followRequest } from "@my-tuums/db/schema";
import { FOLLOWER_BADGE_TIERS } from "./badges.js";
import { badgeTierEffect } from "./badge-stamping.js";
import { relationshipTransaction, type PgTx } from "./transactions.js";

/**
 * The Postgres port of `../follow-lifecycle.ts`: follow, accept, unfollow and
 * the request writes. Every one of them locks the pair in ID order first, then
 * checks once, then writes in one transaction. The mutation statement's
 * `RETURNING` — never a pre-read — decides whether the notification and the
 * badge change happen, so a retry or a second click mints nothing.
 *
 * Two statements per write beyond the lock, not a chain of one-line queries:
 * the checks are one SELECT, and the notice, badge and count are one
 * data-modifying CTE statement. Follow costs six round trips including
 * BEGIN/COMMIT (docs/postgres-design.md: a transaction is one trip per
 * statement plus two).
 */

type RelationshipChecks = Record<"blocked" | "edge" | "requested", boolean>;

/** Block, edge and pending request in one trip, after the pair lock. */
async function relationshipChecks(
  tx: PgTx,
  requesterId: string,
  targetId: string,
): Promise<RelationshipChecks> {
  const result = await tx.execute<RelationshipChecks>(sql`
    select
      exists (
        select 1 from user_block
        where (blocker_id = ${requesterId} and blocked_id = ${targetId})
           or (blocker_id = ${targetId} and blocked_id = ${requesterId})
      ) as blocked,
      exists (
        select 1 from follow
        where follower_id = ${requesterId} and following_id = ${targetId}
      ) as edge,
      exists (
        select 1 from follow_request
        where requester_id = ${requesterId} and target_id = ${targetId}
      ) as requested`);
  return result.rows[0];
}

/**
 * D1's insert failed its follower foreign key when the actor's account was
 * already deleted; the client saw a 500 either way. Keep the outcome and drop
 * the driver's SQL, values and SQLSTATE.
 */
function deletedActor(): AppError<"INTERNAL_SERVER_ERROR", undefined> {
  return new AppError("INTERNAL_SERVER_ERROR", { message: "Internal server error." });
}

/** The target's follower count, as one expression the effects statement returns. */
function followerCount(targetId: string): SQL<number> {
  return sql<number>`(select count(*) from ${follow} where ${follow.followingId} = ${targetId})`;
}

function noticeInsert(
  recipientId: string,
  actorId: string,
  type: "follow" | "follow_request",
): SQL {
  return sql`notice as (
    insert into notification (id, recipient_id, actor_id, type, created_at)
    values (${crypto.randomUUID()}, ${recipientId}, ${actorId}, ${type}, clock_timestamp()))`;
}

function clearRequest(requesterId: string, targetId: string): SQL {
  return sql`clear as (
    delete from follow_request
    where ${followRequest.requesterId} = ${requesterId}
      and ${followRequest.targetId} = ${targetId})`;
}

/** Run the optional effects and the count in one statement (or just the count). */
async function finish(tx: PgTx, effects: SQL[], targetId: string): Promise<number> {
  if (effects.length === 0) {
    const result = await tx.execute<{ follower_count: number }>(
      sql`select ${followerCount(targetId)} as follower_count`,
    );
    return result.rows[0]?.follower_count ?? 0;
  }
  const result = await tx.execute<{ follower_count: number }>(sql`
    with ${sql.join(effects, sql`, `)}
    select ${followerCount(targetId)} as follower_count`);
  return result.rows[0]?.follower_count ?? 0;
}

/** Follow a public account or request approval from a private account. */
export async function followUser(db: PgDatabase, requesterId: string, targetId: string) {
  if (requesterId === targetId) {
    throw new AppError("BAD_REQUEST", { message: "You can't follow yourself." });
  }

  return relationshipTransaction(db, requesterId, targetId, async (tx, users) => {
    const target = users.get(targetId);
    // A deactivated account (deletion pending) looks like a missing one.
    if (!target || target.deactivated)
      throw new AppError("NOT_FOUND", { message: "No such user." });
    if (!users.has(requesterId)) throw deletedActor();

    const { blocked, edge, requested } = await relationshipChecks(tx, requesterId, targetId);
    if (blocked) {
      throw new AppError("BAD_REQUEST", { message: "You can't follow this user." });
    }

    const isPrivate = target.isPrivate === true;
    const effects: SQL[] = [];

    if (!isPrivate) {
      const inserted = await tx
        .insert(follow)
        .values({ followerId: requesterId, followingId: targetId })
        .onConflictDoNothing()
        .returning({ followerId: follow.followerId });
      if (inserted.length > 0) {
        effects.push(noticeInsert(targetId, requesterId, "follow"));
        effects.push(
          badgeTierEffect({
            userId: targetId,
            tiers: FOLLOWER_BADGE_TIERS,
            count: followerCount(targetId),
          }),
        );
      }
    } else if (!edge && !requested) {
      const inserted = await tx
        .insert(followRequest)
        .values({ requesterId, targetId })
        .onConflictDoNothing()
        .returning({ requesterId: followRequest.requesterId });
      if (inserted.length > 0) effects.push(noticeInsert(targetId, requesterId, "follow_request"));
    }

    // Following makes any old request obsolete, including after a
    // private→public toggle or an idempotent follow of a private account.
    if (!isPrivate || edge) effects.push(clearRequest(requesterId, targetId));

    const recipientCount = await finish(tx, effects, targetId);
    const viewerIsFollowing = !isPrivate || edge;
    return {
      userId: targetId,
      followerCount: recipientCount,
      viewerIsFollowing,
      requested: !viewerIsFollowing,
    };
  });
}

/** Approval, its notification, badge and request consumption commit together. */
export async function acceptFollowRequest(
  db: PgDatabase,
  requesterId: string,
  targetId: string,
): Promise<number> {
  return relationshipTransaction(db, requesterId, targetId, async (tx, users) => {
    // D1 answers NOT_FOUND when either account is gone: the request row
    // cascades with its requester, and the target is the acceptor.
    if (!users.has(targetId) || !users.has(requesterId)) {
      throw new AppError("NOT_FOUND", { message: "No such follow request." });
    }

    const { blocked, edge, requested } = await relationshipChecks(tx, requesterId, targetId);
    if (blocked || (!edge && !requested)) {
      throw new AppError("NOT_FOUND", { message: "No such follow request." });
    }

    const effects: SQL[] = [];
    if (!edge) {
      const inserted = await tx
        .insert(follow)
        .values({ followerId: requesterId, followingId: targetId })
        .onConflictDoNothing()
        .returning({ followerId: follow.followerId });
      if (inserted.length > 0) {
        effects.push(noticeInsert(targetId, requesterId, "follow"));
        effects.push(
          badgeTierEffect({
            userId: targetId,
            tiers: FOLLOWER_BADGE_TIERS,
            count: followerCount(targetId),
          }),
        );
      }
    }
    effects.push(clearRequest(requesterId, targetId));

    return finish(tx, effects, targetId);
  });
}

/** Unfollow: the edge and any pending request go together, and the count is four trips. */
export async function unfollowUser(db: PgDatabase, requesterId: string, targetId: string) {
  return relationshipTransaction(db, requesterId, targetId, async (tx, users) => {
    if (!users.has(targetId)) throw new AppError("NOT_FOUND", { message: "No such user." });

    const result = await tx.execute<{ follower_count: number }>(sql`
      with edge as (
        delete from ${follow}
        where ${follow.followerId} = ${requesterId} and ${follow.followingId} = ${targetId}
        returning 1
      ),
      clear as (
        delete from ${followRequest}
        where ${followRequest.requesterId} = ${requesterId}
          and ${followRequest.targetId} = ${targetId}
      )
      select ${followerCount(targetId)} - (select count(*) from edge) as follower_count`);

    return {
      userId: targetId,
      followerCount: result.rows[0]?.follower_count ?? 0,
      viewerIsFollowing: false,
      requested: false as const,
    };
  });
}

/** Reject a pending request; idempotent, no edge and no notice. */
export async function rejectFollowRequest(
  db: PgDatabase,
  targetId: string,
  requesterId: string,
): Promise<{ userId: string; rejected: true }> {
  await relationshipTransaction(db, requesterId, targetId, async (tx) => {
    await tx
      .delete(followRequest)
      .where(and(eq(followRequest.requesterId, requesterId), eq(followRequest.targetId, targetId)));
  });
  return { userId: requesterId, rejected: true };
}

/** Withdraw the caller's own outgoing request; idempotent. */
export async function cancelFollowRequest(
  db: PgDatabase,
  requesterId: string,
  targetId: string,
): Promise<{ userId: string; cancelled: true }> {
  await relationshipTransaction(db, requesterId, targetId, async (tx) => {
    await tx
      .delete(followRequest)
      .where(and(eq(followRequest.requesterId, requesterId), eq(followRequest.targetId, targetId)));
  });
  return { userId: targetId, cancelled: true };
}
