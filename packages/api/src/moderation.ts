import { AppError } from "./errors.js";
import { and, asc, desc, eq, isNotNull, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { PgDatabase } from "@my-tuums/db";
import {
  follow,
  followRequest,
  linkCard,
  message,
  moderationAction,
  post,
  report,
  user,
  userBlock,
} from "@my-tuums/db/schema";
import { z } from "zod";
import {
  MODERATION_PAGE_SIZE,
  MODERATION_PAGE_SIZE_MAX,
  SEARCH_QUERY_MAX_LENGTH,
} from "./constants.js";
import { containsNullCharacter } from "@my-tuums/auth/rules";
import { createCursorCodec } from "./cursor.js";
import { normalizeCardUrl } from "./link-card.js";
import { keysetPage } from "./pagination.js";
import { matchesUserQuery, userQueryRank } from "./search.js";
import { publicUserColumns, userCardColumns } from "./users.js";
import { roleAtLeast, type UserRole } from "./roles.js";
import { blockedBetween } from "./visibility.js";
import { buildMessageReportSnapshot, messageParticipationExists } from "./message-report.js";
import { cleanupMediaIntents } from "./media-intents.js";
import type { ObjectStorage } from "./object-storage.js";
import { lockUserState, relationshipTransaction, withTransactionRetry } from "./transactions.js";

/** The user-facing half of moderation. */

const now = sql`date_trunc('milliseconds', clock_timestamp())`;
const auditCursor = createCursorCodec(z.uuid());
const actorTable = alias(user, "actor");
const targetUserTable = alias(user, "target_user");
const USER_LOOKUP_LIMIT = 10;

const rosterColumns = {
  ...userCardColumns(),
  role: user.role,
};

/** The one role gate every moderator/staff read uses before its expensive query. */
export async function requireRole(
  db: Pick<PgDatabase, "select">,
  userId: string,
  minimum: UserRole,
) {
  const [row] = await db.select({ role: user.role }).from(user).where(eq(user.id, userId)).limit(1);
  if (!row || !roleAtLeast(row.role ?? "user", minimum)) throw new AppError("FORBIDDEN");
}

/** Blocks a user: severs both relationship directions and both block writers serialize. */
export async function blockUser(db: PgDatabase, blockerId: string, blockedId: string) {
  if (blockerId === blockedId) {
    throw new AppError("BAD_REQUEST", { message: "You can't block yourself." });
  }
  return relationshipTransaction(db, blockerId, blockedId, async (tx, users) => {
    if (!users.has(blockedId)) {
      throw new AppError("NOT_FOUND", { message: "This account doesn't exist." });
    }
    if (!users.has(blockerId)) {
      throw new AppError("INTERNAL_SERVER_ERROR", { message: "Internal server error." });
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
      throw new AppError("NOT_FOUND", { message: "This account doesn't exist." });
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

/** Report a post, user or message; repeats refresh one row and keep the first reason. */
export async function reportContent(
  db: PgDatabase,
  args: {
    reporterId: string;
    targetType: "post" | "user" | "message";
    targetId: string;
    reason: string;
  },
) {
  if (args.targetType === "user" && args.targetId === args.reporterId) {
    throw new AppError("BAD_REQUEST", { message: "You can't report yourself." });
  }
  return withTransactionRetry(() =>
    db.transaction(async (tx) => {
      // Lock the reporter (and the user target), so a delete or block that
      // lands at the same moment either wins before this read or waits after
      // it instead of surfacing a foreign-key error.
      const locked = await lockUserState(
        tx,
        args.targetType === "user" ? [args.reporterId, args.targetId] : [args.reporterId],
      );
      if (!locked.byId.has(args.reporterId)) throw new AppError("UNAUTHORIZED");
      if (args.targetType === "user" && !locked.byId.has(args.targetId)) {
        throw new AppError("NOT_FOUND", { message: "The thing you reported doesn't exist." });
      }
      // Taken before the evidence is read: `eraseDeletedContent` waits for it.
      await tx.execute(sql`lock table report in row exclusive mode`);

      let snapshotText: string | null = null;
      let snapshotJson: object | null = null;
      if (args.targetType === "message") {
        const [mine] = await tx
          .select({ id: message.id })
          .from(message)
          .where(and(eq(message.id, args.targetId), messageParticipationExists(args.reporterId)))
          .limit(1);
        if (!mine) {
          throw new AppError("NOT_FOUND", { message: "The thing you reported doesn't exist." });
        }
        const snapshot = await buildMessageReportSnapshot(tx, args.targetId);
        if (!snapshot) {
          throw new AppError("NOT_FOUND", { message: "The thing you reported doesn't exist." });
        }
        snapshotJson = snapshot;
      } else if (args.targetType === "post") {
        const [target] = await tx
          .select({ content: post.content })
          .from(post)
          // An account tombstone (no author) has nothing left to report.
          .where(and(eq(post.id, args.targetId), isNotNull(post.authorId)))
          .limit(1);
        if (!target) {
          throw new AppError("NOT_FOUND", { message: "The thing you reported doesn't exist." });
        }
        snapshotText = target.content;
      } else {
        const [blocked] = await tx
          .select({ blocked: blockedBetween(args.reporterId, args.targetId) })
          .from(user)
          .where(eq(user.id, args.reporterId))
          .limit(1);
        if (blocked?.blocked) {
          throw new AppError("BAD_REQUEST", { message: "You can't report this user." });
        }
      }
      await tx
        .insert(report)
        .values({
          reporterId: args.reporterId,
          targetType: args.targetType,
          targetId: args.targetId,
          reason: args.reason,
          snapshotText,
          snapshotJson,
          createdAt: now,
        })
        .onConflictDoUpdate({
          target: [report.reporterId, report.targetType, report.targetId],
          set: {
            resolvedAt: null,
            resolvedBy: null,
            resolvedOutcome: null,
            resolutionNote: null,
            // Content its author deleted may be erased since: never replace the
            // copy with less. A message cannot change, so its first copy stays.
            // An edited post keeps two copies at most, the first text reported
            // (`firstText`) and the latest, and never the same text twice.
            snapshotText: sql`case
              when excluded.snapshot_text = ${report.snapshotJson} ->> 'firstText'
                then ${report.snapshotText}
              else coalesce(nullif(excluded.snapshot_text, ''), ${report.snapshotText}) end`,
            snapshotJson: sql`coalesce(${report.snapshotJson}, excluded.snapshot_json,
              case when nullif(excluded.snapshot_text, '') <> nullif(${report.snapshotText}, '')
                then jsonb_build_object('firstText', ${report.snapshotText}) end)`,
            createdAt: now,
          },
        });
      return { reported: true as const };
    }),
  );
}

/** The moderation team: every account holding a role, ranked then by name. */
export async function listModerationTeam(db: Pick<PgDatabase, "select">, viewerId: string) {
  await requireRole(db, viewerId, "staff");
  const items = await db
    .select(rosterColumns)
    .from(user)
    .where(sql`${user.role} in ('moderator', 'staff', 'admin')`)
    .orderBy(
      sql`case ${user.role} when 'admin' then 0 when 'staff' then 1 else 2 end`,
      asc(user.name),
    );
  return { items };
}

/** Staff lookup by handle or name; no visibility filter, so banned accounts are reachable. */
export async function searchModerationUsers(
  db: Pick<PgDatabase, "select">,
  q: string,
  viewerId: string,
) {
  await requireRole(db, viewerId, "staff");
  if (containsNullCharacter(q)) return { items: [] };
  if (q.length > SEARCH_QUERY_MAX_LENGTH) return { items: [] };
  const items = await db
    .select(rosterColumns)
    .from(user)
    .where(matchesUserQuery(q))
    .orderBy(userQueryRank(q), asc(user.name))
    .limit(USER_LOOKUP_LIMIT);
  return { items };
}

/** The audit log: every action, newest first, keyset-paginated. */
export async function listAuditLog(
  db: Pick<PgDatabase, "select">,
  args: { viewerId: string; cursor?: string; limit?: number },
) {
  await requireRole(db, args.viewerId, "staff");
  const limit = Math.min(args.limit ?? MODERATION_PAGE_SIZE, MODERATION_PAGE_SIZE_MAX);
  const selection = {
    id: moderationAction.id,
    action: moderationAction.action,
    actorId: moderationAction.actorId,
    targetType: moderationAction.targetType,
    targetPostId: sql<
      string | null
    >`case when ${moderationAction.targetType} = 'post' then ${moderationAction.targetId} end`,
    targetUserId: sql<
      string | null
    >`case when ${moderationAction.targetType} = 'user' then ${moderationAction.targetId} end`,
    reason: moderationAction.reason,
    note: moderationAction.note,
    details: moderationAction.details,
    createdAt: moderationAction.createdAt,
    actor: userCardColumns(actorTable),
    targetUser: userCardColumns(targetUserTable),
  };
  return keysetPage({
    codec: auditCursor,
    cursor: args.cursor,
    limit,
    selection,
    createdAt: moderationAction.createdAt,
    createdAtField: "createdAt",
    id: moderationAction.id,
    idField: "id",
    fetchPage: (cursorFilter) =>
      db
        .select(selection)
        .from(moderationAction)
        .leftJoin(actorTable, eq(actorTable.id, moderationAction.actorId))
        .leftJoin(targetUserTable, eq(targetUserTable.id, moderationAction.targetId))
        .where(cursorFilter)
        .orderBy(desc(moderationAction.createdAt), desc(moderationAction.id))
        .limit(limit + 1),
  });
}

/**
 * Purge a link preview card: null the row, record the decision, and remove the
 * stored image through the durable intent table. The pre-read decides the
 * caller-facing answer.
 */
export async function purgeLinkCard(
  db: PgDatabase,
  storage: Pick<ObjectStorage, "remove"> | null,
  args: { url: string; actorId: string; reason: string },
) {
  // Every caller is the moderator procedure; there is no cleanup path that
  // purges without a moderator, so the helper asserts it itself.
  await requireRole(db, args.actorId, "moderator");
  const url = normalizeCardUrl(args.url);
  if (url === null) {
    throw new AppError("BAD_REQUEST", { message: "This URL can't have a preview card." });
  }
  await withTransactionRetry(() =>
    db.transaction(async (tx) => {
      // The row is locked alone first, so a fetch that started earlier either
      // committed before this check or waits and loses its update.
      const [before] = await tx.select().from(linkCard).where(eq(linkCard.url, url)).for("update");
      if (!before || before.title === null) {
        throw new AppError("NOT_FOUND", { message: "This URL has no preview card." });
      }
      if (before.purgedAt) {
        throw new AppError("BAD_REQUEST", {
          message: "This URL's preview card is already purged.",
        });
      }
      await tx
        .update(linkCard)
        .set({
          domain: null,
          title: null,
          description: null,
          imageMediaPath: null,
          purgedAt: now,
          purgedBy: args.actorId,
          purgedReason: args.reason,
        })
        .where(and(eq(linkCard.url, url), sql`${linkCard.purgedAt} is null`));
    }),
  );
  if (storage) {
    await cleanupMediaIntents(db, storage, `link:${url}`).catch(() => {
      console.error({ event: "link_card_cleanup_deferred" });
    });
  }
  return { url, purged: true as const };
}
