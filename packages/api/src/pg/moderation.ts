import { ORPCError } from "@orpc/server";
import { desc, eq, sql } from "drizzle-orm";
import type { PgDatabase } from "@my-tuums/db/pg";
import { follow, followRequest, user, userBlock } from "@my-tuums/db/pg/schema";
import { relationshipTransaction } from "./transactions.js";
import { publicUserColumns } from "./users.js";

/** The Postgres port of `block`, `unblock` and `listBlocked` in `../moderation.ts`. */

/** Blocks a user: severs both relationship directions and both block writers serialize. */
export async function blockUser(db: PgDatabase, blockerId: string, blockedId: string) {
  if (blockerId === blockedId) {
    throw new ORPCError("BAD_REQUEST", { message: "You can't block yourself." });
  }

  return relationshipTransaction(db, blockerId, blockedId, async (tx, users) => {
    if (!users.has(blockedId)) {
      throw new ORPCError("NOT_FOUND", { message: "This account doesn't exist." });
    }
    // D1's insert failed its blocker foreign key when the actor's account was
    // already deleted; keep the outcome and drop the driver's SQL.
    if (!users.has(blockerId)) {
      throw new ORPCError("INTERNAL_SERVER_ERROR", { message: "Internal server error." });
    }

    await tx.delete(follow).where(
      sql`(${follow.followerId} = ${blockerId} and ${follow.followingId} = ${blockedId})
        or (${follow.followerId} = ${blockedId} and ${follow.followingId} = ${blockerId})`,
    );
    await tx.delete(followRequest).where(
      sql`(${followRequest.requesterId} = ${blockerId} and ${followRequest.targetId} = ${blockedId})
        or (${followRequest.requesterId} = ${blockedId} and ${followRequest.targetId} = ${blockerId})`,
    );
    await tx.insert(userBlock).values({ blockerId, blockedId }).onConflictDoNothing();

    return { userId: blockedId, blocked: true as const };
  });
}

/** Unblocks a user; silent and idempotent. */
export async function unblockUser(db: PgDatabase, blockerId: string, blockedId: string) {
  return relationshipTransaction(db, blockerId, blockedId, async (tx, users) => {
    if (!users.has(blockedId)) {
      throw new ORPCError("NOT_FOUND", { message: "This account doesn't exist." });
    }

    await tx
      .delete(userBlock)
      .where(sql`${userBlock.blockerId} = ${blockerId} and ${userBlock.blockedId} = ${blockedId}`);

    return { userId: blockedId, blocked: false as const };
  });
}

/** The viewer's blocked accounts, newest block first — read-only, no lock. */
export async function listBlockedUsers(db: Pick<PgDatabase, "select">, viewerId: string) {
  const items = await db
    .select({ ...publicUserColumns, blockedAt: userBlock.createdAt })
    .from(userBlock)
    .innerJoin(user, eq(user.id, userBlock.blockedId))
    .where(eq(userBlock.blockerId, viewerId))
    .orderBy(desc(userBlock.createdAt), desc(userBlock.blockedId));
  return { items };
}
