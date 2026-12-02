import { ORPCError } from "@orpc/server";
import { and, eq, sql } from "drizzle-orm";
import type { PgDatabase } from "@my-tuums/db/pg";
import { follow, followRequest, notification, user, userBlock } from "@my-tuums/db/pg/schema";
import { FOLLOWER_BADGE_TIERS } from "../badges.js";
import { stampTierBadge } from "./badge-stamping.js";
import { relationshipTransaction, withTransactionRetry, type PgTx } from "./transactions.js";

/**
 * The Postgres port of `../follow-lifecycle.ts`: follow, accept, unfollow and
 * the request writes. Every one of them locks the pair in ID order first, then
 * checks once, then writes in one transaction. The mutation statement's
 * `RETURNING` — never a pre-read — decides whether the notification and the
 * badge change happen, so a retry or a second click mints nothing.
 */

async function hasEdge(tx: PgTx, followerId: string, followingId: string): Promise<boolean> {
  const rows = await tx
    .select({ followerId: follow.followerId })
    .from(follow)
    .where(and(eq(follow.followerId, followerId), eq(follow.followingId, followingId)))
    .limit(1);
  return rows.length > 0;
}

async function hasRequest(tx: PgTx, requesterId: string, targetId: string): Promise<boolean> {
  const rows = await tx
    .select({ requesterId: followRequest.requesterId })
    .from(followRequest)
    .where(and(eq(followRequest.requesterId, requesterId), eq(followRequest.targetId, targetId)))
    .limit(1);
  return rows.length > 0;
}

async function hasBlock(tx: PgTx, a: string, b: string): Promise<boolean> {
  const rows = await tx
    .select({ blockerId: userBlock.blockerId })
    .from(userBlock)
    .where(
      sql`(${userBlock.blockerId} = ${a} and ${userBlock.blockedId} = ${b})
        or (${userBlock.blockerId} = ${b} and ${userBlock.blockedId} = ${a})`,
    )
    .limit(1);
  return rows.length > 0;
}

async function countFollowers(tx: PgTx, userId: string): Promise<number> {
  const [row] = await tx
    .select({ count: sql<number>`count(*)` })
    .from(follow)
    .where(eq(follow.followingId, userId));
  return row?.count ?? 0;
}

async function notify(
  tx: PgTx,
  recipientId: string,
  actorId: string,
  type: "follow" | "follow_request",
): Promise<void> {
  await tx.insert(notification).values({
    id: crypto.randomUUID(),
    recipientId,
    actorId,
    type,
  });
}

/** Follow a public account or request approval from a private account. */
export async function followUser(db: PgDatabase, requesterId: string, targetId: string) {
  if (requesterId === targetId) {
    throw new ORPCError("BAD_REQUEST", { message: "You can't follow yourself." });
  }

  return relationshipTransaction(db, requesterId, targetId, async (tx, users) => {
    const target = users.get(targetId);
    if (!target) throw new ORPCError("NOT_FOUND", { message: "No such user." });
    if (await hasBlock(tx, requesterId, targetId)) {
      throw new ORPCError("BAD_REQUEST", { message: "You can't follow this user." });
    }

    const edge = await hasEdge(tx, requesterId, targetId);
    const requested = await hasRequest(tx, requesterId, targetId);
    const isPrivate = target.isPrivate === true;

    if (!isPrivate) {
      const inserted = await tx
        .insert(follow)
        .values({ followerId: requesterId, followingId: targetId })
        .onConflictDoNothing()
        .returning({ followerId: follow.followerId });
      if (inserted.length > 0) {
        await notify(tx, targetId, requesterId, "follow");
        await stampTierBadge(tx, {
          userId: targetId,
          tiers: FOLLOWER_BADGE_TIERS,
          count: sql<number>`(select count(*) from ${follow} where ${follow.followingId} = ${targetId})`,
        });
      }
    } else if (!edge && !requested) {
      const inserted = await tx
        .insert(followRequest)
        .values({ requesterId, targetId })
        .onConflictDoNothing()
        .returning({ requesterId: followRequest.requesterId });
      if (inserted.length > 0) await notify(tx, targetId, requesterId, "follow_request");
    }

    // An approved edge makes any old request obsolete, including after a
    // private→public toggle or an idempotent follow of a private account.
    if (edge) {
      await tx
        .delete(followRequest)
        .where(
          and(eq(followRequest.requesterId, requesterId), eq(followRequest.targetId, targetId)),
        );
    }

    const viewerIsFollowing = !isPrivate || edge;
    return {
      userId: targetId,
      followerCount: await countFollowers(tx, targetId),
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
    const target = users.get(targetId);
    if (!target || (await hasBlock(tx, requesterId, targetId))) {
      throw new ORPCError("NOT_FOUND", { message: "No such follow request." });
    }

    const edge = await hasEdge(tx, requesterId, targetId);
    const requested = await hasRequest(tx, requesterId, targetId);
    if (!edge && !requested) {
      throw new ORPCError("NOT_FOUND", { message: "No such follow request." });
    }

    if (!edge) {
      const inserted = await tx
        .insert(follow)
        .values({ followerId: requesterId, followingId: targetId })
        .onConflictDoNothing()
        .returning({ followerId: follow.followerId });
      if (inserted.length > 0) {
        await notify(tx, targetId, requesterId, "follow");
        await stampTierBadge(tx, {
          userId: targetId,
          tiers: FOLLOWER_BADGE_TIERS,
          count: sql<number>`(select count(*) from ${follow} where ${follow.followingId} = ${targetId})`,
        });
      }
    }

    await tx
      .delete(followRequest)
      .where(and(eq(followRequest.requesterId, requesterId), eq(followRequest.targetId, targetId)));

    return countFollowers(tx, targetId);
  });
}

/** Unfollow: the edge and any pending request go together. */
export async function unfollowUser(db: PgDatabase, requesterId: string, targetId: string) {
  return relationshipTransaction(db, requesterId, targetId, async (tx, users) => {
    if (!users.has(targetId)) throw new ORPCError("NOT_FOUND", { message: "No such user." });

    await tx
      .delete(follow)
      .where(and(eq(follow.followerId, requesterId), eq(follow.followingId, targetId)));
    await tx
      .delete(followRequest)
      .where(and(eq(followRequest.requesterId, requesterId), eq(followRequest.targetId, targetId)));

    return {
      userId: targetId,
      followerCount: await countFollowers(tx, targetId),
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

/**
 * Switch an account to private or public under the same pair lock every
 * relationship write takes, so a follow cannot check `is_private` and then
 * write after the switch committed (design rule 1).
 *
 * The application's own privacy toggle goes through Better Auth's
 * `updateUser`, not this package; when auth is ported this must be the write
 * it calls.
 */
export async function setAccountPrivacy(
  db: PgDatabase,
  userId: string,
  isPrivate: boolean,
): Promise<{ userId: string; isPrivate: boolean }> {
  return withTransactionRetry(() =>
    db.transaction(async (tx) => {
      const locked = await tx.execute<{ id: string }>(
        sql`select id from "user" where id = ${userId} for no key update`,
      );
      if (locked.rows.length === 0) {
        throw new ORPCError("NOT_FOUND", { message: "No such user." });
      }
      await tx.update(user).set({ isPrivate }).where(eq(user.id, userId));
      return { userId, isPrivate };
    }),
  );
}
